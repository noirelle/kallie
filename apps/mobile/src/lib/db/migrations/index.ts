import { v1InitialMigration } from './v1Initial.ts';
import { v2CompanionMigration } from './v2Companion.ts';
import { MEMORIES_FTS_SQL, v3MemoryMigration } from './v3Memory.ts';
import { v4CallOutcomesMigration } from './v4CallOutcomes.ts';

export interface SqliteMigrationHandle {
  execSync(source: string): void;
  getFirstSync<T>(source: string, ...params: unknown[]): T | null;
  getAllSync<T>(source: string, ...params: unknown[]): T[];
  withTransactionSync(task: () => void): void;
}

export interface SqliteMigration {
  readonly version: number;
  readonly name: string;
  up(db: SqliteMigrationHandle): void;
}

export class DbMigrationError extends Error {
  readonly fromVersion: number;
  readonly failedVersion: number;
  readonly causeError: unknown;

  constructor(fromVersion: number, failedVersion: number, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`SQLite migration v${fromVersion} -> v${failedVersion} failed: ${detail}`);
    this.name = 'DbMigrationError';
    this.fromVersion = fromVersion;
    this.failedVersion = failedVersion;
    this.causeError = cause;
  }
}

export const DB_MIGRATIONS: readonly SqliteMigration[] = [
  v1InitialMigration,
  v2CompanionMigration,
  v3MemoryMigration,
  v4CallOutcomesMigration,
];

function ensureFts5Table(db: SqliteMigrationHandle): boolean {
  try {
    db.getFirstSync('SELECT 1 FROM memories_fts LIMIT 1');
    return true;
  } catch {
    try {
      db.execSync(MEMORIES_FTS_SQL);
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * Executes pending schema migrations sequentially, each atomically inside a single
 * SQLite transaction together with `PRAGMA user_version`.
 * Throws `DbMigrationError` on any failure so the caller never uses a half-migrated DB.
 */
export function runMigrations(
  db: SqliteMigrationHandle,
  migrations: readonly SqliteMigration[] = DB_MIGRATIONS,
): { schemaVersion: number; ftsAvailable: boolean } {
  const versionRow = db.getFirstSync<{ user_version: number }>('PRAGMA user_version');
  let currentVersion = versionRow?.user_version ?? 0;

  for (const migration of migrations) {
    if (currentVersion >= migration.version) {
      continue;
    }
    try {
      db.withTransactionSync(() => {
        migration.up(db);
        db.execSync(`PRAGMA user_version = ${migration.version}`);
      });
      currentVersion = migration.version;
    } catch (err) {
      throw new DbMigrationError(currentVersion, migration.version, err);
    }
  }

  const ftsAvailable = currentVersion >= 3 ? ensureFts5Table(db) : false;
  return { schemaVersion: currentVersion, ftsAvailable };
}
