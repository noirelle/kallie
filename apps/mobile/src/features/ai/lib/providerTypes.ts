import {
  AiProviderConfig,
  AiProviderType,
} from '../../../types/database';

export interface UnifiedToolDefinition {
  name: string;
  description: string;
  parameters: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export interface UnifiedToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /** Preserves Gemini 2.5 thinking-model signature across multi-step tool call replays. */
  thoughtSignature?: string;
}

export interface UnifiedChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCalls?: UnifiedToolCall[];
  toolCallId?: string;
  toolName?: string;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface UnifiedChatRequest {
  model: string;
  systemPrompt?: string;
  messages: UnifiedChatMessage[];
  tools?: UnifiedToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  jsonMode?: boolean;
}

export interface UnifiedChatResponse {
  text: string;
  toolCalls: UnifiedToolCall[];
  usage?: TokenUsage;
  finishReason?: string;
}

export interface StreamCallbacks {
  onTextDelta?: (delta: string) => void;
  onToolCall?: (call: UnifiedToolCall) => void;
  onUsage?: (usage: TokenUsage) => void;
}

export interface AiModelDescriptor {
  id: string;
  label: string;
  supportsTools: boolean;
  supportsStreaming: boolean;
  supportsVision: boolean;
  supportsJson: boolean;
}

export interface ConnectionTestResult {
  ok: boolean;
  latencyMs: number;
  modelsCount?: number;
  message: string;
}

export interface ProviderRuntimeConfig {
  config: AiProviderConfig;
  apiKey: string | null;
}

export interface AiProviderAdapter {
  readonly type: AiProviderType;
  listModels(runtime: ProviderRuntimeConfig): Promise<AiModelDescriptor[]>;
  testConnection(runtime: ProviderRuntimeConfig): Promise<ConnectionTestResult>;
  streamChat(
    request: UnifiedChatRequest,
    runtime: ProviderRuntimeConfig,
    callbacks?: StreamCallbacks,
    signal?: AbortSignal,
  ): Promise<UnifiedChatResponse>;
  embedText?(text: string, runtime: ProviderRuntimeConfig): Promise<Float32Array | null>;
}
