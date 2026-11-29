import { getDb } from './connection';

export interface CacheEntryRow {
  cache_key: string;
  value_json: string;
  etag: string | null;
  fetched_at: number;
  expires_at: number;
  stale_until: number;
}

const fallbackCache = new Map<string, CacheEntryRow>();

export function getCacheEntry(cacheKey: string): CacheEntryRow | null {
  const db = getDb();
  if (!db) {
    return fallbackCache.get(cacheKey) ?? null;
  }
  try {
    const row = db.getFirstSync<CacheEntryRow>(
      'SELECT cache_key, value_json, etag, fetched_at, expires_at, stale_until FROM cache_entries WHERE cache_key = ?',
      [cacheKey],
    );
    return row ?? null;
  } catch {
    return fallbackCache.get(cacheKey) ?? null;
  }
}

export function setCacheEntry(entry: CacheEntryRow): void {
  const db = getDb();
  if (!db) {
    fallbackCache.set(entry.cache_key, entry);
    return;
  }
  try {
    db.runSync(
      `INSERT INTO cache_entries (cache_key, value_json, etag, fetched_at, expires_at, stale_until)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(cache_key) DO UPDATE SET
         value_json = excluded.value_json,
         etag = excluded.etag,
         fetched_at = excluded.fetched_at,
         expires_at = excluded.expires_at,
         stale_until = excluded.stale_until`,
      [
        entry.cache_key,
        entry.value_json,
        entry.etag,
        entry.fetched_at,
        entry.expires_at,
        entry.stale_until,
      ],
    );
  } catch {
    fallbackCache.set(entry.cache_key, entry);
  }
}

export function deleteCacheEntry(cacheKey: string): void {
  fallbackCache.delete(cacheKey);
  const db = getDb();
  if (!db) return;
  try {
    db.runSync('DELETE FROM cache_entries WHERE cache_key = ?', [cacheKey]);
  } catch {
    // Ignore cleanup errors
  }
}

export function deleteCacheEntriesByPrefix(prefix: string): void {
  for (const key of Array.from(fallbackCache.keys())) {
    if (key.startsWith(prefix)) {
      fallbackCache.delete(key);
    }
  }
  const db = getDb();
  if (!db) return;
  try {
    db.runSync('DELETE FROM cache_entries WHERE cache_key LIKE ?', [`${prefix}%`]);
  } catch {
    // Ignore cleanup errors
  }
}

export function clearCacheFallback(): void {
  fallbackCache.clear();
}
