import { createStoreListeners } from '../../../lib/createStoreListeners';
import { getPreference, PREFERENCE_KEYS, setPreference } from '../../../lib/db';

const PHONE_CONTROL_FLAGS_KEY = PREFERENCE_KEYS.phoneControlFlags;

export interface PhoneControlFeatureFlags {
  /** Enables compound native macro execution (run_ui_plan) once introduced in Phase 3. */
  enableUiPlanMacro: boolean;
  /** Enables terse line-oriented UI snapshots once introduced in Phase 2. */
  useCompactSnapshot: boolean;
  /** Starts shortService FGS + HeadlessJsTask when Text Chat runs cross-app phone tools. */
  enableShortServiceChatAutomation: boolean;
}

const DEFAULT_FLAGS: PhoneControlFeatureFlags = {
  enableUiPlanMacro: false,
  useCompactSnapshot: false,
  enableShortServiceChatAutomation: true,
};

type FlagsListener = (flags: PhoneControlFeatureFlags) => void;

const storeListeners = createStoreListeners<[PhoneControlFeatureFlags]>();
let cachedFlags: PhoneControlFeatureFlags | null = null;

export function getPhoneControlFlags(): PhoneControlFeatureFlags {
  if (cachedFlags) return cachedFlags;
  const saved = getPreference<Partial<PhoneControlFeatureFlags>>(PHONE_CONTROL_FLAGS_KEY);
  cachedFlags = {
    enableUiPlanMacro:
      typeof saved?.enableUiPlanMacro === 'boolean'
        ? saved.enableUiPlanMacro
        : DEFAULT_FLAGS.enableUiPlanMacro,
    useCompactSnapshot:
      typeof saved?.useCompactSnapshot === 'boolean'
        ? saved.useCompactSnapshot
        : DEFAULT_FLAGS.useCompactSnapshot,
    enableShortServiceChatAutomation:
      typeof saved?.enableShortServiceChatAutomation === 'boolean'
        ? saved.enableShortServiceChatAutomation
        : DEFAULT_FLAGS.enableShortServiceChatAutomation,
  };
  return cachedFlags;
}

export function updatePhoneControlFlags(
  patch: Partial<PhoneControlFeatureFlags>,
): PhoneControlFeatureFlags {
  const next: PhoneControlFeatureFlags = {
    ...getPhoneControlFlags(),
    ...patch,
  };
  cachedFlags = next;
  setPreference(PHONE_CONTROL_FLAGS_KEY, next);
  storeListeners.notify(next);
  return next;
}

export function resetPhoneControlFlags(): PhoneControlFeatureFlags {
  return updatePhoneControlFlags(DEFAULT_FLAGS);
}

export function subscribePhoneControlFlags(listener: FlagsListener): () => void {
  return storeListeners.subscribe(listener);
}
