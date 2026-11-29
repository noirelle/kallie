import { DeviceEventEmitter, NativeModules, Platform } from 'react-native';
import {
  CallOutcomeSource,
  CallSessionStatus,
  RecurrenceType,
} from '../../../types/database';

export interface IncomingCallIntentEvent {
  action:
    | 'show'
    | 'answer'
    | 'answer_background'
    | 'decline'
    | 'hangup'
    | 'open_active'
    | 'missed_timeout'
    | 'open_call_history'
    | 'callback_missed'
    | 'wake_word';
  sessionId: string;
  scheduleId?: string;
  title: string;
  aiPrompt?: string;
}

export interface LocalReminderAlarmItem {
  scheduleId: string;
  dedupeKey: string;
  title: string;
  aiPrompt?: string;
  scheduledAtIso: string;
  timezone: string;
  recurrence?: RecurrenceType;
  minutesBefore: number;
  triggerAtMs: number;
}

export interface NativeActiveScheduleItem {
  id: string;
  title: string;
  aiPrompt?: string;
  recurrence: RecurrenceType;
  timezone: string;
  reminderOffsetMinutes: number;
  nextRunAtMs: number;
  nextRunAtIso: string;
}

export interface NativeCallEventRecord {
  sessionId: string;
  scheduleId?: string;
  dedupeKey?: string;
  title: string;
  aiPrompt?: string;
  state: CallSessionStatus;
  status: CallSessionStatus;
  rangAtMs: number;
  timeoutAtMs: number;
  endedAtMs: number;
  updatedAtMs: number;
  failureReason?: string;
  outcomeSource?: CallOutcomeSource;
}

interface NativeKallieIncomingCall {
  ensureChannels: () => void;
  showIncomingCall: (
    sessionId: string,
    title: string,
    declineUrl?: string | null,
    declineToken?: string | null,
  ) => void;
  scheduleTestCall?: (delaySeconds: number, title: string, aiPrompt?: string | null) => void;
  moveToBackground?: () => void;
  setKeepScreenOn?: (enabled: boolean) => void;
  setCallLockScreenMode?: (enabled: boolean) => void;
  setIntentListenerReady?: (ready: boolean) => void;
  dismissIncomingCall: (sessionId: string) => void;
  startCallForegroundService: (sessionId: string, title: string) => Promise<boolean>;
  stopCallForegroundService: () => void;
  getActiveCallSessionId: () => Promise<string | null>;
  showReminderNotification: (scheduleId: string, title: string, body: string) => void;
  syncLocalReminderAlarms?: (alarmsJson: string) => void;
  syncAllActiveSchedules?: (schedulesJson: string) => void;
  consumePendingCallIntentSync?: () => IncomingCallIntentEvent | null;
  consumePendingCallIntent: () => Promise<IncomingCallIntentEvent | null>;
  peekPendingCallEvents?: () => Promise<string>;
  ackPendingCallEvents?: (sessionIdsJson: string) => Promise<boolean>;
  transitionCallState?: (
    sessionId: string,
    nextState: string,
    reason: string | null,
    outcomeSource: string | null,
    writeJournal: boolean,
  ) => Promise<boolean>;
  cancelRingingCallForSchedule?: (scheduleId: string, reason: string | null) => void;
  triggerMissedCallTimeoutIfRinging?: (sessionId: string) => void;
  clearMissedCallNotifications?: () => void;
  clearAllCallStateAndJournal?: () => void;
  canUseFullScreenIntent: () => Promise<boolean>;
  openFullScreenIntentSettings: () => Promise<boolean>;
  openNotificationSettings?: () => Promise<boolean>;
  canScheduleExactAlarms?: () => Promise<boolean>;
  openExactAlarmSettings?: () => Promise<boolean>;
  isIgnoringBatteryOptimizations?: () => Promise<boolean>;
  openBatteryOptimizationSettings?: () => Promise<boolean>;
  canDrawOverlays?: () => Promise<boolean>;
  openOverlaySettings?: () => Promise<boolean>;
}

const nativeMod: NativeKallieIncomingCall | null =
  Platform.OS === 'android'
    ? (NativeModules.KallieIncomingCall as NativeKallieIncomingCall | undefined) ?? null
    : null;

export const nativeIncomingCall = {
  isAvailable: Boolean(nativeMod),

  ensureChannels(): void {
    try {
      nativeMod?.ensureChannels();
    } catch {
      // Safe no-op on non-Android or older dev builds
    }
  },

  showIncomingCall(
    sessionId: string,
    title: string,
    declineUrl?: string | null,
    declineToken?: string | null,
  ): void {
    try {
      nativeMod?.showIncomingCall(
        sessionId,
        title,
        declineUrl ?? null,
        declineToken ?? null,
      );
    } catch {
      // Safe no-op
    }
  },

  dismissIncomingCall(sessionId: string): void {
    try {
      nativeMod?.dismissIncomingCall(sessionId);
    } catch {
      // Safe no-op
    }
  },

  scheduleTestCall(delaySeconds: number, title: string, aiPrompt?: string | null): void {
    try {
      nativeMod?.scheduleTestCall?.(delaySeconds, title, aiPrompt ?? null);
    } catch {
      // Safe no-op
    }
  },

  moveToBackground(): void {
    try {
      nativeMod?.moveToBackground?.();
    } catch {
      // Safe no-op
    }
  },

  setKeepScreenOn(enabled: boolean): void {
    try {
      nativeMod?.setKeepScreenOn?.(enabled);
    } catch {
      // Safe no-op
    }
  },

  setCallLockScreenMode(enabled: boolean): void {
    try {
      if (nativeMod?.setCallLockScreenMode) {
        nativeMod.setCallLockScreenMode(enabled);
      } else {
        nativeMod?.setKeepScreenOn?.(enabled);
      }
    } catch {
      // Safe no-op
    }
  },

  setIntentListenerReady(ready: boolean): void {
    try {
      nativeMod?.setIntentListenerReady?.(ready);
    } catch {
      // Safe no-op
    }
  },

  consumePendingCallIntentSync(): IncomingCallIntentEvent | null {
    if (Platform.OS !== 'android' || !nativeMod?.consumePendingCallIntentSync) return null;
    try {
      return nativeMod.consumePendingCallIntentSync();
    } catch {
      return null;
    }
  },

  async startCallForegroundService(sessionId: string, title: string): Promise<boolean> {
    if (!nativeMod) return true;
    try {
      const res = await nativeMod.startCallForegroundService(sessionId, title);
      return Boolean(res);
    } catch {
      return false;
    }
  },

  stopCallForegroundService(): void {
    try {
      nativeMod?.stopCallForegroundService();
    } catch {
      // Safe no-op
    }
  },

  async getActiveCallSessionId(): Promise<string | null> {
    if (!nativeMod) return null;
    try {
      return await nativeMod.getActiveCallSessionId();
    } catch {
      return null;
    }
  },

  showReminderNotification(scheduleId: string, title: string, body: string): void {
    try {
      nativeMod?.showReminderNotification(scheduleId, title, body);
    } catch {
      // Safe no-op
    }
  },

  syncLocalReminderAlarms(alarms: LocalReminderAlarmItem[]): void {
    if (Platform.OS !== 'android') return;
    try {
      nativeMod?.syncLocalReminderAlarms?.(JSON.stringify(alarms));
    } catch {
      // Safe no-op on older dev builds without alarm receiver
    }
  },

  syncAllActiveSchedules(schedules: NativeActiveScheduleItem[]): void {
    if (Platform.OS !== 'android') return;
    try {
      nativeMod?.syncAllActiveSchedules?.(JSON.stringify(schedules));
    } catch {
      // Safe no-op on older APK builds
    }
  },

  async consumePendingCallIntent(): Promise<IncomingCallIntentEvent | null> {
    if (!nativeMod) return null;
    try {
      return await nativeMod.consumePendingCallIntent();
    } catch {
      return null;
    }
  },

  async peekPendingCallEvents(): Promise<NativeCallEventRecord[]> {
    if (Platform.OS !== 'android' || !nativeMod?.peekPendingCallEvents) return [];
    try {
      const raw = await nativeMod.peekPendingCallEvents();
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as NativeCallEventRecord[]) : [];
    } catch {
      return [];
    }
  },

  async ackPendingCallEvents(sessionIds: string[]): Promise<boolean> {
    if (Platform.OS !== 'android' || !nativeMod?.ackPendingCallEvents || !sessionIds.length) {
      return false;
    }
    try {
      return Boolean(await nativeMod.ackPendingCallEvents(JSON.stringify(sessionIds)));
    } catch {
      return false;
    }
  },

  async transitionCallState(
    sessionId: string,
    nextState: CallSessionStatus,
    reason?: string | null,
    outcomeSource?: CallOutcomeSource | null,
    writeJournal = false,
  ): Promise<boolean> {
    if (Platform.OS !== 'android' || !nativeMod?.transitionCallState || !sessionId) {
      return false;
    }
    try {
      return Boolean(
        await nativeMod.transitionCallState(
          sessionId,
          nextState,
          reason ?? null,
          outcomeSource ?? null,
          writeJournal,
        ),
      );
    } catch {
      return false;
    }
  },

  cancelRingingCallForSchedule(scheduleId: string, reason = 'schedule_cancelled'): void {
    if (Platform.OS !== 'android' || !scheduleId) return;
    try {
      nativeMod?.cancelRingingCallForSchedule?.(scheduleId, reason);
    } catch {
      // Safe no-op
    }
  },

  triggerMissedCallTimeoutIfRinging(sessionId: string): void {
    if (Platform.OS !== 'android' || !sessionId) return;
    try {
      nativeMod?.triggerMissedCallTimeoutIfRinging?.(sessionId);
    } catch {
      // Safe no-op
    }
  },

  clearMissedCallNotifications(): void {
    if (Platform.OS !== 'android') return;
    try {
      nativeMod?.clearMissedCallNotifications?.();
    } catch {
      // Safe no-op
    }
  },

  clearAllCallStateAndJournal(): void {
    if (Platform.OS !== 'android') return;
    try {
      nativeMod?.clearAllCallStateAndJournal?.();
    } catch {
      // Safe no-op
    }
  },

  async canUseFullScreenIntent(): Promise<boolean> {
    if (Platform.OS !== 'android' || !nativeMod) return true;
    try {
      return await nativeMod.canUseFullScreenIntent();
    } catch {
      return true;
    }
  },

  async openFullScreenIntentSettings(): Promise<boolean> {
    if (!nativeMod) return false;
    try {
      return await nativeMod.openFullScreenIntentSettings();
    } catch {
      return false;
    }
  },

  async openNotificationSettings(): Promise<boolean> {
    if (!nativeMod?.openNotificationSettings) return false;
    try {
      return await nativeMod.openNotificationSettings();
    } catch {
      return false;
    }
  },

  async canScheduleExactAlarms(): Promise<boolean> {
    if (Platform.OS !== 'android' || !nativeMod?.canScheduleExactAlarms) return true;
    try {
      return Boolean(await nativeMod.canScheduleExactAlarms());
    } catch {
      return true;
    }
  },

  async openExactAlarmSettings(): Promise<boolean> {
    if (!nativeMod?.openExactAlarmSettings) return false;
    try {
      return Boolean(await nativeMod.openExactAlarmSettings());
    } catch {
      return false;
    }
  },

  async isIgnoringBatteryOptimizations(): Promise<boolean> {
    if (Platform.OS !== 'android' || !nativeMod?.isIgnoringBatteryOptimizations) return true;
    try {
      return Boolean(await nativeMod.isIgnoringBatteryOptimizations());
    } catch {
      return true;
    }
  },

  async openBatteryOptimizationSettings(): Promise<boolean> {
    if (!nativeMod?.openBatteryOptimizationSettings) return false;
    try {
      return Boolean(await nativeMod.openBatteryOptimizationSettings());
    } catch {
      return false;
    }
  },

  async canDrawOverlays(): Promise<boolean> {
    if (Platform.OS !== 'android' || !nativeMod?.canDrawOverlays) return true;
    try {
      return Boolean(await nativeMod.canDrawOverlays());
    } catch {
      return true;
    }
  },

  async openOverlaySettings(): Promise<boolean> {
    if (!nativeMod?.openOverlaySettings) return false;
    try {
      return Boolean(await nativeMod.openOverlaySettings());
    } catch {
      return false;
    }
  },

  subscribeToIntents(
    listener: (event: IncomingCallIntentEvent) => void,
  ): () => void {
    if (Platform.OS !== 'android') {
      return () => {};
    }
    const sub = DeviceEventEmitter.addListener('kallieIncomingCallIntent', listener);
    return () => sub.remove();
  },
};
