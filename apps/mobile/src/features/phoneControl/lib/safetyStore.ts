import { getPreference, PREFERENCE_KEYS, setPreference } from '../../../lib/db';
import { generatePrefixedId } from '../../../lib/id';
import { phoneControlBridge } from './nativeBridge';
import {
  buildSpokenConfirmationPrompt,
  classifyTapRisk,
  classifyVoiceConfirmationUtterance,
  detectPreCommitDrift,
  isMessagingPackage,
  isSensitiveAppPackage,
  isSensitiveTapTarget,
  isTier3TapOnlyTarget,
  type ActionRiskTier,
  type ScreenDriftCheck,
  type TapRiskAssessment,
} from './safetyClassifier';

export {
  buildSpokenConfirmationPrompt,
  classifyTapRisk,
  classifyVoiceConfirmationUtterance,
  detectPreCommitDrift,
  isMessagingPackage,
  isSensitiveAppPackage,
  isSensitiveTapTarget,
  isTier3TapOnlyTarget,
  type ActionRiskTier,
  type ScreenDriftCheck,
  type TapRiskAssessment,
};

const PHONE_CONTROL_SETTINGS_KEY = PREFERENCE_KEYS.phoneControlSettings;

export interface PhoneControlSettings {
  dynamicNotchEnabled: boolean;
  confirmBeforeSending: boolean;
}

const DEFAULT_SETTINGS: PhoneControlSettings = {
  dynamicNotchEnabled: true,
  confirmBeforeSending: true,
};

export interface PendingConfirmationInfo {
  requestId: string;
  title: string;
  preview: string;
  approveLabel: string;
  allowVoiceApproval: boolean;
  voiceOnly: boolean;
}

interface PendingConfirm extends PendingConfirmationInfo {
  resolve: (result: { approved: boolean; via: 'notch' | 'voice' | 'timeout' | 'stopped' }) => void;
  timer: ReturnType<typeof setTimeout>;
}

const settingsListeners = new Set<(settings: PhoneControlSettings) => void>();
const stopListeners = new Set<() => void>();
const notchStopListeners = new Set<(info: { hadPendingConfirm: boolean }) => void>();
const confirmStateListeners = new Set<(pending: boolean) => void>();
const voiceConfirmHandlers = new Set<symbol>();
let pendingConfirm: PendingConfirm | null = null;
let automationEpoch = 0;
let nativeEventsBound = false;
let cachedSettings: PhoneControlSettings | null = null;

function notifyConfirmPending(pending: boolean): void {
  confirmStateListeners.forEach((cb) => {
    try {
      cb(pending);
    } catch {
      // Ignore subscriber error
    }
  });
}

export function initPhoneControlListeners(): void {
  if (nativeEventsBound) return;
  nativeEventsBound = true;

  phoneControlBridge.onNotchConfirm(({ requestId, approved }) => {
    if (pendingConfirm && pendingConfirm.requestId === requestId) {
      const current = pendingConfirm;
      pendingConfirm = null;
      clearTimeout(current.timer);
      notifyConfirmPending(false);
      current.resolve({ approved, via: 'notch' });
    }
  });

  phoneControlBridge.onNotchStop(() => {
    cancelActivePhoneAutomation('notch');
  });

  phoneControlBridge.onAutomationTimeout(() => {
    cancelActivePhoneAutomation('internal');
  });
}

// Bind native Orb Stop & Confirm events eagerly on module load
initPhoneControlListeners();

export function getPhoneControlSettings(): PhoneControlSettings {
  if (cachedSettings) return cachedSettings;
  const saved = getPreference<Partial<PhoneControlSettings>>(PHONE_CONTROL_SETTINGS_KEY);
  cachedSettings = {
    dynamicNotchEnabled:
      typeof saved?.dynamicNotchEnabled === 'boolean'
        ? saved.dynamicNotchEnabled
        : DEFAULT_SETTINGS.dynamicNotchEnabled,
    confirmBeforeSending:
      typeof saved?.confirmBeforeSending === 'boolean'
        ? saved.confirmBeforeSending
        : DEFAULT_SETTINGS.confirmBeforeSending,
  };
  return cachedSettings;
}

export function updatePhoneControlSettings(
  patch: Partial<PhoneControlSettings>,
): PhoneControlSettings {
  const next: PhoneControlSettings = {
    ...getPhoneControlSettings(),
    ...patch,
  };
  cachedSettings = next;
  setPreference(PHONE_CONTROL_SETTINGS_KEY, next);
  settingsListeners.forEach((cb) => {
    try {
      cb(next);
    } catch {
      // Ignore subscriber error
    }
  });
  return next;
}

export function subscribePhoneControlSettings(
  listener: (settings: PhoneControlSettings) => void,
): () => void {
  settingsListeners.add(listener);
  return () => {
    settingsListeners.delete(listener);
  };
}

export function subscribePhoneAutomationStop(listener: () => void): () => void {
  initPhoneControlListeners();
  stopListeners.add(listener);
  return () => {
    stopListeners.delete(listener);
  };
}

/**
 * Fires ONLY when the user physically drags the Floating Orb onto the ✕ dismiss target.
 * Internal cancellations (new user turn, Gemini toolCallCancellation, session teardown)
 * never trigger this listener so they cannot accidentally end the active call.
 */
export function subscribeNotchStopRequest(
  listener: (info: { hadPendingConfirm: boolean }) => void,
): () => void {
  initPhoneControlListeners();
  notchStopListeners.add(listener);
  return () => {
    notchStopListeners.delete(listener);
  };
}

export function subscribeConfirmationState(listener: (pending: boolean) => void): () => void {
  confirmStateListeners.add(listener);
  return () => {
    confirmStateListeners.delete(listener);
  };
}

export function isConfirmationPending(): boolean {
  return pendingConfirm !== null;
}

export function getPendingConfirmationInfo(): PendingConfirmationInfo | null {
  if (!pendingConfirm) return null;
  const { requestId, title, preview, approveLabel, allowVoiceApproval, voiceOnly } = pendingConfirm;
  return { requestId, title, preview, approveLabel, allowVoiceApproval, voiceOnly };
}

/**
 * Registers an active voice session capable of prompting & listening for Tier-2
 * voice-only confirmations (no Confirm Card popup). Returns an unregister callback.
 */
export function registerVoiceConfirmationHandler(): () => void {
  const token = Symbol('voice_confirm_handler');
  voiceConfirmHandlers.add(token);
  return () => {
    voiceConfirmHandlers.delete(token);
  };
}

export function hasActiveVoiceConfirmationHandler(): boolean {
  return voiceConfirmHandlers.size > 0;
}

export function getPhoneAutomationEpoch(): number {
  initPhoneControlListeners();
  return automationEpoch;
}

export function cancelActivePhoneAutomation(source: 'internal' | 'notch' = 'internal'): void {
  automationEpoch += 1;
  phoneControlBridge.clearNotchAction();
  const hadPendingConfirm = pendingConfirm !== null;
  if (pendingConfirm) {
    const current = pendingConfirm;
    pendingConfirm = null;
    clearTimeout(current.timer);
    phoneControlBridge.clearNotchConfirm(current.requestId);
    notifyConfirmPending(false);
    current.resolve({ approved: false, via: 'stopped' });
  }
  stopListeners.forEach((cb) => {
    try {
      cb();
    } catch {
      // Ignore listener error
    }
  });
  if (source === 'notch') {
    notchStopListeners.forEach((cb) => {
      try {
        cb({ hadPendingConfirm });
      } catch {
        // Ignore listener error
      }
    });
  }
}

function resolvePendingConfirmationByVoice(approved: boolean): boolean {
  if (!pendingConfirm) return false;
  const current = pendingConfirm;
  pendingConfirm = null;
  clearTimeout(current.timer);
  if (current.voiceOnly) {
    phoneControlBridge.clearNotchAction();
  } else {
    phoneControlBridge.clearNotchConfirm(current.requestId);
  }
  notifyConfirmPending(false);
  current.resolve({ approved, via: 'voice' });
  return true;
}

/**
 * Resolves a pending Send/Action confirmation via spoken transcript.
 * Partial transcripts can only cancel (never prematurely approve on words like
 * "wait, don't send"). Approvals require a final utterance with no cancel words.
 */
export function tryResolveConfirmationFromTranscript(
  transcript: string,
  isFinal = true,
): boolean {
  if (!pendingConfirm) return false;
  const verdict = classifyVoiceConfirmationUtterance(
    transcript,
    isFinal,
    pendingConfirm.allowVoiceApproval,
  );
  if (verdict === 'cancel') {
    return resolvePendingConfirmationByVoice(false);
  }
  if (verdict === 'approve') {
    return resolvePendingConfirmationByVoice(true);
  }
  return false;
}

/**
 * Re-checks live foreground package (and optional node label) right after user
 * confirmation so an unexpected popup or screen switch cannot hijack the action.
 */
export async function verifyPreCommitScreenState(params: {
  expectedPkg?: string;
  nodeIndex?: number;
  expectedLabel?: string;
  xy?: { x: number; y: number };
}): Promise<ScreenDriftCheck> {
  if (!phoneControlBridge.isAvailable()) {
    return { drifted: false };
  }
  try {
    const status = await phoneControlBridge.getDeviceStatus();
    const afterPkg = status?.foregroundPackage || '';
    let afterLabel = '';
    if (params.xy) {
      const hit = await phoneControlBridge.inspectNodeAt(params.xy.x, params.xy.y);
      afterLabel = hit.label || '';
    } else if (typeof params.nodeIndex === 'number' && params.nodeIndex >= 0) {
      afterLabel = await phoneControlBridge.inspectNodeLabel(params.nodeIndex);
    }
    return detectPreCommitDrift(
      { pkg: params.expectedPkg, targetLabel: params.expectedLabel },
      { pkg: afterPkg, targetLabel: afterLabel },
    );
  } catch {
    return { drifted: false };
  }
}

/**
 * Enforces Kallie's Tier 2/3 safety guardrails and explicit 'ask' policies.
 * - Shows the Monochrome Confirm Card when overlay is available.
 * - Tier-3 actions (Pay, Transfer, Delete, Permissions) set allowVoiceApproval=false
 *   (tap-only) and fail closed if the Confirm Card cannot be displayed.
 * - Tier-2 actions (Send, Post) allow spoken confirmation and fall back to voice-only
 *   confirmation if the overlay is unavailable.
 */
export async function requestSensitiveActionApproval(params: {
  title: string;
  preview: string;
  approveLabel?: string;
  timeoutMs?: number;
  forceConfirm?: boolean;
  allowVoiceApproval?: boolean;
}): Promise<{
  approved: boolean;
  via: 'auto_policy' | 'notch' | 'voice' | 'timeout' | 'stopped' | 'unavailable';
}> {
  initPhoneControlListeners();
  const settings = getPhoneControlSettings();
  if (!params.forceConfirm && !settings.confirmBeforeSending) {
    return { approved: true, via: 'auto_policy' };
  }

  if (!phoneControlBridge.isAvailable()) {
    return { approved: false, via: 'unavailable' };
  }

  if (pendingConfirm) {
    const prev = pendingConfirm;
    pendingConfirm = null;
    clearTimeout(prev.timer);
    phoneControlBridge.clearNotchConfirm(prev.requestId);
    notifyConfirmPending(false);
    prev.resolve({ approved: false, via: 'stopped' });
  }

  const requestId = generatePrefixedId('confirm');
  const timeoutMs = params.timeoutMs ?? 25_000;
  const allowVoiceApproval = params.allowVoiceApproval !== false;
  const approveLabel = params.approveLabel || 'Send';
  // During active voice calls, ALL confirmations (Tier-2 and Tier-3) are 100% hands-free voice-only
  // with NO Confirm Card popup. Text Chat (no active voice session) falls back to the Confirm Card.
  const voiceOnly = allowVoiceApproval && hasActiveVoiceConfirmationHandler();

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (pendingConfirm?.requestId === requestId) {
        const wasVoiceOnly = pendingConfirm.voiceOnly;
        pendingConfirm = null;
        if (wasVoiceOnly) {
          phoneControlBridge.clearNotchAction();
        } else {
          phoneControlBridge.clearNotchConfirm(requestId);
        }
        notifyConfirmPending(false);
        resolve({ approved: false, via: 'timeout' });
      }
    }, timeoutMs);

    pendingConfirm = {
      requestId,
      title: params.title,
      preview: params.preview,
      approveLabel,
      allowVoiceApproval,
      voiceOnly,
      resolve,
      timer,
    };
    notifyConfirmPending(true);

    if (voiceOnly) {
      if (settings.dynamicNotchEnabled) {
        phoneControlBridge.updateNotch('confirm', 'Say Yes or Cancel', 0.25);
      }
      return;
    }

    void phoneControlBridge
      .tryShowNotchConfirm(requestId, params.title, params.preview, approveLabel)
      .then((shown) => {
        if (!shown && !allowVoiceApproval && pendingConfirm?.requestId === requestId) {
          // Tier-3 tap-only actions cannot proceed without a visible Confirm Card
          pendingConfirm = null;
          clearTimeout(timer);
          notifyConfirmPending(false);
          resolve({ approved: false, via: 'unavailable' });
        }
        // If !shown && allowVoiceApproval: keep pendingConfirm active for Tier-2 voice-only fallback
      })
      .catch(() => {
        if (!allowVoiceApproval && pendingConfirm?.requestId === requestId) {
          pendingConfirm = null;
          clearTimeout(timer);
          notifyConfirmPending(false);
          resolve({ approved: false, via: 'unavailable' });
        }
      });
  });
}
