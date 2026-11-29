import type { SqliteMigration } from './index';

const SCHEMA_V1_SQL = `
CREATE TABLE IF NOT EXISTS local_call_schedules (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL DEFAULT 'local',
  title TEXT NOT NULL,
  ai_prompt TEXT NOT NULL,
  scheduled_at TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  recurrence TEXT NOT NULL DEFAULT 'none',
  next_run_at TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  reminder_offset_minutes INTEGER NOT NULL DEFAULT 10,
  reminder_sent_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  sync_state TEXT NOT NULL DEFAULT 'local',
  deleted_locally INTEGER NOT NULL DEFAULT 0,
  last_synced_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_local_schedules_active
  ON local_call_schedules (status, next_run_at ASC)
  WHERE deleted_locally = 0;

CREATE TABLE IF NOT EXISTS local_call_sessions (
  id TEXT PRIMARY KEY NOT NULL,
  schedule_id TEXT,
  user_id TEXT NOT NULL DEFAULT 'local',
  room_name TEXT NOT NULL,
  title TEXT NOT NULL,
  ai_prompt TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT,
  ended_at TEXT,
  transcript_json TEXT NOT NULL DEFAULT '[]',
  summary TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_local_sessions_created
  ON local_call_sessions (created_at DESC);

CREATE TABLE IF NOT EXISTS cache_entries (
  cache_key TEXT PRIMARY KEY NOT NULL,
  value_json TEXT NOT NULL,
  etag TEXT,
  fetched_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  stale_until INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS local_preferences (
  pref_key TEXT PRIMARY KEY NOT NULL,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

export const v1InitialMigration: SqliteMigration = {
  version: 1,
  name: 'v1_initial',
  up(db) {
    db.execSync(SCHEMA_V1_SQL);
  },
};
