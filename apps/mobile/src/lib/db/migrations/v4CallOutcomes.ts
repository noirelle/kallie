import type { SqliteMigration } from './index';

const V4_COLUMNS: ReadonlyArray<{ name: string; sql: string }> = [
  {
    name: 'direction',
    sql: `ALTER TABLE local_call_sessions ADD COLUMN direction TEXT NOT NULL DEFAULT 'outgoing'`,
  },
  { name: 'rang_at', sql: `ALTER TABLE local_call_sessions ADD COLUMN rang_at TEXT` },
  { name: 'answered_at', sql: `ALTER TABLE local_call_sessions ADD COLUMN answered_at TEXT` },
  { name: 'duration_ms', sql: `ALTER TABLE local_call_sessions ADD COLUMN duration_ms INTEGER` },
  {
    name: 'failure_reason',
    sql: `ALTER TABLE local_call_sessions ADD COLUMN failure_reason TEXT`,
  },
  {
    name: 'outcome_source',
    sql: `ALTER TABLE local_call_sessions ADD COLUMN outcome_source TEXT`,
  },
  { name: 'seen_at', sql: `ALTER TABLE local_call_sessions ADD COLUMN seen_at TEXT` },
  { name: 'trigger_key', sql: `ALTER TABLE local_call_sessions ADD COLUMN trigger_key TEXT` },
];

const SCHEMA_V4_POST_SQL = `
UPDATE local_call_sessions SET status = 'answered' WHERE status = 'completed';

CREATE INDEX IF NOT EXISTS idx_local_sessions_status_created
  ON local_call_sessions (status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_local_sessions_unseen_missed
  ON local_call_sessions (status, seen_at)
  WHERE status = 'missed' AND seen_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_local_sessions_trigger_key
  ON local_call_sessions (trigger_key)
  WHERE trigger_key IS NOT NULL;
`;

export const v4CallOutcomesMigration: SqliteMigration = {
  version: 4,
  name: 'v4_call_outcomes',
  up(db) {
    const existingRows = db.getAllSync<{ name: string }>('PRAGMA table_info(local_call_sessions)');
    const existingCols = new Set(existingRows.map((r) => r.name));

    for (const col of V4_COLUMNS) {
      if (!existingCols.has(col.name)) {
        db.execSync(col.sql);
      }
    }
    db.execSync(SCHEMA_V4_POST_SQL);
  },
};
