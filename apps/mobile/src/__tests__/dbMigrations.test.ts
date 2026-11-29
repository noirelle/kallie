import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DB_MIGRATIONS,
  DbMigrationError,
  runMigrations,
  type SqliteMigration,
  type SqliteMigrationHandle,
} from '../lib/db/migrations/index.ts';

class FakeSqliteHandle implements SqliteMigrationHandle {
  userVersion = 0;
  executedSql: string[] = [];
  ftsSupported = true;
  ftsCreated = false;
  existingSessionColumns: string[] = ['id', 'title', 'status'];
  failOnSubstring: string | null = null;

  execSync(source: string): void {
    if (this.failOnSubstring && source.includes(this.failOnSubstring)) {
      throw new Error(`Simulated SQL error on "${this.failOnSubstring}"`);
    }
    if (source.includes('CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts')) {
      if (!this.ftsSupported) {
        throw new Error('no such module: fts5');
      }
      this.ftsCreated = true;
    }
    const versionMatch = source.match(/PRAGMA\s+user_version\s*=\s*(\d+)/i);
    if (versionMatch) {
      this.userVersion = Number(versionMatch[1]);
    }
    const addColMatch = source.match(/ALTER TABLE local_call_sessions ADD COLUMN (\w+)/i);
    if (addColMatch) {
      this.existingSessionColumns.push(addColMatch[1]);
    }
    this.executedSql.push(source);
  }

  getFirstSync<T>(source: string): T | null {
    if (/^PRAGMA\s+user_version$/i.test(source.trim())) {
      return { user_version: this.userVersion } as T;
    }
    if (source.includes('FROM memories_fts')) {
      if (!this.ftsCreated) {
        throw new Error('no such table: memories_fts');
      }
      return { '1': 1 } as T;
    }
    return null;
  }

  getAllSync<T>(source: string): T[] {
    if (source.includes('PRAGMA table_info(local_call_sessions)')) {
      return this.existingSessionColumns.map((name) => ({ name })) as T[];
    }
    return [];
  }

  withTransactionSync(task: () => void): void {
    const savedVersion = this.userVersion;
    const savedSqlLen = this.executedSql.length;
    const savedCols = this.existingSessionColumns.slice();
    try {
      task();
    } catch (err) {
      // Simulate SQLite atomic transaction rollback
      this.userVersion = savedVersion;
      this.executedSql.length = savedSqlLen;
      this.existingSessionColumns = savedCols;
      throw err;
    }
  }
}

test('runs v0 -> v4 migrations atomically and enables FTS5', () => {
  const db = new FakeSqliteHandle();
  const result = runMigrations(db, DB_MIGRATIONS);

  assert.equal(result.schemaVersion, 4);
  assert.equal(result.ftsAvailable, true);
  assert.equal(db.userVersion, 4);
  assert.ok(db.existingSessionColumns.includes('direction'));
  assert.ok(db.existingSessionColumns.includes('trigger_key'));

  // Re-running at v4 is a no-op
  const sqlCountAfterFirst = db.executedSql.length;
  const second = runMigrations(db, DB_MIGRATIONS);
  assert.equal(second.schemaVersion, 4);
  assert.equal(db.executedSql.length, sqlCountAfterFirst);
});

test('rolls back failed migration atomically and surfaces DbMigrationError without advancing user_version', () => {
  const db = new FakeSqliteHandle();
  db.failOnSubstring = 'CREATE TABLE IF NOT EXISTS memories';

  assert.throws(
    () => runMigrations(db, DB_MIGRATIONS),
    (err: unknown) => {
      assert.ok(err instanceof DbMigrationError);
      assert.equal(err.fromVersion, 2);
      assert.equal(err.failedVersion, 3);
      return true;
    },
  );

  // Version must remain cleanly at v2 (never half-migrated to v3)
  assert.equal(db.userVersion, 2);

  // Once the transient error clears, retrying resumes cleanly from v2 -> v4
  db.failOnSubstring = null;
  const recovered = runMigrations(db, DB_MIGRATIONS);
  assert.equal(recovered.schemaVersion, 4);
  assert.equal(recovered.ftsAvailable, true);
});

test('degrades FTS5 gracefully when SQLite lacks fts5 module', () => {
  const db = new FakeSqliteHandle();
  db.ftsSupported = false;

  const result = runMigrations(db, DB_MIGRATIONS);
  assert.equal(result.schemaVersion, 4);
  assert.equal(result.ftsAvailable, false);
});

test('supports custom incremental migrations cleanly', () => {
  const db = new FakeSqliteHandle();
  const custom: SqliteMigration[] = [
    ...DB_MIGRATIONS,
    {
      version: 5,
      name: 'v5_test',
      up(handle) {
        handle.execSync('CREATE TABLE IF NOT EXISTS test_v5 (id TEXT PRIMARY KEY)');
      },
    },
  ];
  const result = runMigrations(db, custom);
  assert.equal(result.schemaVersion, 5);
  assert.equal(db.userVersion, 5);
});
