export const CURRENT_SCHEMA_VERSION = 4;

export const DB_CONFIG = {
  defaultName: 'kallie.db',
  localUserScope: 'local',
  defaultRoomName: 'direct-serverless',
  defaultFallbackTimezone: 'UTC',
  pragmas: [
    'PRAGMA journal_mode = WAL',
    'PRAGMA foreign_keys = ON',
    'PRAGMA synchronous = NORMAL',
  ] as const,
} as const;

export const VAULT_CONFIG = {
  prefix: 'kallie_vault_',
  chunkSize: 1800,
  chunkMetaSuffix: '__chunks',
} as const;

export const RETENTION_LIMITS = {
  maxCallSessions: 100,
  maxAutomationRuns: 200,
  automationPruneInterval: 25,
  maxLocalAlarms: 20,
  localAlarmHorizonMs: 14 * 24 * 60 * 60 * 1000,
  expiredOneShotGraceMs: 5 * 60 * 1000,
  maxL1CacheEntries: 200,
  maxQueryEmbedCache: 64,
} as const;

/**
 * Active SQLite tables wiped by clearLocalData() in foreign-key-safe order.
 * local_preferences is intentionally excluded so device onboarding/identity survive
 * selective resets unless explicitly cleared.
 */
export const WIPEABLE_TABLES = [
  'memory_embeddings',
  'memories',
  'messages',
  'conversations',
  'automation_runs',
  'tool_permissions',
  'ai_providers',
  'local_call_schedules',
  'local_call_sessions',
  'cache_entries',
] as const;

/**
 * Existing local_preferences keys preserved byte-for-byte for seamless upgrades.
 */
export const PREFERENCE_KEYS = {
  voiceSettings: 'voice_settings_v2',
  desktopBridgeMeta: 'desktop_bridge_meta_v1',
  memoryAutoLearn: 'memory_auto_learn_enabled',
  onboardingCompleted: 'kallie:local_welcome_completed:v2',
  permissionMeta: 'kallie_permission_meta_v1',
  phoneControlSettings: 'kallie_phone_control_settings_v1',
  phoneControlFlags: 'kallie_phone_control_flags_v1',
  localInstallationId: 'local_installation_id',
} as const;
