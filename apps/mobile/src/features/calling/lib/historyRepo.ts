import { createStoreListeners } from '../../../lib/createStoreListeners';
import { DB_CONFIG, getDb, RETENTION_LIMITS } from '../../../lib/db';
import {
  CallDirection,
  CallOutcomeSource,
  CallOutcomeStatus,
  CallSession,
  CallSessionStatus,
  TranscriptEntry,
} from '../../../types/database';
import { NativeCallEventRecord, nativeIncomingCall } from './nativeIncomingCall';

const MAX_RETAINED_SESSIONS = RETENTION_LIMITS.maxCallSessions;

const TERMINAL_STATUSES = new Set<CallSessionStatus>([
  'answered',
  'missed',
  'declined',
  'failed',
  'cancelled',
]);

interface SessionRow {
  id: string;
  schedule_id: string | null;
  user_id: string;
  room_name: string;
  title: string;
  ai_prompt: string;
  status: CallSessionStatus;
  direction?: CallDirection | null;
  rang_at?: string | null;
  answered_at?: string | null;
  duration_ms?: number | null;
  failure_reason?: string | null;
  outcome_source?: CallOutcomeSource | null;
  seen_at?: string | null;
  trigger_key?: string | null;
  started_at: string | null;
  ended_at: string | null;
  transcript_json: string;
  summary: string | null;
  created_at: string;
  updated_at: string;
}

const fallbackSessions = new Map<string, CallSession>();
const repoListeners = createStoreListeners();

export function subscribeCallHistory(listener: () => void): () => void {
  return repoListeners.subscribe(listener);
}

function normalizeStatus(status: CallSessionStatus): CallSessionStatus {
  return status === 'completed' ? 'answered' : status;
}

function mapRowToSession(row: SessionRow): CallSession {
  let transcript: TranscriptEntry[] = [];
  try {
    const parsed = JSON.parse(row.transcript_json);
    if (Array.isArray(parsed)) {
      transcript = parsed as TranscriptEntry[];
    }
  } catch {
    transcript = [];
  }
  return {
    id: row.id,
    scheduleId: row.schedule_id,
    userId: row.user_id,
    roomName: row.room_name,
    title: row.title,
    aiPrompt: row.ai_prompt,
    status: normalizeStatus(row.status),
    direction: row.direction || 'outgoing',
    rangAt: row.rang_at ?? null,
    answeredAt: row.answered_at ?? null,
    durationMs: typeof row.duration_ms === 'number' ? row.duration_ms : null,
    failureReason: row.failure_reason ?? null,
    outcomeSource: row.outcome_source ?? null,
    seenAt: row.seen_at ?? null,
    triggerKey: row.trigger_key ?? null,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    transcript,
    summary: row.summary,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function getCallHistory(
  options?: number | { limit?: number; status?: CallOutcomeStatus | 'all' },
): CallSession[] {
  const limit =
    typeof options === 'number' ? options : (options?.limit ?? MAX_RETAINED_SESSIONS);
  const statusFilter =
    typeof options === 'object' && options?.status && options.status !== 'all'
      ? options.status
      : null;

  const db = getDb();
  if (!db) {
    return Array.from(fallbackSessions.values())
      .filter((s) => !statusFilter || normalizeStatus(s.status) === statusFilter)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
  }
  try {
    const rows = statusFilter
      ? db.getAllSync<SessionRow>(
          `SELECT * FROM local_call_sessions
           WHERE status = ?
           ORDER BY created_at DESC
           LIMIT ?`,
          [statusFilter, limit],
        )
      : db.getAllSync<SessionRow>(
          `SELECT * FROM local_call_sessions
           ORDER BY created_at DESC
           LIMIT ?`,
          [limit],
        );
    return rows.map(mapRowToSession);
  } catch {
    return [];
  }
}

export function getUnseenMissedCallCount(): number {
  const db = getDb();
  if (!db) {
    let count = 0;
    fallbackSessions.forEach((s) => {
      if (s.status === 'missed' && !s.seenAt) count += 1;
    });
    return count;
  }
  try {
    const row = db.getFirstSync<{ count: number }>(
      `SELECT COUNT(*) AS count FROM local_call_sessions
       WHERE status = 'missed' AND seen_at IS NULL`,
    );
    return row?.count ?? 0;
  } catch {
    return 0;
  }
}

export function markMissedCallsSeen(sessionId?: string): void {
  const nowIso = new Date().toISOString();
  const db = getDb();
  if (!db) {
    fallbackSessions.forEach((s, id) => {
      if (s.status === 'missed' && !s.seenAt && (!sessionId || id === sessionId)) {
        fallbackSessions.set(id, { ...s, seenAt: nowIso, updatedAt: nowIso });
      }
    });
  } else {
    try {
      if (sessionId) {
        db.runSync(
          `UPDATE local_call_sessions
           SET seen_at = COALESCE(seen_at, ?), updated_at = ?
           WHERE id = ? AND status = 'missed'`,
          [nowIso, nowIso, sessionId],
        );
      } else {
        db.runSync(
          `UPDATE local_call_sessions
           SET seen_at = COALESCE(seen_at, ?), updated_at = ?
           WHERE status = 'missed' AND seen_at IS NULL`,
          [nowIso, nowIso],
        );
      }
    } catch {
      // Ignore update errors
    }
  }
  nativeIncomingCall.clearMissedCallNotifications();
  repoListeners.notify();
}

export function deleteCallHistoryEntry(sessionId: string): void {
  if (!sessionId) return;
  fallbackSessions.delete(sessionId);
  const db = getDb();
  if (db) {
    try {
      db.runSync('DELETE FROM local_call_sessions WHERE id = ?', [sessionId]);
    } catch {
      // Ignore delete error
    }
  }
  repoListeners.notify();
}

function upsertSessionInTx(
  db: NonNullable<ReturnType<typeof getDb>>,
  session: CallSession,
): void {
  const normalizedStatus = normalizeStatus(session.status);
  const transcriptJson = JSON.stringify(
    Array.isArray(session.transcript) ? session.transcript : [],
  );

  db.runSync(
    `INSERT INTO local_call_sessions (
       id, schedule_id, user_id, room_name, title, ai_prompt, status,
       direction, rang_at, answered_at, duration_ms, failure_reason,
       outcome_source, seen_at, trigger_key,
       started_at, ended_at, transcript_json, summary, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       schedule_id = COALESCE(local_call_sessions.schedule_id, excluded.schedule_id),
       status = CASE
         WHEN local_call_sessions.status IN ('answered', 'declined', 'missed', 'failed', 'cancelled')
           THEN local_call_sessions.status
         ELSE excluded.status
       END,
       direction = COALESCE(local_call_sessions.direction, excluded.direction),
       rang_at = COALESCE(local_call_sessions.rang_at, excluded.rang_at),
       answered_at = COALESCE(local_call_sessions.answered_at, excluded.answered_at),
       duration_ms = COALESCE(excluded.duration_ms, local_call_sessions.duration_ms),
       failure_reason = CASE
         WHEN local_call_sessions.status IN ('answered', 'declined', 'missed', 'failed', 'cancelled')
           THEN local_call_sessions.failure_reason
         ELSE COALESCE(excluded.failure_reason, local_call_sessions.failure_reason)
       END,
       outcome_source = COALESCE(local_call_sessions.outcome_source, excluded.outcome_source),
       seen_at = COALESCE(local_call_sessions.seen_at, excluded.seen_at),
       trigger_key = COALESCE(local_call_sessions.trigger_key, excluded.trigger_key),
       started_at = COALESCE(local_call_sessions.started_at, excluded.started_at),
       ended_at = COALESCE(excluded.ended_at, local_call_sessions.ended_at),
       transcript_json = CASE
         WHEN length(excluded.transcript_json) > length(local_call_sessions.transcript_json)
           THEN excluded.transcript_json
         ELSE local_call_sessions.transcript_json
       END,
       summary = COALESCE(excluded.summary, local_call_sessions.summary),
       updated_at = excluded.updated_at`,
    [
      session.id,
      session.scheduleId ?? null,
      DB_CONFIG.localUserScope,
      session.roomName || DB_CONFIG.defaultRoomName,
      session.title || 'Kallie',
      session.aiPrompt || '',
      normalizedStatus,
      session.direction || 'outgoing',
      session.rangAt ?? null,
      session.answeredAt ?? null,
      session.durationMs ?? null,
      session.failureReason ?? null,
      session.outcomeSource ?? null,
      session.seenAt ?? null,
      session.triggerKey ?? null,
      session.startedAt ?? null,
      session.endedAt ?? null,
      transcriptJson,
      session.summary ?? null,
      session.createdAt,
      session.updatedAt,
    ],
  );
}

export function saveCallSessions(sessions: CallSession[]): void {
  if (!sessions.length) return;
  const db = getDb();
  if (!db) {
    for (const session of sessions) {
      const existing = fallbackSessions.get(session.id);
      if (existing && TERMINAL_STATUSES.has(normalizeStatus(existing.status))) {
        fallbackSessions.set(session.id, {
          ...existing,
          transcript:
            session.transcript.length > existing.transcript.length
              ? session.transcript
              : existing.transcript,
          endedAt: session.endedAt ?? existing.endedAt,
          durationMs: session.durationMs ?? existing.durationMs,
          updatedAt: session.updatedAt,
        });
      } else {
        fallbackSessions.set(session.id, {
          ...session,
          status: normalizeStatus(session.status),
        });
      }
    }
    repoListeners.notify();
    return;
  }

  try {
    db.withTransactionSync(() => {
      for (const session of sessions) {
        upsertSessionInTx(db, session);
      }

      db.runSync(
        `DELETE FROM local_call_sessions
         WHERE id NOT IN (
           SELECT id FROM local_call_sessions
           ORDER BY created_at DESC
           LIMIT ?
         )`,
        [MAX_RETAINED_SESSIONS],
      );
    });
  } catch {
    // Ignore local write errors
  }

  repoListeners.notify();
}

export function saveCallSession(session: CallSession): void {
  saveCallSessions([session]);
}

function mapNativeEventToSession(ev: NativeCallEventRecord): CallSession {
  const createdMs = ev.rangAtMs > 0 ? ev.rangAtMs : ev.updatedAtMs || Date.now();
  const endedMs = ev.endedAtMs > 0 ? ev.endedAtMs : ev.updatedAtMs || createdMs;
  const createdIso = new Date(createdMs).toISOString();
  const endedIso = new Date(endedMs).toISOString();

  return {
    id: ev.sessionId,
    scheduleId: ev.scheduleId ?? null,
    roomName: DB_CONFIG.defaultRoomName,
    title: ev.title || 'Kallie',
    aiPrompt: ev.aiPrompt || '',
    status: normalizeStatus(ev.status || ev.state),
    direction: 'incoming',
    rangAt: ev.rangAtMs > 0 ? new Date(ev.rangAtMs).toISOString() : null,
    answeredAt: null,
    durationMs: null,
    failureReason: ev.failureReason ?? null,
    outcomeSource: ev.outcomeSource ?? 'native_timeout',
    seenAt: null,
    triggerKey: ev.dedupeKey ?? null,
    startedAt: null,
    endedAt: endedIso,
    transcript: [],
    summary: null,
    createdAt: createdIso,
    updatedAt: new Date(ev.updatedAtMs || Date.now()).toISOString(),
  };
}

let reconcileInFlight: Promise<number> | null = null;

/**
 * Crash-safe two-phase reconciliation from native SharedPreferences journal into SQLite:
 * 1. Peek pending native events without deleting.
 * 2. Commit all rows in one idempotent SQLite transaction.
 * 3. Acknowledge persisted session IDs back to native storage.
 */
export async function reconcileNativeCallEvents(): Promise<number> {
  if (reconcileInFlight) return reconcileInFlight;
  reconcileInFlight = (async () => {
    const events = await nativeIncomingCall.peekPendingCallEvents();
    if (!events.length) return 0;

    const valid = events.filter((ev) => Boolean(ev?.sessionId));
    if (!valid.length) return 0;

    const sessions = valid.map(mapNativeEventToSession);
    saveCallSessions(sessions);
    await nativeIncomingCall.ackPendingCallEvents(valid.map((e) => e.sessionId));
    return valid.length;
  })()
    .catch(() => 0)
    .finally(() => {
      reconcileInFlight = null;
    });
  return reconcileInFlight;
}
