import { getDb } from './connection';

const fallbackPrefs = new Map<string, string>();

export function getPreference<T>(prefKey: string): T | null {
  const db = getDb();
  if (!db) {
    const raw = fallbackPrefs.get(prefKey);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  try {
    const row = db.getFirstSync<{ value_json: string }>(
      'SELECT value_json FROM local_preferences WHERE pref_key = ?',
      [prefKey],
    );
    if (!row?.value_json) return null;
    return JSON.parse(row.value_json) as T;
  } catch {
    return null;
  }
}

export function setPreference(prefKey: string, value: unknown): void {
  const serialized = JSON.stringify(value);
  const now = Date.now();
  const db = getDb();
  if (!db) {
    fallbackPrefs.set(prefKey, serialized);
    return;
  }
  try {
    db.runSync(
      `INSERT INTO local_preferences (pref_key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(pref_key) DO UPDATE SET
         value_json = excluded.value_json,
         updated_at = excluded.updated_at`,
      [prefKey, serialized, now],
    );
  } catch {
    fallbackPrefs.set(prefKey, serialized);
  }
}

export function deletePreference(prefKey: string): void {
  fallbackPrefs.delete(prefKey);
  const db = getDb();
  if (!db) return;
  try {
    db.runSync('DELETE FROM local_preferences WHERE pref_key = ?', [prefKey]);
  } catch {
    // Ignore cleanup errors
  }
}

export function clearPreferenceFallback(): void {
  fallbackPrefs.clear();
}
