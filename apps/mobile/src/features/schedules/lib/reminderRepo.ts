import { createStoreListeners } from '../../../lib/createStoreListeners';
import { DB_CONFIG, getDb, RETENTION_LIMITS } from '../../../lib/db';
import { generateUuidV4 } from '../../../lib/id';
import { CallSchedule, RecurrenceType, ScheduleStatus } from '../../../types/database';
import { DEFAULT_SCHEDULE_CHECKIN_PROMPT } from '../../ai/lib/kalliePersona';
import {
  LocalReminderAlarmItem,
  NativeActiveScheduleItem,
  nativeIncomingCall,
} from '../../calling/lib/nativeIncomingCall';
import { computeNextRunAt, getDeviceTimezone } from './recurrenceEngine';

export interface SaveScheduleInput {
  id?: string;
  title: string;
  aiPrompt?: string;
  scheduledAt: string;
  timezone?: string;
  recurrence?: RecurrenceType;
  status?: ScheduleStatus;
  reminderOffsetMinutes?: number;
}

interface ScheduleRow {
  id: string;
  user_id: string;
  title: string;
  ai_prompt: string;
  scheduled_at: string;
  timezone: string;
  recurrence: RecurrenceType;
  next_run_at: string | null;
  status: ScheduleStatus;
  reminder_offset_minutes?: number;
  reminder_sent_at?: string | null;
  created_at: string;
  updated_at: string;
  deleted_locally: number;
}

const LOCAL_SCOPE = DB_CONFIG.localUserScope;
const MAX_LOCAL_ALARMS = RETENTION_LIMITS.maxLocalAlarms;
const LOCAL_ALARM_HORIZON_MS = RETENTION_LIMITS.localAlarmHorizonMs;
const EXPIRED_ONE_SHOT_GRACE_MS = RETENTION_LIMITS.expiredOneShotGraceMs;

const fallbackSchedules = new Map<string, CallSchedule>();
const repoListeners = createStoreListeners();

export function subscribeSchedules(listener: () => void): () => void {
  return repoListeners.subscribe(listener);
}

function mapRowToSchedule(row: ScheduleRow): CallSchedule {
  return {
    id: row.id,
    userId: row.user_id,
    title: row.title,
    aiPrompt: row.ai_prompt,
    scheduledAt: row.scheduled_at,
    timezone: row.timezone,
    recurrence: row.recurrence,
    nextRunAt: row.next_run_at,
    status: row.status,
    reminderOffsetMinutes: row.reminder_offset_minutes ?? 0,
    reminderSentAt: row.reminder_sent_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function getSchedules(): CallSchedule[] {
  const db = getDb();
  if (!db) {
    return Array.from(fallbackSchedules.values()).sort((a, b) =>
      (a.nextRunAt || a.scheduledAt).localeCompare(b.nextRunAt || b.scheduledAt),
    );
  }

  try {
    const rows = db.getAllSync<ScheduleRow>(
      `SELECT * FROM local_call_schedules
       WHERE deleted_locally = 0
       ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END,
                COALESCE(next_run_at, scheduled_at) ASC`,
    );
    return rows.map(mapRowToSchedule);
  } catch {
    return [];
  }
}

/**
 * Advances due 'daily'/'weekly' recurring schedules to their next future occurrence and
 * transitions past one-shot schedules (>5m old) to 'completed' so expired calls no longer
 * linger as active.
 */
export function reconcileSchedules(nowMs = Date.now()): boolean {
  const schedules = getSchedules();
  const db = getDb();
  const nowIso = new Date(nowMs).toISOString();
  let mutated = false;

  for (const s of schedules) {
    if (s.status !== 'active' || !s.nextRunAt) continue;
    const runAtMs = Date.parse(s.nextRunAt);
    if (!Number.isFinite(runAtMs)) continue;

    if (s.recurrence === 'daily' || s.recurrence === 'weekly') {
      if (runAtMs < nowMs - 60_000) {
        const nextIso = computeNextRunAt(
          s.nextRunAt,
          s.recurrence,
          s.timezone || getDeviceTimezone(),
          nowMs,
        );
        if (nextIso && nextIso !== s.nextRunAt) {
          mutated = true;
          if (!db) {
            fallbackSchedules.set(s.id, {
              ...s,
              nextRunAt: nextIso,
              reminderSentAt: null,
              updatedAt: nowIso,
            });
          } else {
            db.runSync(
              `UPDATE local_call_schedules
               SET next_run_at = ?, reminder_sent_at = NULL, updated_at = ?
               WHERE id = ?`,
              [nextIso, nowIso, s.id],
            );
          }
        }
      }
    } else if (runAtMs < nowMs - EXPIRED_ONE_SHOT_GRACE_MS) {
      mutated = true;
      if (!db) {
        fallbackSchedules.set(s.id, {
          ...s,
          status: 'completed',
          reminderSentAt: s.reminderSentAt || nowIso,
          updatedAt: nowIso,
        });
      } else {
        db.runSync(
          `UPDATE local_call_schedules
           SET status = 'completed', reminder_sent_at = COALESCE(reminder_sent_at, ?), updated_at = ?
           WHERE id = ?`,
          [nowIso, nowIso, s.id],
        );
      }
    }
  }

  if (mutated) {
    repoListeners.notify();
  }
  return mutated;
}

export function buildUpcomingReminderAlarms(
  schedules: CallSchedule[],
  nowMs = Date.now(),
): LocalReminderAlarmItem[] {
  const maxTriggerAt = nowMs + LOCAL_ALARM_HORIZON_MS;
  const alarms: LocalReminderAlarmItem[] = [];
  const defaultTz = getDeviceTimezone();

  for (const s of schedules) {
    if (s.status !== 'active' || !s.nextRunAt) continue;
    const runAtMs = Date.parse(s.nextRunAt);
    if (!Number.isFinite(runAtMs)) continue;

    const tz = s.timezone || defaultTz;
    const baseKey = `${s.id}:${s.nextRunAt}`;
    const offsetMinutes = Math.max(0, Math.floor(s.reminderOffsetMinutes ?? 0));

    if (offsetMinutes > 0) {
      const preTriggerAtMs = runAtMs - offsetMinutes * 60_000;
      if (preTriggerAtMs >= nowMs - 60_000 && preTriggerAtMs <= maxTriggerAt) {
        alarms.push({
          scheduleId: s.id,
          dedupeKey: `${baseKey}:pre`,
          title: s.title || 'Kallie',
          aiPrompt: s.aiPrompt || undefined,
          scheduledAtIso: s.nextRunAt,
          timezone: tz,
          recurrence: s.recurrence,
          minutesBefore: offsetMinutes,
          triggerAtMs: Math.max(nowMs + 2000, preTriggerAtMs),
        });
      }
    }

    if (runAtMs < nowMs - 60_000 || runAtMs > maxTriggerAt) continue;

    alarms.push({
      scheduleId: s.id,
      dedupeKey: baseKey,
      title: s.title || 'Kallie',
      aiPrompt: s.aiPrompt || undefined,
      scheduledAtIso: s.nextRunAt,
      timezone: tz,
      recurrence: s.recurrence,
      minutesBefore: 0,
      triggerAtMs: Math.max(nowMs + 2000, runAtMs),
    });
  }

  alarms.sort((a, b) => a.triggerAtMs - b.triggerAtMs);
  return alarms.slice(0, MAX_LOCAL_ALARMS);
}

function buildNativeActiveSchedulesManifest(
  schedules: CallSchedule[],
): NativeActiveScheduleItem[] {
  const defaultTz = getDeviceTimezone();
  const out: NativeActiveScheduleItem[] = [];
  for (const s of schedules) {
    if (s.status !== 'active' || !s.nextRunAt) continue;
    const nextRunAtMs = Date.parse(s.nextRunAt);
    if (!Number.isFinite(nextRunAtMs)) continue;
    out.push({
      id: s.id,
      title: s.title || 'Kallie',
      aiPrompt: s.aiPrompt || undefined,
      recurrence: s.recurrence || 'none',
      timezone: s.timezone || defaultTz,
      reminderOffsetMinutes: Math.max(0, Math.floor(s.reminderOffsetMinutes ?? 0)),
      nextRunAtMs,
      nextRunAtIso: s.nextRunAt,
    });
  }
  return out;
}

export function syncAlarms(): void {
  reconcileSchedules();
  const schedules = getSchedules();
  const alarms = buildUpcomingReminderAlarms(schedules);
  nativeIncomingCall.syncAllActiveSchedules(buildNativeActiveSchedulesManifest(schedules));
  nativeIncomingCall.syncLocalReminderAlarms(alarms);
}

export function saveSchedule(input: SaveScheduleInput): CallSchedule {
  const nowIso = new Date().toISOString();
  const db = getDb();
  let existing: CallSchedule | null = null;
  if (input.id) {
    if (db) {
      const row = db.getFirstSync<ScheduleRow>(
        'SELECT * FROM local_call_schedules WHERE id = ?',
        [input.id],
      );
      existing = row ? mapRowToSchedule(row) : null;
    } else {
      existing = fallbackSchedules.get(input.id) ?? null;
    }
  }

  const id = existing?.id || input.id || generateUuidV4();
  const status: ScheduleStatus = input.status ?? existing?.status ?? 'active';
  const nextRunAt = status === 'active' ? input.scheduledAt : existing?.nextRunAt ?? null;

  const record: CallSchedule = {
    id,
    userId: LOCAL_SCOPE,
    title: input.title.trim() || 'Reminder from Kallie',
    aiPrompt:
      input.aiPrompt?.trim() ||
      existing?.aiPrompt ||
      DEFAULT_SCHEDULE_CHECKIN_PROMPT,
    scheduledAt: input.scheduledAt,
    timezone: input.timezone || existing?.timezone || getDeviceTimezone(),
    recurrence: input.recurrence ?? existing?.recurrence ?? 'none',
    nextRunAt,
    status,
    reminderOffsetMinutes:
      input.reminderOffsetMinutes ?? existing?.reminderOffsetMinutes ?? 0,
    reminderSentAt: null,
    createdAt: existing?.createdAt || nowIso,
    updatedAt: nowIso,
  };

  if (!db) {
    fallbackSchedules.set(record.id, record);
  } else {
    db.runSync(
      `INSERT INTO local_call_schedules (
         id, user_id, title, ai_prompt, scheduled_at, timezone, recurrence,
         next_run_at, status, reminder_offset_minutes, reminder_sent_at,
         created_at, updated_at, sync_state, deleted_locally, last_synced_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'local', 0, NULL)
       ON CONFLICT(id) DO UPDATE SET
         title = excluded.title,
         ai_prompt = excluded.ai_prompt,
         scheduled_at = excluded.scheduled_at,
         timezone = excluded.timezone,
         recurrence = excluded.recurrence,
         next_run_at = excluded.next_run_at,
         status = excluded.status,
         reminder_offset_minutes = excluded.reminder_offset_minutes,
         reminder_sent_at = excluded.reminder_sent_at,
         updated_at = excluded.updated_at,
         deleted_locally = 0`,
      [
        record.id,
        LOCAL_SCOPE,
        record.title,
        record.aiPrompt,
        record.scheduledAt,
        record.timezone,
        record.recurrence,
        record.nextRunAt,
        record.status,
        record.reminderOffsetMinutes ?? 0,
        record.reminderSentAt ?? null,
        record.createdAt,
        record.updatedAt,
      ],
    );
  }

  if (status !== 'active') {
    nativeIncomingCall.cancelRingingCallForSchedule(record.id, 'schedule_paused');
  }

  syncAlarms();
  repoListeners.notify();
  return record;
}

export function cancelSchedulesByQuery(titleQuery: string): {
  cancelledCount: number;
  cancelledTitles: string[];
} {
  const query = titleQuery.trim().toLowerCase();
  const active = getSchedules().filter((s) => s.status === 'active');
  const targets =
    query === 'all'
      ? active
      : active.filter((s) => s.title.toLowerCase().includes(query));

  if (targets.length === 0) {
    return { cancelledCount: 0, cancelledTitles: [] };
  }

  const nowIso = new Date().toISOString();
  const db = getDb();
  for (const item of targets) {
    if (!db) {
      fallbackSchedules.set(item.id, { ...item, status: 'paused', updatedAt: nowIso });
    } else {
      db.runSync(
        `UPDATE local_call_schedules SET status = 'paused', updated_at = ? WHERE id = ?`,
        [nowIso, item.id],
      );
    }
    nativeIncomingCall.cancelRingingCallForSchedule(item.id, 'schedule_cancelled');
  }

  syncAlarms();
  repoListeners.notify();
  return {
    cancelledCount: targets.length,
    cancelledTitles: targets.map((t) => t.title),
  };
}

export function deleteSchedule(scheduleId: string): void {
  const db = getDb();
  if (!db) {
    fallbackSchedules.delete(scheduleId);
  } else {
    db.runSync('DELETE FROM local_call_schedules WHERE id = ?', [scheduleId]);
  }
  nativeIncomingCall.cancelRingingCallForSchedule(scheduleId, 'schedule_deleted');
  syncAlarms();
  repoListeners.notify();
}
