import { Linking, PermissionsAndroid, Platform } from 'react-native';
import { getPreference, PREFERENCE_KEYS, setPreference } from '../../../lib/db';
import { nativeIncomingCall } from '../../calling/lib/nativeIncomingCall';
import { phoneControlBridge } from '../../phoneControl/lib/nativeBridge';

export type PermissionId =
  | 'microphone'
  | 'notifications'
  | 'fullScreenIntent'
  | 'exactAlarms'
  | 'batteryOptimization'
  | 'overlay'
  | 'bluetoothConnect'
  | 'camera'
  | 'accessibility'
  | 'notificationAccess';

export type PermissionStatus = 'granted' | 'degraded' | 'denied' | 'blocked' | 'unavailable';

export interface InstallSourceInfo {
  installerPackage: string;
  isSideloaded: boolean;
}

export interface PermissionDescriptor {
  id: PermissionId;
  title: string;
  description: string;
  required: boolean;
  supported: boolean;
}

export interface PermissionMeta {
  asked: boolean;
  wasEverGranted: boolean;
  revoked: boolean;
  blocked: boolean;
}

export interface PermissionSnapshot {
  hydrated: boolean;
  statuses: Record<PermissionId, PermissionStatus>;
  meta: Record<PermissionId, PermissionMeta>;
  busyKey: PermissionId | null;
  installSource: InstallSourceInfo | null;
}

const PERMISSION_META_PREF_KEY = PREFERENCE_KEYS.permissionMeta;

const IS_ANDROID = Platform.OS === 'android';
const ANDROID_API = IS_ANDROID ? Number(Platform.Version) : 0;

export const SUPPORTS_NOTIFICATIONS_RUNTIME = !IS_ANDROID || ANDROID_API >= 33;
export const SUPPORTS_FULL_SCREEN_INTENT_TOGGLE = IS_ANDROID && ANDROID_API >= 34;
export const SUPPORTS_EXACT_ALARM_CHECK = IS_ANDROID && ANDROID_API >= 31;
export const SUPPORTS_BLUETOOTH_CONNECT_RUNTIME = IS_ANDROID && ANDROID_API >= 31;
export const SUPPORTS_RESTRICTED_SETTINGS_GUIDE = IS_ANDROID && ANDROID_API >= 33;

export const PERMISSION_DESCRIPTORS: readonly PermissionDescriptor[] = [
  {
    id: 'microphone',
    title: 'Microphone',
    description: 'Required so Kallie can hear you during live voice calls.',
    required: true,
    supported: true,
  },
  {
    id: 'notifications',
    title: 'Notifications',
    description: 'Delivers incoming scheduled calls, reminders, and missed AI call alerts.',
    required: false,
    supported: true,
  },
  {
    id: 'fullScreenIntent',
    title: 'Full-screen calls',
    description: 'Allows incoming Kallie calls to ring over your lock screen.',
    required: false,
    supported: SUPPORTS_FULL_SCREEN_INTENT_TOGGLE,
  },
  {
    id: 'exactAlarms',
    title: 'Exact call alarms',
    description: 'Fires scheduled AI calls on time even while the phone is idle or locked.',
    required: false,
    supported: SUPPORTS_EXACT_ALARM_CHECK,
  },
  {
    id: 'batteryOptimization',
    title: 'Unrestricted battery',
    description:
      'Keeps screen-off "Hello Kallie" wake-word listening and scheduled calls reliable.',
    required: false,
    supported: IS_ANDROID,
  },
  {
    id: 'overlay',
    title: 'Floating Aura overlay',
    description: 'Lets the Solar Core floating orb appear smoothly over other apps during calls.',
    required: false,
    supported: IS_ANDROID,
  },
  {
    id: 'bluetoothConnect',
    title: 'Bluetooth headsets',
    description: 'Routes voice calls automatically to Bluetooth earbuds and headsets.',
    required: false,
    supported: SUPPORTS_BLUETOOTH_CONNECT_RUNTIME,
  },
  {
    id: 'accessibility',
    title: 'Phone Control & Notch',
    description:
      'Allows Kallie to show the live Dynamic Notch pill and tap/type in apps when you ask.',
    required: false,
    supported: IS_ANDROID,
  },
  {
    id: 'notificationAccess',
    title: 'Quick Reply (Messenger)',
    description:
      'Lets Kallie read and reply to incoming chat notifications in one step.',
    required: false,
    supported: IS_ANDROID,
  },
] as const;

type PermissionListener = (snapshot: PermissionSnapshot) => void;

const DEFAULT_META: PermissionMeta = {
  asked: false,
  wasEverGranted: false,
  revoked: false,
  blocked: false,
};

function createInitialMeta(): Record<PermissionId, PermissionMeta> {
  const persisted = getPreference<Partial<Record<PermissionId, Partial<PermissionMeta>>>>(
    PERMISSION_META_PREF_KEY,
  );
  const build = (id: PermissionId): PermissionMeta => ({
    ...DEFAULT_META,
    ...(persisted?.[id] || {}),
  });
  return {
    microphone: build('microphone'),
    notifications: build('notifications'),
    fullScreenIntent: build('fullScreenIntent'),
    exactAlarms: build('exactAlarms'),
    batteryOptimization: build('batteryOptimization'),
    overlay: build('overlay'),
    bluetoothConnect: build('bluetoothConnect'),
    camera: build('camera'),
    accessibility: build('accessibility'),
    notificationAccess: build('notificationAccess'),
  };
}

let state: PermissionSnapshot = {
  hydrated: !IS_ANDROID,
  statuses: {
    microphone: IS_ANDROID ? 'denied' : 'granted',
    notifications: IS_ANDROID && ANDROID_API >= 33 ? 'denied' : 'granted',
    fullScreenIntent: SUPPORTS_FULL_SCREEN_INTENT_TOGGLE ? 'denied' : 'granted',
    exactAlarms: SUPPORTS_EXACT_ALARM_CHECK ? 'denied' : 'granted',
    batteryOptimization: IS_ANDROID ? 'denied' : 'granted',
    overlay: IS_ANDROID ? 'denied' : 'granted',
    bluetoothConnect: SUPPORTS_BLUETOOTH_CONNECT_RUNTIME ? 'denied' : 'granted',
    camera: IS_ANDROID ? 'denied' : 'granted',
    accessibility: IS_ANDROID ? 'denied' : 'unavailable',
    notificationAccess: IS_ANDROID ? 'denied' : 'unavailable',
  },
  meta: createInitialMeta(),
  busyKey: null,
  installSource: null,
};

const listeners = new Set<PermissionListener>();
let inFlightRefreshAll: Promise<PermissionSnapshot> | null = null;
const inFlightChecks = new Map<PermissionId, Promise<PermissionStatus>>();
const inFlightRequests = new Map<PermissionId, Promise<PermissionStatus>>();
let a11yStatusBound = false;

function ensureA11yStatusListener(): void {
  if (a11yStatusBound || !IS_ANDROID) return;
  a11yStatusBound = true;
  phoneControlBridge.onAccessibilityStatus(() => {
    void refreshAll();
  });
}

function persistMeta(meta: Record<PermissionId, PermissionMeta>): void {
  setPreference(PERMISSION_META_PREF_KEY, meta);
}

function cloneMetaRecord(
  meta: Record<PermissionId, PermissionMeta>,
): Record<PermissionId, PermissionMeta> {
  return {
    microphone: { ...meta.microphone },
    notifications: { ...meta.notifications },
    fullScreenIntent: { ...meta.fullScreenIntent },
    exactAlarms: { ...meta.exactAlarms },
    batteryOptimization: { ...meta.batteryOptimization },
    overlay: { ...meta.overlay },
    bluetoothConnect: { ...meta.bluetoothConnect },
    camera: { ...meta.camera },
    accessibility: { ...meta.accessibility },
    notificationAccess: { ...meta.notificationAccess },
  };
}

function emit(): void {
  const snapshot: PermissionSnapshot = {
    hydrated: state.hydrated,
    statuses: { ...state.statuses },
    meta: cloneMetaRecord(state.meta),
    busyKey: state.busyKey,
    installSource: state.installSource ? { ...state.installSource } : null,
  };
  listeners.forEach((listener) => {
    try {
      listener(snapshot);
    } catch {
      // Ignore individual subscriber errors
    }
  });
}

function applyServiceStatus(
  id: 'accessibility' | 'notificationAccess',
  enabled: boolean,
  connected: boolean,
): { status: PermissionStatus; changed: boolean } {
  const prevMeta = state.meta[id];
  const nextStatus: PermissionStatus = connected
    ? 'granted'
    : enabled
      ? 'degraded'
      : prevMeta.blocked
        ? 'blocked'
        : 'denied';
  const nextMeta: PermissionMeta = {
    asked: prevMeta.asked || connected || enabled,
    wasEverGranted: prevMeta.wasEverGranted || connected,
    revoked: !connected && !enabled && prevMeta.wasEverGranted,
    blocked: connected ? false : prevMeta.blocked,
  };

  const changed =
    state.statuses[id] !== nextStatus ||
    prevMeta.asked !== nextMeta.asked ||
    prevMeta.wasEverGranted !== nextMeta.wasEverGranted ||
    prevMeta.revoked !== nextMeta.revoked ||
    prevMeta.blocked !== nextMeta.blocked;

  state.statuses[id] = nextStatus;
  state.meta[id] = nextMeta;

  if (changed) {
    persistMeta(state.meta);
  }
  return { status: nextStatus, changed };
}

function applyCheckedStatus(
  id: PermissionId,
  granted: boolean,
): { status: PermissionStatus; changed: boolean } {
  const prevMeta = state.meta[id];
  const nextStatus: PermissionStatus = granted
    ? 'granted'
    : prevMeta.blocked
      ? 'blocked'
      : 'denied';

  const nextMeta: PermissionMeta = {
    asked: prevMeta.asked || granted,
    wasEverGranted: prevMeta.wasEverGranted || granted,
    revoked: !granted && prevMeta.wasEverGranted,
    blocked: granted ? false : prevMeta.blocked,
  };

  const changed =
    state.statuses[id] !== nextStatus ||
    prevMeta.asked !== nextMeta.asked ||
    prevMeta.wasEverGranted !== nextMeta.wasEverGranted ||
    prevMeta.revoked !== nextMeta.revoked ||
    prevMeta.blocked !== nextMeta.blocked;

  state.statuses[id] = nextStatus;
  state.meta[id] = nextMeta;

  if (changed) {
    persistMeta(state.meta);
  }
  return { status: nextStatus, changed };
}

async function checkNativePermissionRaw(id: PermissionId): Promise<boolean> {
  if (!IS_ANDROID) {
    return true;
  }
  try {
    switch (id) {
      case 'microphone':
        return await PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO);
      case 'notifications':
        if (ANDROID_API < 33) return true;
        return await PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
      case 'fullScreenIntent':
        if (!SUPPORTS_FULL_SCREEN_INTENT_TOGGLE) return true;
        return await nativeIncomingCall.canUseFullScreenIntent();
      case 'exactAlarms':
        if (!SUPPORTS_EXACT_ALARM_CHECK) return true;
        return await nativeIncomingCall.canScheduleExactAlarms();
      case 'batteryOptimization':
        return await nativeIncomingCall.isIgnoringBatteryOptimizations();
      case 'overlay':
        return await nativeIncomingCall.canDrawOverlays();
      case 'bluetoothConnect':
        if (!SUPPORTS_BLUETOOTH_CONNECT_RUNTIME) return true;
        return await PermissionsAndroid.check(
          PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT,
        );
      case 'camera':
        return await PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.CAMERA);
      case 'accessibility': {
        const caps = await phoneControlBridge.getCapabilities();
        return caps.accessibilityConnected;
      }
      case 'notificationAccess': {
        const caps = await phoneControlBridge.getCapabilities();
        return caps.notificationAccessConnected;
      }
    }
  } catch {
    return false;
  }
}

/**
 * Pure non-prompting live status check (single-flight deduplicated).
 * Never displays an OS permission dialog.
 */
async function checkPermission(id: PermissionId): Promise<PermissionStatus> {
  if (!IS_ANDROID) {
    return 'granted';
  }
  const existing = inFlightChecks.get(id);
  if (existing) {
    return existing;
  }

  const promise = (async () => {
    let result: { status: PermissionStatus; changed: boolean };
    if (id === 'accessibility' || id === 'notificationAccess') {
      const caps = await phoneControlBridge.getCapabilities();
      result =
        id === 'accessibility'
          ? applyServiceStatus('accessibility', caps.accessibilityEnabled, caps.accessibilityConnected)
          : applyServiceStatus(
              'notificationAccess',
              caps.notificationAccessEnabled,
              caps.notificationAccessConnected,
            );
    } else {
      const granted = await checkNativePermissionRaw(id);
      result = applyCheckedStatus(id, granted);
    }
    if (result.changed) {
      emit();
    }
    return result.status;
  })().finally(() => {
    inFlightChecks.delete(id);
  });

  inFlightChecks.set(id, promise);
  return promise;
}

/**
 * Silently refreshes all managed permissions in parallel without prompting.
 * Automatically detects permissions granted, degraded, or revoked in system Settings.
 * Only notifies subscribers when hydration or permission status actually changes.
 */
async function refreshAll(): Promise<PermissionSnapshot> {
  ensureA11yStatusListener();
  if (!IS_ANDROID) {
    if (!state.hydrated) {
      state.hydrated = true;
      emit();
    }
    return getSnapshot();
  }
  if (inFlightRefreshAll) {
    return inFlightRefreshAll;
  }

  inFlightRefreshAll = (async () => {
    const [mic, notif, fsi, exact, battery, overlay, bt, caps, source] = await Promise.all([
      checkNativePermissionRaw('microphone'),
      checkNativePermissionRaw('notifications'),
      checkNativePermissionRaw('fullScreenIntent'),
      checkNativePermissionRaw('exactAlarms'),
      checkNativePermissionRaw('batteryOptimization'),
      checkNativePermissionRaw('overlay'),
      checkNativePermissionRaw('bluetoothConnect'),
      phoneControlBridge.getCapabilities(),
      state.installSource ? Promise.resolve(state.installSource) : phoneControlBridge.getInstallSource(),
    ]);
    const sourceChanged =
      state.installSource?.isSideloaded !== source.isSideloaded ||
      state.installSource?.installerPackage !== source.installerPackage;
    state.installSource = source;

    const results = [
      applyCheckedStatus('microphone', mic),
      applyCheckedStatus('notifications', notif),
      applyCheckedStatus('fullScreenIntent', fsi),
      applyCheckedStatus('exactAlarms', exact),
      applyCheckedStatus('batteryOptimization', battery),
      applyCheckedStatus('overlay', overlay),
      applyCheckedStatus('bluetoothConnect', bt),
      applyServiceStatus('accessibility', caps.accessibilityEnabled, caps.accessibilityConnected),
      applyServiceStatus(
        'notificationAccess',
        caps.notificationAccessEnabled,
        caps.notificationAccessConnected,
      ),
    ];
    const hydrationChanged = !state.hydrated;
    state.hydrated = true;
    if (hydrationChanged || sourceChanged || results.some((r) => r.changed)) {
      emit();
    }
    return getSnapshot();
  })().finally(() => {
    inFlightRefreshAll = null;
  });

  return inFlightRefreshAll;
}

async function openSystemSettings(id?: PermissionId): Promise<void> {
  try {
    if (IS_ANDROID && id === 'fullScreenIntent') {
      const opened = await nativeIncomingCall.openFullScreenIntentSettings();
      if (opened) return;
    }
    if (IS_ANDROID && id === 'exactAlarms') {
      const opened = await nativeIncomingCall.openExactAlarmSettings();
      if (opened) return;
    }
    if (IS_ANDROID && id === 'batteryOptimization') {
      const opened = await nativeIncomingCall.openBatteryOptimizationSettings();
      if (opened) return;
    }
    if (IS_ANDROID && id === 'overlay') {
      const opened = await nativeIncomingCall.openOverlaySettings();
      if (opened) return;
    }
    if (IS_ANDROID && id === 'notifications') {
      const opened = await nativeIncomingCall.openNotificationSettings();
      if (opened) return;
    }
    if (IS_ANDROID && id === 'accessibility') {
      const opened = await phoneControlBridge.openAccessibilitySettings();
      if (opened) return;
    }
    if (IS_ANDROID && id === 'notificationAccess') {
      const opened = await phoneControlBridge.openNotificationListenerSettings();
      if (opened) return;
    }
    await Linking.openSettings();
  } catch {
    // Safe fallback if Settings intent is unavailable
  }
}

/**
 * Explicit user-initiated permission toggle / request (called ONLY from the
 * Permission Management page, Onboarding step, or explicit optional feature toggle).
 * - Deduplicated so concurrent taps never stack OS prompts.
 * - If already granted, opens OS Settings so the user can review/manage access.
 * - If previously blocked (NEVER_ASK_AGAIN) or special Android setting, navigates
 *   directly to the appropriate OS Settings screen.
 */
async function requestPermission(
  id: PermissionId,
  options?: { openSettingsIfGranted?: boolean },
): Promise<PermissionStatus> {
  if (!IS_ANDROID) {
    return 'granted';
  }
  const existing = inFlightRequests.get(id);
  if (existing) {
    return existing;
  }

  const run = (async () => {
    state.busyKey = id;
    emit();

    try {
      // Always verify live OS status first so already-granted permissions never prompt
      const currentlyGranted = await checkNativePermissionRaw(id);
      if (currentlyGranted) {
        applyCheckedStatus(id, true);
        if (options?.openSettingsIfGranted) {
          await openSystemSettings(id);
        }
        return 'granted' as PermissionStatus;
      }

      if (
        id === 'fullScreenIntent' ||
        id === 'exactAlarms' ||
        id === 'batteryOptimization' ||
        id === 'overlay' ||
        id === 'accessibility' ||
        id === 'notificationAccess'
      ) {
        state.meta[id] = { ...state.meta[id], asked: true };
        persistMeta(state.meta);
        await openSystemSettings(id);
        if (id === 'accessibility' || id === 'notificationAccess') {
          const caps = await phoneControlBridge.getCapabilities();
          return id === 'accessibility'
            ? applyServiceStatus('accessibility', caps.accessibilityEnabled, caps.accessibilityConnected).status
            : applyServiceStatus(
                'notificationAccess',
                caps.notificationAccessEnabled,
                caps.notificationAccessConnected,
              ).status;
        }
        const rechecked = await checkNativePermissionRaw(id);
        return applyCheckedStatus(id, rechecked).status;
      }

      if (id === 'notifications' && ANDROID_API < 33) {
        await openSystemSettings('notifications');
        return applyCheckedStatus('notifications', true).status;
      }

      if (id === 'bluetoothConnect' && !SUPPORTS_BLUETOOTH_CONNECT_RUNTIME) {
        return applyCheckedStatus('bluetoothConnect', true).status;
      }

      // If OS permanently blocked runtime prompts, go straight to Settings
      if (state.meta[id].blocked) {
        await openSystemSettings(id);
        const rechecked = await checkNativePermissionRaw(id);
        return applyCheckedStatus(id, rechecked).status;
      }

      const androidPerm =
        id === 'microphone'
          ? PermissionsAndroid.PERMISSIONS.RECORD_AUDIO
          : id === 'notifications'
            ? PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS
            : id === 'bluetoothConnect'
              ? PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT
              : PermissionsAndroid.PERMISSIONS.CAMERA;

      const result = await PermissionsAndroid.request(androidPerm);
      const granted = result === PermissionsAndroid.RESULTS.GRANTED;
      const neverAskAgain = result === PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN;

      state.meta[id] = {
        asked: true,
        wasEverGranted: state.meta[id].wasEverGranted || granted,
        revoked: !granted && state.meta[id].wasEverGranted,
        blocked: neverAskAgain,
      };
      state.statuses[id] = granted ? 'granted' : neverAskAgain ? 'blocked' : 'denied';
      persistMeta(state.meta);

      if (neverAskAgain) {
        await openSystemSettings(id);
      }

      return state.statuses[id];
    } catch {
      const rechecked = await checkNativePermissionRaw(id);
      return applyCheckedStatus(id, rechecked).status;
    } finally {
      state.busyKey = null;
      emit();
    }
  })().finally(() => {
    inFlightRequests.delete(id);
  });

  inFlightRequests.set(id, run);
  return run;
}

async function openAppDetailsSettings(): Promise<void> {
  try {
    if (IS_ANDROID) {
      const opened = await phoneControlBridge.openAppDetailsSettings();
      if (opened) return;
    }
    await Linking.openSettings();
  } catch {
    // Safe fallback
  }
}

function getSnapshot(): PermissionSnapshot {
  return {
    hydrated: state.hydrated,
    statuses: { ...state.statuses },
    meta: cloneMetaRecord(state.meta),
    busyKey: state.busyKey,
    installSource: state.installSource ? { ...state.installSource } : null,
  };
}

function subscribe(listener: PermissionListener): () => void {
  ensureA11yStatusListener();
  listeners.add(listener);
  listener(getSnapshot());
  return () => {
    listeners.delete(listener);
  };
}

function isGranted(id: PermissionId): boolean {
  return state.statuses[id] === 'granted';
}

export const permissionManager = {
  getSnapshot,
  subscribe,
  refreshAll,
  checkPermission,
  requestPermission,
  openSystemSettings,
  openAppDetailsSettings,
  isGranted,
};
