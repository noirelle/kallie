import { RecurrenceType } from '../../../types/database';

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

/**
 * Returns the device's current IANA timezone identifier (e.g. "Asia/Manila", "America/New_York"),
 * falling back cleanly to "UTC" if Intl is unavailable.
 */
export function getDeviceTimezone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && typeof tz === 'string' && tz.trim().length > 0) {
      return tz.trim();
    }
  } catch {
    // Fallback below
  }
  return 'UTC';
}

function getTimezoneOffsetMs(epochMs: number, timeZone: string): number {
  try {
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    const parts = dtf.formatToParts(new Date(epochMs));
    const lookup: Record<string, number> = {};
    for (const p of parts) {
      if (p.type !== 'literal') {
        lookup[p.type] = Number(p.value);
      }
    }
    const asUtc = Date.UTC(
      lookup.year,
      (lookup.month || 1) - 1,
      lookup.day || 1,
      lookup.hour || 0,
      lookup.minute || 0,
      lookup.second || 0,
    );
    return asUtc - epochMs;
  } catch {
    return 0;
  }
}

/**
 * Advances a scheduled timestamp to the next future occurrence for 'daily' or 'weekly'
 * recurrence while preserving the schedule's local wall-clock time across DST boundaries.
 * Returns null for one-shot ('none') schedules.
 */
export function computeNextRunAt(
  baseIso: string,
  recurrence: RecurrenceType,
  timezone?: string,
  nowMs = Date.now(),
): string | null {
  if (recurrence === 'none') return null;

  const baseMs = Date.parse(baseIso);
  if (!Number.isFinite(baseMs)) return null;

  const stepMs = recurrence === 'weekly' ? WEEK_MS : DAY_MS;
  const tz = timezone?.trim() || getDeviceTimezone();
  const baseOffsetMs = getTimezoneOffsetMs(baseMs, tz);

  // Jump directly close to `nowMs` so multi-week offline catch-up is O(1)
  let steps = baseMs <= nowMs ? Math.floor((nowMs - baseMs) / stepMs) + 1 : 1;
  let candidateMs = baseMs + steps * stepMs;

  // Adjust for any DST offset change between baseMs and candidateMs so local wall-clock stays fixed
  for (let i = 0; i < 4; i++) {
    const candidateOffsetMs = getTimezoneOffsetMs(candidateMs, tz);
    const dstDeltaMs = baseOffsetMs - candidateOffsetMs;
    const adjustedMs = baseMs + steps * stepMs + dstDeltaMs;
    if (adjustedMs > nowMs + 1_000) {
      return new Date(adjustedMs).toISOString();
    }
    steps += 1;
    candidateMs = baseMs + steps * stepMs;
  }

  return new Date(candidateMs).toISOString();
}
