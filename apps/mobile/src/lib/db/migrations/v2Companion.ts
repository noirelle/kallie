import type { SqliteMigration } from './index';

const SCHEMA_V2_SQL = `
DROP TABLE IF EXISTS sync_outbox;

UPDATE local_call_schedules SET user_id = 'local', sync_state = 'local' WHERE user_id != 'local';
UPDATE local_call_sessions SET user_id = 'local' WHERE user_id != 'local';

CREATE TABLE IF NOT EXISTS ai_providers (
  id TEXT PRIMARY KEY NOT NULL,
  provider_type TEXT NOT NULL,
  display_name TEXT NOT NULL,
  base_url TEXT,
  default_model TEXT NOT NULL,
  embedding_model TEXT,
  extra_headers_json TEXT NOT NULL DEFAULT '{}',
  capabilities_json TEXT NOT NULL DEFAULT '{}',
  is_active INTEGER NOT NULL DEFAULT 0,
  secret_key_ref TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'chat',
  provider_id TEXT,
  model_id TEXT,
  summary TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_conversations_updated
  ON conversations (updated_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  tool_calls_json TEXT,
  tool_call_id TEXT,
  token_usage_json TEXT,
  source TEXT NOT NULL DEFAULT 'text',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_conversation
  ON messages (conversation_id, created_at ASC);

CREATE TABLE IF NOT EXISTS tool_permissions (
  tool_id TEXT PRIMARY KEY NOT NULL,
  policy TEXT NOT NULL DEFAULT 'ask',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS automation_runs (
  id TEXT PRIMARY KEY NOT NULL,
  tool_id TEXT NOT NULL,
  conversation_id TEXT,
  input_json TEXT NOT NULL,
  output_json TEXT,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

export const v2CompanionMigration: SqliteMigration = {
  version: 2,
  name: 'v2_companion',
  up(db) {
    db.execSync(SCHEMA_V2_SQL);
  },
};
