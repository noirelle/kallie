import AsyncStorage from '@react-native-async-storage/async-storage';
import { useCallback, useEffect, useState } from 'react';
import { createStoreListeners } from '../../../lib/createStoreListeners';
import { getPreference, PREFERENCE_KEYS, setPreference } from '../../../lib/db';

const ONBOARDING_DONE_KEY = PREFERENCE_KEYS.onboardingCompleted;
const completionListeners = createStoreListeners();

export async function markLocalOnboardingComplete(): Promise<void> {
  setPreference(ONBOARDING_DONE_KEY, true);
  completionListeners.notify();
  await AsyncStorage.setItem(ONBOARDING_DONE_KEY, 'true').catch(() => {});
}

export function useOnboardingPermissions() {
  const initialDone = getPreference<boolean>(ONBOARDING_DONE_KEY);
  const [hydrated, setHydrated] = useState(initialDone !== null);
  const [completed, setCompleted] = useState(Boolean(initialDone));

  useEffect(() => {
    return completionListeners.subscribe(() => {
      setCompleted(true);
      setHydrated(true);
    });
  }, []);

  useEffect(() => {
    if (initialDone !== null) return;
    let mounted = true;
    void AsyncStorage.getItem(ONBOARDING_DONE_KEY)
      .then((raw) => {
        if (!mounted) return;
        const done = raw === 'true';
        setCompleted(done);
        setPreference(ONBOARDING_DONE_KEY, done);
        setHydrated(true);
      })
      .catch(() => {
        if (mounted) setHydrated(true);
      });
    return () => {
      mounted = false;
    };
  }, [initialDone]);

  const completeOnboarding = useCallback(async () => {
    setCompleted(true);
    await markLocalOnboardingComplete();
  }, []);

  return {
    hydrated,
    completed,
    completeOnboarding,
  };
}
