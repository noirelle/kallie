import { clearCacheFallback } from './cacheStore';
import { getDb, isFts5Available } from './connection';
import { clearPreferenceFallback } from './preferencesStore';
import { WIPEABLE_TABLES } from './schemaConfig';

/**
 * Permanently wipes all local companion data (conversations, memories, schedules,
 * call history, provider configs, tool permissions, and caches) and compacts SQLite storage.
 */
export function clearLocalData(): void {
  clearPreferenceFallback();
  clearCacheFallback();

  const db = getDb();
  if (!db) return;
  try {
    db.withTransactionSync(() => {
      for (const table of WIPEABLE_TABLES) {
        db.runSync(`DELETE FROM ${table}`);
      }
      if (isFts5Available()) {
        db.runSync('DELETE FROM memories_fts');
      }
    });
    db.execSync('VACUUM');
  } catch {
    // Ignore cleanup errors
  }
}
