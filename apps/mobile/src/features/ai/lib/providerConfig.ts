import { AiProviderCapabilities, AiProviderType } from '../../../types/database';
import { appConfig } from '../../../lib/appConfig';
import type { AiModelDescriptor } from './providerTypes';

export interface ProviderPreset {
  type: AiProviderType;
  displayName: string;
  subtitle: string;
  defaultBaseUrl: string;
  defaultModel: string;
  embeddingModel: string | null;
  requiresApiKey: boolean;
  keyPlaceholder: string;
  capabilities: AiProviderCapabilities;
  suggestedModels: AiModelDescriptor[];
}

export const ANTHROPIC_API_VERSION = '2023-06-01';
export const FREE_GEMINI_KEY_URL = 'https://aistudio.google.com/apikey';

export const OPENROUTER_CONFIG = {
  providerId: 'provider-openrouter',
  pkceVerifierVaultKey: 'openrouter_pkce_verifier_v1',
  authUrl: 'https://openrouter.ai/auth',
  baseUrl: 'https://openrouter.ai/api/v1',
  callbackUrl: `${appConfig.appScheme}://oauth/openrouter`,
  defaultModel: 'google/gemini-2.5-flash',
  headers: {
    'HTTP-Referer': appConfig.appOrigin,
    'X-Title': 'Kallie AI Companion',
  },
} as const;

export const VOICE_REALTIME_CONFIG = {
  geminiWsEndpoint:
    'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent',
  geminiDefaultModel: 'models/gemini-2.5-flash-native-audio-preview-12-2025',
  geminiValidVoices: [
    'Aoede',
    'Kore',
    'Puck',
    'Charon',
    'Fenrir',
    'Leda',
    'Orus',
    'Zephyr',
  ] as const,
  openaiWsEndpoint: 'wss://api.openai.com/v1/realtime',
  openaiDefaultModel: 'gpt-4o-realtime-preview',
  maxInitialConnectAttempts: 2,
  reconnectBackoffMs: [600, 1200, 2000, 3000] as const,
  setupTimeoutMs: 8_000,
} as const;

export const PROVIDER_PRESETS: Record<AiProviderType, ProviderPreset> = {
  gemini: {
    type: 'gemini',
    displayName: 'Google Gemini',
    subtitle: 'Fast multimodal & direct real-time voice',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-2.5-flash',
    embeddingModel: 'text-embedding-004',
    requiresApiKey: true,
    keyPlaceholder: 'AIza...',
    capabilities: {
      streaming: true,
      tools: true,
      structuredJson: true,
      vision: true,
      embeddings: true,
      realtimeVoice: true,
    },
    suggestedModels: [
      { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', supportsTools: true, supportsStreaming: true, supportsVision: true, supportsJson: true },
      { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', supportsTools: true, supportsStreaming: true, supportsVision: true, supportsJson: true },
      { id: 'gemini-2.0-flash', label: 'Gemini 2.0 Flash', supportsTools: true, supportsStreaming: true, supportsVision: true, supportsJson: true },
    ],
  },
  openai: {
    type: 'openai',
    displayName: 'OpenAI',
    subtitle: 'GPT models, strict tools & embeddings',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4.1-mini',
    embeddingModel: 'text-embedding-3-small',
    requiresApiKey: true,
    keyPlaceholder: 'sk-...',
    capabilities: {
      streaming: true,
      tools: true,
      structuredJson: true,
      vision: true,
      embeddings: true,
      realtimeVoice: true,
    },
    suggestedModels: [
      { id: 'gpt-4.1-mini', label: 'GPT-4.1 Mini', supportsTools: true, supportsStreaming: true, supportsVision: true, supportsJson: true },
      { id: 'gpt-4.1', label: 'GPT-4.1', supportsTools: true, supportsStreaming: true, supportsVision: true, supportsJson: true },
      { id: 'gpt-4o-mini', label: 'GPT-4o Mini', supportsTools: true, supportsStreaming: true, supportsVision: true, supportsJson: true },
    ],
  },
  anthropic: {
    type: 'anthropic',
    displayName: 'Anthropic Claude',
    subtitle: 'Deep reasoning & reliable tool calling',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-sonnet-4-20250514',
    embeddingModel: null,
    requiresApiKey: true,
    keyPlaceholder: 'sk-ant-...',
    capabilities: {
      streaming: true,
      tools: true,
      structuredJson: true,
      vision: true,
      embeddings: false,
      realtimeVoice: false,
    },
    suggestedModels: [
      { id: 'claude-sonnet-4-20250514', label: 'Claude Sonnet 4', supportsTools: true, supportsStreaming: true, supportsVision: true, supportsJson: true },
      { id: 'claude-3-7-sonnet-latest', label: 'Claude 3.7 Sonnet', supportsTools: true, supportsStreaming: true, supportsVision: true, supportsJson: true },
      { id: 'claude-3-5-haiku-latest', label: 'Claude 3.5 Haiku', supportsTools: true, supportsStreaming: true, supportsVision: false, supportsJson: true },
    ],
  },
  openai_compatible: {
    type: 'openai_compatible',
    displayName: 'Custom / OpenAI-Compatible',
    subtitle: 'Ollama, OpenRouter, LM Studio, Groq, DeepSeek',
    defaultBaseUrl: 'http://localhost:11434/v1',
    defaultModel: 'llama3.2',
    embeddingModel: null,
    requiresApiKey: false,
    keyPlaceholder: 'Optional API key',
    capabilities: {
      streaming: true,
      tools: true,
      structuredJson: false,
      vision: false,
      embeddings: false,
      realtimeVoice: false,
    },
    suggestedModels: [
      { id: 'llama3.2', label: 'Llama 3.2 (Local)', supportsTools: true, supportsStreaming: true, supportsVision: false, supportsJson: false },
      { id: 'qwen2.5:7b', label: 'Qwen 2.5 7B (Local)', supportsTools: true, supportsStreaming: true, supportsVision: false, supportsJson: false },
    ],
  },
};
