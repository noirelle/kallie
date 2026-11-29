import { NativeEventEmitter, NativeModules, Platform } from 'react-native';

export interface WakeWordDetectedEvent {
  phrase: string;
  timestampMs: number;
  wasScreenOff: boolean;
  wasLocked: boolean;
}

export interface WakeWordStateEvent {
  running: boolean;
  pausedForCall: boolean;
  reason?: string;
}

export interface WakeWordStatus {
  available: boolean;
  modelReady: boolean;
  running: boolean;
  enabled: boolean;
  screenOffEnabled: boolean;
  pausedForCall: boolean;
}

interface NativeKallieWakeWordModule {
  addListener?: (eventName: string) => void;
  removeListeners?: (count: number) => void;
  setListenerReady?: (ready: boolean) => void;
  startListening: (
    screenOffEnabled: boolean,
  ) => Promise<{ ok: boolean; running: boolean; error?: string }>;
  stopListening: () => Promise<boolean>;
  setScreenOffEnabled: (enabled: boolean) => void;
  pauseForCall: () => void;
  resumeAfterCall: () => void;
  consumePendingWake: () => Promise<WakeWordDetectedEvent | null>;
  getStatus: () => Promise<WakeWordStatus>;
}

const nativeMod: NativeKallieWakeWordModule | null =
  Platform.OS === 'android'
    ? ((NativeModules.KallieWakeWord as NativeKallieWakeWordModule | undefined) ?? null)
    : null;

const emitter = nativeMod ? new NativeEventEmitter(nativeMod as never) : null;

const UNAVAILABLE_STATUS: WakeWordStatus = {
  available: false,
  modelReady: false,
  running: false,
  enabled: false,
  screenOffEnabled: true,
  pausedForCall: false,
};

export const wakeWordBridge = {
  isAvailable(): boolean {
    return Boolean(nativeMod);
  },

  setListenerReady(ready: boolean): void {
    try {
      nativeMod?.setListenerReady?.(ready);
    } catch {
      // Safe no-op
    }
  },

  async startListening(
    screenOffEnabled = true,
  ): Promise<{ ok: boolean; running: boolean; error?: string }> {
    if (!nativeMod) {
      return { ok: false, running: false, error: 'unavailable' };
    }
    try {
      return await nativeMod.startListening(screenOffEnabled);
    } catch {
      return { ok: false, running: false, error: 'native_error' };
    }
  },

  async stopListening(): Promise<boolean> {
    if (!nativeMod) return false;
    try {
      return Boolean(await nativeMod.stopListening());
    } catch {
      return false;
    }
  },

  setScreenOffEnabled(enabled: boolean): void {
    try {
      nativeMod?.setScreenOffEnabled(enabled);
    } catch {
      // Safe no-op
    }
  },

  pauseForCall(): void {
    try {
      nativeMod?.pauseForCall();
    } catch {
      // Safe no-op
    }
  },

  resumeAfterCall(): void {
    try {
      nativeMod?.resumeAfterCall();
    } catch {
      // Safe no-op
    }
  },

  async consumePendingWake(): Promise<WakeWordDetectedEvent | null> {
    if (!nativeMod) return null;
    try {
      return await nativeMod.consumePendingWake();
    } catch {
      return null;
    }
  },

  async getStatus(): Promise<WakeWordStatus> {
    if (!nativeMod) return UNAVAILABLE_STATUS;
    try {
      return await nativeMod.getStatus();
    } catch {
      return UNAVAILABLE_STATUS;
    }
  },

  onWakeDetected(listener: (event: WakeWordDetectedEvent) => void): () => void {
    if (!emitter) return () => {};
    const sub = emitter.addListener('KallieWakeWordDetected', (raw) => {
      const evt = raw as Partial<WakeWordDetectedEvent> | null;
      if (!evt) return;
      listener({
        phrase: evt.phrase || 'Hello Kallie',
        timestampMs: typeof evt.timestampMs === 'number' ? evt.timestampMs : Date.now(),
        wasScreenOff: Boolean(evt.wasScreenOff),
        wasLocked: Boolean(evt.wasLocked),
      });
    });
    return () => sub.remove();
  },

  onWakeState(listener: (event: WakeWordStateEvent) => void): () => void {
    if (!emitter) return () => {};
    const sub = emitter.addListener('KallieWakeWordState', (raw) => {
      const evt = raw as Partial<WakeWordStateEvent> | null;
      if (!evt) return;
      listener({
        running: Boolean(evt.running),
        pausedForCall: Boolean(evt.pausedForCall),
        reason: evt.reason,
      });
    });
    return () => sub.remove();
  },
};
