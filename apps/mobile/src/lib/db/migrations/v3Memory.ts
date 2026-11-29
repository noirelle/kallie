import type { SqliteMigration } from './index';

const SCHEMA_V3_MEMORY_SQL = `
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY NOT NULL,
  memory_type TEXT NOT NULL,
  content TEXT NOT NULL,
  normalized_hash TEXT NOT NULL,
  entities_json TEXT NOT NULL DEFAULT '[]',
  source_conversation_id TEXT,
  confidence REAL NOT NULL DEFAULT 0.75,
  importance REAL NOT NULL DEFAULT 0.5,
  reinforcement_count INTEGER NOT NULL DEFAULT 1,
  last_accessed_at TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  superseded_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memories_status_updated
  ON memories (status, pinned DESC, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_memories_hash
  ON memories (normalized_hash);

CREATE TABLE IF NOT EXISTS memory_embeddings (
  memory_id TEXT PRIMARY KEY NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  embedding_provider TEXT NOT NULL,
  embedding_model TEXT NOT NULL,
  dimensions INTEGER NOT NULL,
  vector_blob BLOB NOT NULL,
  updated_at TEXT NOT NULL
);
`;

export const MEMORIES_FTS_SQL = `
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  memory_id UNINDEXED,
  content,
  entities_text
);
`;

export const v3MemoryMigration: SqliteMigration = {
  version: 3,
  name: 'v3_memory',
  up(db) {
    db.execSync(SCHEMA_V3_MEMORY_SQL);
  },
};
