import {
  clearLocalData,
  CURRENT_SCHEMA_VERSION,
  DB_CONFIG,
  getDb,
  isFts5Available,
} from '../../../lib/db';
import { secureVault } from '../../../lib/storage/secureVault';
import { clearProviderKeyCache, getProviders } from '../../ai/lib/providerRepo';
import { nativeIncomingCall } from '../../calling/lib/nativeIncomingCall';
import { clearMemoryVectorCache, localMemoryEngine } from '../../memory/lib/entryRepo';
import { getDeviceTimezone } from '../../schedules/lib/recurrenceEngine';
import { getSchedules, syncAlarms } from '../../schedules/lib/reminderRepo';

export interface KallieBackupBundle {
  format: 'kallie-local-backup-v1';
  schemaVersion: number;
  exportedAt: string;
  note: string;
  data: {
    preferences: Array<{ pref_key: string; value_json: string; updated_at: number }>;
    providers: Array<Record<string, unknown>>;
    conversations: Array<Record<string, unknown>>;
    messages: Array<Record<string, unknown>>;
    memories: Array<Record<string, unknown>>;
    schedules: Array<Record<string, unknown>>;
    callSessions?: Array<Record<string, unknown>>;
    toolPermissions: Array<Record<string, unknown>>;
  };
}

export interface BackupRestoreResult {
  memoriesRestored: number;
  conversationsRestored: number;
  schedulesRestored: number;
  providersRestored: number;
  callSessionsRestored: number;
}

function readField(
  row: Record<string, unknown>,
  snakeKey: string,
  camelKey: string,
): unknown {
  return row[snakeKey] !== undefined ? row[snakeKey] : row[camelKey];
}

function readNullableString(
  row: Record<string, unknown>,
  snakeKey: string,
  camelKey: string,
): string | null {
  const value = readField(row, snakeKey, camelKey);
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Exports all local-first companion data into a portable JSON snapshot.
 * Hardware-protected API keys in Android Keystore are NEVER included in backups.
 */
export function exportBackupJson(): string {
  const db = getDb();
  const bundle: KallieBackupBundle = {
    format: 'kallie-local-backup-v1',
    schemaVersion: CURRENT_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    note: 'API keys are intentionally excluded for security and must be re-entered on a new device.',
    data: {
      preferences: db
        ? db.getAllSync('SELECT pref_key, value_json, updated_at FROM local_preferences')
        : [],
      providers: db
        ? db.getAllSync(
            'SELECT id, provider_type, display_name, base_url, default_model, embedding_model, extra_headers_json, capabilities_json, is_active, created_at, updated_at FROM ai_providers',
          )
        : [],
      conversations: db ? db.getAllSync('SELECT * FROM conversations') : [],
      messages: db ? db.getAllSync('SELECT * FROM messages') : [],
      memories: db ? db.getAllSync('SELECT * FROM memories') : [],
      schedules: db
        ? db.getAllSync('SELECT * FROM local_call_schedules')
        : (getSchedules() as unknown as Array<Record<string, unknown>>),
      callSessions: db ? db.getAllSync('SELECT * FROM local_call_sessions') : [],
      toolPermissions: db ? db.getAllSync('SELECT * FROM tool_permissions') : [],
    },
  };

  return JSON.stringify(bundle, null, 2);
}

/**
 * Restores a previously exported Kallie local backup bundle transactionally.
 * Accepts both legacy snake_case and camelCase backup fields for backward compatibility.
 */
export function importBackupJson(rawJson: string): BackupRestoreResult {
  const parsed = JSON.parse(rawJson) as KallieBackupBundle;
  if (parsed?.format !== 'kallie-local-backup-v1' || !parsed.data) {
    throw new Error('Invalid Kallie backup format.');
  }

  const db = getDb();
  if (!db) {
    throw new Error('Local SQLite database is unavailable on this runtime.');
  }

  const defaultTz = getDeviceTimezone();
  let memoriesRestored = 0;
  let conversationsRestored = 0;
  let schedulesRestored = 0;
  let providersRestored = 0;
  let callSessionsRestored = 0;

  db.withTransactionSync(() => {
    for (const pref of parsed.data.preferences || []) {
      db.runSync(
        `INSERT OR REPLACE INTO local_preferences (pref_key, value_json, updated_at) VALUES (?, ?, ?)`,
        [pref.pref_key, pref.value_json, pref.updated_at || Date.now()],
      );
    }

    for (const provider of parsed.data.providers || []) {
      const id = String(provider.id || '').trim();
      const providerType = String(readField(provider, 'provider_type', 'providerType') || '').trim();
      if (!id || !providerType) continue;
      const nowIso = new Date().toISOString();
      const extraHeaders = readField(provider, 'extra_headers_json', 'extraHeaders');
      const capabilities = readField(provider, 'capabilities_json', 'capabilities');
      db.runSync(
        `INSERT OR REPLACE INTO ai_providers (
           id, provider_type, display_name, base_url, default_model, embedding_model,
           extra_headers_json, capabilities_json, is_active, secret_key_ref,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          providerType,
          String(readField(provider, 'display_name', 'displayName') || providerType),
          readNullableString(provider, 'base_url', 'baseUrl'),
          String(readField(provider, 'default_model', 'defaultModel') || ''),
          readNullableString(provider, 'embedding_model', 'embeddingModel'),
          typeof extraHeaders === 'string' ? extraHeaders : JSON.stringify(extraHeaders || {}),
          typeof capabilities === 'string' ? capabilities : JSON.stringify(capabilities || {}),
          Number(readField(provider, 'is_active', 'isActive') ? 1 : 0),
          `ai_key_${id}`,
          String(readField(provider, 'created_at', 'createdAt') || nowIso),
          String(readField(provider, 'updated_at', 'updatedAt') || nowIso),
        ],
      );
      providersRestored += 1;
    }

    for (const perm of parsed.data.toolPermissions || []) {
      const toolId = String(readField(perm, 'tool_id', 'toolId') || '').trim();
      const policy = String(perm.policy || '').trim();
      if (!toolId || !policy) continue;
      db.runSync(
        `INSERT OR REPLACE INTO tool_permissions (tool_id, policy, updated_at) VALUES (?, ?, ?)`,
        [toolId, policy, String(readField(perm, 'updated_at', 'updatedAt') || new Date().toISOString())],
      );
    }

    for (const conv of parsed.data.conversations || []) {
      const nowIso = new Date().toISOString();
      db.runSync(
        `INSERT OR REPLACE INTO conversations (id, title, mode, provider_id, model_id, summary, created_at, updated_at, archived_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          String(conv.id),
          String(conv.title || 'Chat'),
          String(conv.mode || 'chat'),
          readNullableString(conv, 'provider_id', 'providerId'),
          readNullableString(conv, 'model_id', 'modelId'),
          (conv.summary as string | null) ?? null,
          String(readField(conv, 'created_at', 'createdAt') || nowIso),
          String(readField(conv, 'updated_at', 'updatedAt') || nowIso),
          readNullableString(conv, 'archived_at', 'archivedAt'),
        ],
      );
      conversationsRestored += 1;
    }

    for (const msg of parsed.data.messages || []) {
      const nowIso = new Date().toISOString();
      db.runSync(
        `INSERT OR REPLACE INTO messages (id, conversation_id, role, content, tool_calls_json, tool_call_id, token_usage_json, source, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          String(msg.id),
          String(readField(msg, 'conversation_id', 'conversationId')),
          String(msg.role),
          String(msg.content || ''),
          readNullableString(msg, 'tool_calls_json', 'toolCallsJson'),
          readNullableString(msg, 'tool_call_id', 'toolCallId'),
          readNullableString(msg, 'token_usage_json', 'tokenUsageJson'),
          String(msg.source || 'text'),
          String(readField(msg, 'created_at', 'createdAt') || nowIso),
        ],
      );
    }

    const ftsReady = isFts5Available();
    for (const mem of parsed.data.memories || []) {
      const nowIso = new Date().toISOString();
      const memId = String(mem.id);
      const memContent = String(mem.content || '');
      const rawEntities = readField(mem, 'entities_json', 'entities');
      const entitiesJson =
        typeof rawEntities === 'string'
          ? rawEntities
          : JSON.stringify(Array.isArray(rawEntities) ? rawEntities : []);
      let entitiesText = '';
      try {
        const list = JSON.parse(entitiesJson) as unknown;
        if (Array.isArray(list)) entitiesText = list.map(String).join(' ');
      } catch {
        entitiesText = '';
      }

      db.runSync(
        `INSERT OR REPLACE INTO memories (
           id, memory_type, content, normalized_hash, entities_json,
           source_conversation_id, confidence, importance, reinforcement_count,
           last_accessed_at, pinned, status, superseded_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          memId,
          String(readField(mem, 'memory_type', 'memoryType') || 'fact'),
          memContent,
          String(readField(mem, 'normalized_hash', 'normalizedHash') || ''),
          entitiesJson,
          readNullableString(mem, 'source_conversation_id', 'sourceConversationId'),
          Number(mem.confidence ?? 0.8),
          Number(mem.importance ?? 0.5),
          Number(readField(mem, 'reinforcement_count', 'reinforcementCount') ?? 1),
          readNullableString(mem, 'last_accessed_at', 'lastAccessedAt'),
          Number(mem.pinned ? 1 : 0),
          String(mem.status || 'active'),
          readNullableString(mem, 'superseded_by', 'supersededBy'),
          String(readField(mem, 'created_at', 'createdAt') || nowIso),
          String(readField(mem, 'updated_at', 'updatedAt') || nowIso),
        ],
      );
      if (ftsReady) {
        db.runSync('DELETE FROM memories_fts WHERE memory_id = ?', [memId]);
        db.runSync(
          'INSERT INTO memories_fts (memory_id, content, entities_text) VALUES (?, ?, ?)',
          [memId, memContent, entitiesText],
        );
      }
      memoriesRestored += 1;
    }

    for (const sched of parsed.data.schedules || []) {
      const nowIso = new Date().toISOString();
      db.runSync(
        `INSERT OR REPLACE INTO local_call_schedules (
           id, user_id, title, ai_prompt, scheduled_at, timezone, recurrence,
           next_run_at, status, reminder_offset_minutes, reminder_sent_at,
           created_at, updated_at, sync_state, deleted_locally, last_synced_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'local', 0, NULL)`,
        [
          String(sched.id),
          DB_CONFIG.localUserScope,
          String(sched.title || 'Reminder'),
          String(readField(sched, 'ai_prompt', 'aiPrompt') || ''),
          String(readField(sched, 'scheduled_at', 'scheduledAt') || nowIso),
          String(sched.timezone || defaultTz),
          String(sched.recurrence || 'none'),
          readNullableString(sched, 'next_run_at', 'nextRunAt'),
          String(sched.status || 'active'),
          Number(readField(sched, 'reminder_offset_minutes', 'reminderOffsetMinutes') ?? 0),
          readNullableString(sched, 'reminder_sent_at', 'reminderSentAt'),
          String(readField(sched, 'created_at', 'createdAt') || nowIso),
          String(readField(sched, 'updated_at', 'updatedAt') || nowIso),
        ],
      );
      schedulesRestored += 1;
    }

    for (const sess of parsed.data.callSessions || []) {
      const nowIso = new Date().toISOString();
      const rawTranscript = readField(sess, 'transcript_json', 'transcript');
      const transcriptJson =
        typeof rawTranscript === 'string'
          ? rawTranscript
          : JSON.stringify(Array.isArray(rawTranscript) ? rawTranscript : []);
      const durationRaw = readField(sess, 'duration_ms', 'durationMs');
      db.runSync(
        `INSERT OR REPLACE INTO local_call_sessions (
           id, schedule_id, user_id, room_name, title, ai_prompt, status,
           direction, rang_at, answered_at, duration_ms, failure_reason,
           outcome_source, seen_at, trigger_key,
           started_at, ended_at, transcript_json, summary, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          String(sess.id),
          readNullableString(sess, 'schedule_id', 'scheduleId'),
          DB_CONFIG.localUserScope,
          String(readField(sess, 'room_name', 'roomName') || DB_CONFIG.defaultRoomName),
          String(sess.title || 'Kallie'),
          String(readField(sess, 'ai_prompt', 'aiPrompt') || ''),
          String(sess.status || 'answered'),
          String(sess.direction || 'outgoing'),
          readNullableString(sess, 'rang_at', 'rangAt'),
          readNullableString(sess, 'answered_at', 'answeredAt'),
          typeof durationRaw === 'number' ? durationRaw : null,
          readNullableString(sess, 'failure_reason', 'failureReason'),
          readNullableString(sess, 'outcome_source', 'outcomeSource'),
          readNullableString(sess, 'seen_at', 'seenAt'),
          readNullableString(sess, 'trigger_key', 'triggerKey'),
          readNullableString(sess, 'started_at', 'startedAt'),
          readNullableString(sess, 'ended_at', 'endedAt'),
          transcriptJson,
          (sess.summary as string | null) ?? null,
          String(readField(sess, 'created_at', 'createdAt') || nowIso),
          String(readField(sess, 'updated_at', 'updatedAt') || nowIso),
        ],
      );
      callSessionsRestored += 1;
    }
  });

  clearProviderKeyCache();
  clearMemoryVectorCache();
  syncAlarms();
  void localMemoryEngine.reindexEmbeddings().catch(() => {});

  return {
    memoriesRestored,
    conversationsRestored,
    schedulesRestored,
    providersRestored,
    callSessionsRestored,
  };
}

export function clearAllAppData(): void {
  const existingProviders = getProviders();
  for (const p of existingProviders) {
    if (p.secretKeyRef) {
      void secureVault.deleteSecret(p.secretKeyRef).catch(() => {});
    }
  }
  clearMemoryVectorCache();
  clearLocalData();
  nativeIncomingCall.clearAllCallStateAndJournal();
  clearProviderKeyCache();
  syncAlarms();
}
