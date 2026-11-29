import { useLocalSearchParams, useRouter } from 'expo-router';
import React, { useEffect } from 'react';
import { StyleSheet, View } from 'react-native';
import { useActiveCallActions } from '../../src/features/calling/context/ActiveCallContext';

/**
 * Deep-link passthrough that launches a local voice session on the unified Home Aura canvas.
 */
export default function ActiveCallScreen() {
  const { sessionId, scheduleId, title, aiPrompt } = useLocalSearchParams<{
    sessionId?: string;
    scheduleId?: string;
    title?: string;
    aiPrompt?: string;
  }>();
  const router = useRouter();
  const { startImmediateCall } = useActiveCallActions();

  useEffect(() => {
    void startImmediateCall({
      sessionId: typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : undefined,
      scheduleId: typeof scheduleId === 'string' && scheduleId.trim() ? scheduleId.trim() : null,
      title: typeof title === 'string' ? title : 'Kallie Reminder',
      aiPrompt: typeof aiPrompt === 'string' && aiPrompt.trim() ? aiPrompt.trim() : undefined,
      isScheduledCallback: true,
    });
    router.replace('/');
  }, [aiPrompt, router, scheduleId, sessionId, startImmediateCall, title]);

  return <View style={styles.blank} />;
}

const styles = StyleSheet.create({
  blank: {
    flex: 1,
    backgroundColor: '#000000',
  },
});
