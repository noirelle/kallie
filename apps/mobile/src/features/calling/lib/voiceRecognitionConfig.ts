export type VoiceListeningSpeed = 'snappy' | 'balanced' | 'patient';
export type VoiceLanguageMode = 'auto' | 'en-PH' | 'en-US' | 'fil-PH';

export interface GeminiVadConfig {
  disabled: false;
  startOfSpeechSensitivity: 'START_SENSITIVITY_HIGH' | 'START_SENSITIVITY_LOW';
  endOfSpeechSensitivity: 'END_SENSITIVITY_HIGH' | 'END_SENSITIVITY_LOW';
  prefixPaddingMs: number;
  silenceDurationMs: number;
}

export interface OpenAiAudioConfig {
  input_audio_noise_reduction: { type: 'near_field' | 'far_field' };
  input_audio_transcription: { model: string; prompt?: string };
  turn_detection: {
    type: 'semantic_vad';
    eagerness: 'low' | 'medium' | 'high';
    interrupt_response: boolean;
  };
}

export interface AndroidSpeechListenOptions {
  localeTag: string;
  languageMode: VoiceLanguageMode;
  silenceMs: number;
  preferOnDevice: boolean;
  biasingStrings: string[];
}

const DEFAULT_BIASING_STRINGS = [
  'Kallie',
  'Messenger',
  'GCash',
  'Maya',
  'WhatsApp',
  'YouTube',
  'Spotify',
  'Chrome',
  'TikTok',
  'Instagram',
  'sige',
  'huwag',
  'ipadala',
  'cancel',
  'confirm',
] as const;

/**
 * Gemini Live automaticActivityDetection tuning paired with KallieAudioPreprocessor's
 * 85 Hz HPF + speech-gated AGC + soft -16 dB noise gate.
 * END_SENSITIVITY_HIGH eliminates 3–10s stalls in rooms with fans/AC/keyboard noise.
 */
export function getGeminiVadConfig(
  speed: VoiceListeningSpeed = 'balanced',
): GeminiVadConfig {
  switch (speed) {
    case 'snappy':
      return {
        disabled: false,
        startOfSpeechSensitivity: 'START_SENSITIVITY_HIGH',
        endOfSpeechSensitivity: 'END_SENSITIVITY_HIGH',
        prefixPaddingMs: 100,
        silenceDurationMs: 200,
      };
    case 'patient':
      return {
        disabled: false,
        startOfSpeechSensitivity: 'START_SENSITIVITY_HIGH',
        endOfSpeechSensitivity: 'END_SENSITIVITY_HIGH',
        prefixPaddingMs: 160,
        silenceDurationMs: 520,
      };
    case 'balanced':
    default:
      return {
        disabled: false,
        startOfSpeechSensitivity: 'START_SENSITIVITY_HIGH',
        endOfSpeechSensitivity: 'END_SENSITIVITY_HIGH',
        prefixPaddingMs: 120,
        silenceDurationMs: 280,
      };
  }
}

/**
 * OpenAI Realtime session audio configuration:
 * - Dynamic far_field (speakerphone) vs near_field (headset/earpiece) noise reduction
 * - gpt-4o-transcribe with EN/Filipino/Taglish domain prompt for far lower WER
 * - semantic_vad so mid-sentence pauses aren't cut off while finished commands commit fast
 */
export function getOpenAiAudioConfig(params: {
  speed?: VoiceListeningSpeed;
  languageMode?: VoiceLanguageMode;
  useFarField: boolean;
}): OpenAiAudioConfig {
  const speed = params.speed ?? 'balanced';
  const languageMode = params.languageMode ?? 'auto';
  const eagerness: 'low' | 'medium' | 'high' =
    speed === 'snappy' ? 'high' : speed === 'patient' ? 'low' : 'medium';

  const prompt =
    languageMode === 'en-US'
      ? 'Natural conversational English voice assistant commands. Common names: Kallie, Messenger, WhatsApp, YouTube, Spotify.'
      : 'Natural conversational English, Filipino, and Taglish voice commands. Common terms: Kallie, Messenger, GCash, Maya, YouTube, Spotify, sige, huwag, ipadala, buksan.';

  return {
    input_audio_noise_reduction: {
      type: params.useFarField ? 'far_field' : 'near_field',
    },
    input_audio_transcription: {
      model: 'gpt-4o-transcribe',
      prompt,
    },
    turn_detection: {
      type: 'semantic_vad',
      eagerness,
      interrupt_response: true,
    },
  };
}

/**
 * Builds Android SpeechRecognizer options with API 33+ on-device preference,
 * EN/Filipino language detection, latency-tuned silence window, and app-name biasing.
 */
export function getAndroidSpeechOptions(params: {
  speed?: VoiceListeningSpeed;
  languageMode?: VoiceLanguageMode;
  extraBiasing?: string[];
}): AndroidSpeechListenOptions {
  const speed = params.speed ?? 'balanced';
  const languageMode = params.languageMode ?? 'auto';
  const silenceMs = speed === 'snappy' ? 420 : speed === 'patient' ? 800 : 550;
  const localeTag =
    languageMode === 'fil-PH'
      ? 'fil-PH'
      : languageMode === 'en-US'
        ? 'en-US'
        : 'en-PH';

  const seen = new Set<string>();
  const biasingStrings: string[] = [];
  for (const raw of [...DEFAULT_BIASING_STRINGS, ...(params.extraBiasing || [])]) {
    const clean = raw.trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    biasingStrings.push(clean);
    if (biasingStrings.length >= 40) break;
  }

  return {
    localeTag,
    languageMode,
    silenceMs,
    preferOnDevice: true,
    biasingStrings,
  };
}

/**
 * Checks primary transcript and up to top-N alternative STT hypotheses so slight
 * accent or Taglish mis-ranks in slot #1 still match confirmations accurately.
 */
export function resolveWithAlternatives(
  primary: string,
  alternatives: string[] | undefined,
  matcher: (candidate: string) => boolean,
): boolean {
  const tested = new Set<string>();
  const ordered = [primary, ...(alternatives || [])];
  for (const raw of ordered) {
    const clean = raw?.trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (tested.has(key)) continue;
    tested.add(key);
    if (matcher(clean)) {
      return true;
    }
  }
  return false;
}
