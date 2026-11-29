export type RecurrenceType = 'none' | 'daily' | 'weekly';
export type ScheduleStatus = 'active' | 'paused' | 'completed';

export type CallOutcomeStatus =
  | 'answered'
  | 'missed'
  | 'declined'
  | 'failed'
  | 'cancelled';

export type CallSessionStatus =
  | 'ringing'
  | 'connecting'
  | 'accepted'
  | 'in_progress'
  | 'completed'
  | CallOutcomeStatus;

export type CallDirection = 'incoming' | 'outgoing';

export type CallOutcomeSource =
  | 'native_timeout'
  | 'native_action'
  | 'js_modal'
  | 'js_timeout_fallback'
  | 'voice_session'
  | 'schedule_cancelled'
  | 'delivery_preflight';

export type AiProviderType = 'anthropic' | 'openai' | 'gemini' | 'openai_compatible';

export interface AiProviderCapabilities {
  streaming: boolean;
  tools: boolean;
  structuredJson: boolean;
  vision: boolean;
  embeddings: boolean;
  realtimeVoice: boolean;
}

export interface AiProviderConfig {
  id: string;
  providerType: AiProviderType;
  displayName: string;
  baseUrl: string | null;
  defaultModel: string;
  embeddingModel: string | null;
  extraHeaders: Record<string, string>;
  capabilities: AiProviderCapabilities;
  isActive: boolean;
  secretKeyRef: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface VoiceSettings {
  liveVoiceEnabled: boolean;
  voiceName: string;
  useByokForVoice: boolean;
  customTokenServerUrl: string | null;
  preferredAudioOutput: 'speaker' | 'earpiece';
  listeningSpeed?: 'snappy' | 'balanced' | 'patient';
  languageMode?: 'auto' | 'en-PH' | 'en-US' | 'fil-PH';
  wakeWordEnabled?: boolean;
  wakeWordScreenOffEnabled?: boolean;
}

export interface ConversationRecord {
  id: string;
  title: string;
  mode: 'chat' | 'voice' | 'hybrid';
  providerId: string | null;
  modelId: string | null;
  summary: string | null;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

export interface ChatMessageRecord {
  id: string;
  conversationId: string;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCallsJson?: string | null;
  toolCallId?: string | null;
  tokenUsageJson?: string | null;
  source: 'text' | 'voice_transcript' | 'automation';
  createdAt: string;
}

export type MemoryType = 'preference' | 'fact' | 'episodic' | 'procedural';

export interface MemoryRecord {
  id: string;
  memoryType: MemoryType;
  content: string;
  normalizedHash: string;
  entities: string[];
  sourceConversationId: string | null;
  confidence: number;
  importance: number;
  reinforcementCount: number;
  lastAccessedAt: string | null;
  pinned: boolean;
  status: 'active' | 'superseded' | 'archived';
  supersededBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export type ToolPermissionPolicy = 'allow' | 'ask' | 'deny';

export interface ToolPermissionRecord {
  toolId: string;
  policy: ToolPermissionPolicy;
  updatedAt: string;
}

export interface AutomationRunRecord {
  id: string;
  toolId: string;
  conversationId: string | null;
  inputJson: string;
  outputJson: string | null;
  status: 'pending' | 'approved' | 'executed' | 'denied' | 'failed';
  createdAt: string;
}

export interface CallSchedule {
  id: string;
  userId: string;
  title: string;
  aiPrompt: string;
  scheduledAt: string;
  timezone: string;
  recurrence: RecurrenceType;
  nextRunAt: string | null;
  status: ScheduleStatus;
  reminderOffsetMinutes?: number;
  reminderSentAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TranscriptEntry {
  role: 'user' | 'assistant';
  text: string;
  timestamp: string;
}

export interface CallSession {
  id: string;
  scheduleId: string | null;
  userId?: string;
  deviceId?: string;
  roomName: string;
  title: string;
  aiPrompt: string;
  status: CallSessionStatus;
  direction?: CallDirection;
  rangAt?: string | null;
  answeredAt?: string | null;
  durationMs?: number | null;
  failureReason?: string | null;
  outcomeSource?: CallOutcomeSource | null;
  seenAt?: string | null;
  triggerKey?: string | null;
  startedAt: string | null;
  endedAt: string | null;
  transcript: TranscriptEntry[];
  summary: string | null;
  createdAt: string;
  updatedAt: string;
}
