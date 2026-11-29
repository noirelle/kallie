import { useEffect, useState } from 'react';
import { createStoreListeners } from '../../../lib/createStoreListeners';
import { phoneControlBridge } from '../../phoneControl/lib/nativeBridge';

let currentLevel = 0;
let notchAudioSyncEnabled = false;
let lastNotchPushMs = 0;
const storeListeners = createStoreListeners<[number]>();

export function setNotchAudioSyncActive(active: boolean): void {
  notchAudioSyncEnabled = active;
}

export function publishAudioLevel(level: number): void {
  const clamped = Number.isFinite(level) ? Math.max(0, Math.min(1, level)) : 0;
  currentLevel = clamped;

  if (notchAudioSyncEnabled) {
    const now = Date.now();
    if (now - lastNotchPushMs >= 75) {
      lastNotchPushMs = now;
      phoneControlBridge.setNotchAudioLevel(clamped);
    }
  }

  storeListeners.notify(clamped);
}

export function resetAudioLevel(): void {
  currentLevel = 0;
  storeListeners.notify(0);
}

export function useAudioLevel(enabled = true): number {
  const [level, setLevel] = useState(enabled ? currentLevel : 0);

  useEffect(() => {
    if (!enabled) {
      setLevel(0);
      return;
    }
    setLevel(currentLevel);
    return storeListeners.subscribe(setLevel);
  }, [enabled]);

  return enabled ? level : 0;
}
