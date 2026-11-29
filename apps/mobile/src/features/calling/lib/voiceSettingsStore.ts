import { createStoreListeners } from '../../../lib/createStoreListeners';
import { getPreference, PREFERENCE_KEYS, setPreference } from '../../../lib/db';
import { VoiceSettings } from '../../../types/database';

const VOICE_SETTINGS_PREF = PREFERENCE_KEYS.voiceSettings;

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  liveVoiceEnabled: true,
  voiceName: 'Aoede',
  useByokForVoice: true,
  customTokenServerUrl: null,
  preferredAudioOutput: 'speaker',
  listeningSpeed: 'balanced',
  languageMode: 'auto',
  wakeWordEnabled: true,
  wakeWordScreenOffEnabled: true,
};

export const AVAILABLE_VOICES = ['Aoede', 'Kore', 'Puck', 'Charon', 'Fenrir', 'Coral', 'Alloy'] as const;

const storeListeners = createStoreListeners();
let cachedVoiceSettings: VoiceSettings | null = null;

export function subscribeVoiceSettings(listener: () => void): () => void {
  return storeListeners.subscribe(listener);
}

export function getVoiceSettings(): VoiceSettings {
  if (cachedVoiceSettings) return cachedVoiceSettings;
  const saved = getPreference<Partial<VoiceSettings>>(VOICE_SETTINGS_PREF);
  cachedVoiceSettings = {
    ...DEFAULT_VOICE_SETTINGS,
    ...(saved || {}),
  };
  return cachedVoiceSettings;
}

export function updateVoiceSettings(patch: Partial<VoiceSettings>): VoiceSettings {
  const next: VoiceSettings = {
    ...getVoiceSettings(),
    ...patch,
  };
  cachedVoiceSettings = next;
  setPreference(VOICE_SETTINGS_PREF, next);
  storeListeners.notify();
  return next;
}
