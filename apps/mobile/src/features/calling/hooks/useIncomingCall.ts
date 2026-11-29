import { useCallback, useEffect, useRef, useState } from 'react';
import { Platform } from 'react-native';
import { DB_CONFIG } from '../../../lib/db';
import { CallDirection, CallSession } from '../../../types/database';
import {
  markMissedCallsSeen,
  reconcileNativeCallEvents,
  saveCallSession,
} from '../lib/historyRepo';
import {
  IncomingCallIntentEvent,
  nativeIncomingCall,
} from '../lib/nativeIncomingCall';

// Authoritative missed-call timeout runs natively at 35s; JS keeps a 37s defensive fallback
// that invokes the exact same atomic native CAS (zero duplicates).
const JS_MISSED_FALLBACK_MS = 37_000;

function createLocalReminderSession(payload: {
  sessionId: string;
  scheduleId?: string;
  title?: string;
  aiPrompt?: string;
}): CallSession {
  const now = new Date().toISOString();
  const customPrompt = payload.aiPrompt?.trim();
  return {
    id: payload.sessionId,
    scheduleId: payload.scheduleId || null,
    roomName: DB_CONFIG.defaultRoomName,
    title: payload.title || 'Kallie Reminder',
    aiPrompt:
      customPrompt ||
      (payload.title
        ? `Follow up warmly on their local scheduled reminder: "${payload.title}".`
        : 'Follow up warmly on their scheduled local reminder.'),
    status: 'ringing',
    direction: 'incoming',
    rangAt: now,
    startedAt: null,
    endedAt: null,
    transcript: [],
    summary: null,
    createdAt: now,
    updatedAt: now,
  };
}

export interface UseIncomingCallCallbacks {
  activeSessionId?: string | null;
  onStartScheduledCallback: (payload: {
    sessionId?: string;
    scheduleId?: string | null;
    title: string;
    aiPrompt: string;
    direction?: CallDirection;
    isMissedCallback?: boolean;
    isWakeWord?: boolean;
    wakePhrase?: string;
    forceShowOrb?: boolean;
    openUi: boolean;
  }) => Promise<boolean>;
  onOpenActiveCall: () => void;
  onOpenCallHistory?: () => void;
  onHangUpSession: (sessionId?: string) => void;
}

/**
 * Handles native Android AlarmManager incoming reminder intents locally with zero
 * Supabase Realtime or cloud push dependency.
 */
export function useIncomingCall(callbacks: UseIncomingCallCallbacks) {
  const initialPendingRef = useRef<IncomingCallIntentEvent | null>(null);
  const consumedSyncRef = useRef(false);

  const [incomingSession, setIncomingSession] = useState<CallSession | null>(() => {
    if (Platform.OS !== 'android' || consumedSyncRef.current) return null;
    consumedSyncRef.current = true;
    const initial = nativeIncomingCall.consumePendingCallIntentSync();
    initialPendingRef.current = initial;
    if (initial && initial.action === 'show' && initial.sessionId && !callbacks.activeSessionId) {
      return createLocalReminderSession({
        sessionId: initial.sessionId,
        scheduleId: initial.scheduleId,
        title: initial.title,
        aiPrompt: initial.aiPrompt,
      });
    }
    return null;
  });
  const [processing, setProcessing] = useState(false);

  const incomingSessionRef = useRef<CallSession | null>(incomingSession);
  incomingSessionRef.current = incomingSession;
  const handledSessionsRef = useRef<Set<string>>(new Set());
  const handledHangupsRef = useRef<Set<string>>(new Set());
  const processingRef = useRef(false);
  const callbacksRef = useRef(callbacks);
  callbacksRef.current = callbacks;

  const markHandled = useCallback((sessionId: string) => {
    handledSessionsRef.current.add(sessionId);
    if (handledSessionsRef.current.size > 50) {
      const first = handledSessionsRef.current.values().next().value;
      if (first) handledSessionsRef.current.delete(first);
    }
  }, []);

  const clearIncomingUi = useCallback(
    (sessionId: string) => {
      markHandled(sessionId);
      nativeIncomingCall.dismissIncomingCall(sessionId);
      setIncomingSession((current) =>
        current && current.id === sessionId ? null : current,
      );
      if (Platform.OS === 'android' && !callbacksRef.current.activeSessionId) {
        nativeIncomingCall.setCallLockScreenMode(false);
      }
    },
    [markHandled],
  );

  const handleNativeIntent = useCallback(
    async (event: IncomingCallIntentEvent) => {
      if (!event.action) return;
      const { action, sessionId, scheduleId, title, aiPrompt } = event;

      if (action === 'hangup') {
        const hangupKey = sessionId || '__active__';
        if (handledHangupsRef.current.has(hangupKey)) return;
        handledHangupsRef.current.add(hangupKey);
        setTimeout(() => handledHangupsRef.current.delete(hangupKey), 1500);
        if (sessionId) markHandled(sessionId);
        setIncomingSession(null);
        callbacksRef.current.onHangUpSession(sessionId || undefined);
        return;
      }

      if (action === 'open_active') {
        setIncomingSession(null);
        callbacksRef.current.onOpenActiveCall();
        return;
      }

      if (action === 'wake_word') {
        if (callbacksRef.current.activeSessionId) {
          if (aiPrompt === 'wake_locked') {
            callbacksRef.current.onOpenActiveCall();
          }
          return;
        }
        const phrase = title || 'Hello Kallie';
        const wasLocked = aiPrompt === 'wake_locked';
        await callbacksRef.current.onStartScheduledCallback({
          title: phrase,
          aiPrompt:
            'Hands-free wake word activation. Greet warmly like a loving partner and ask how you can help.',
          direction: 'outgoing',
          isWakeWord: true,
          wakePhrase: phrase,
          forceShowOrb: !wasLocked,
          openUi: wasLocked,
        });
        if (!wasLocked) {
          nativeIncomingCall.moveToBackground();
        }
        return;
      }

      if (action === 'open_call_history') {
        void reconcileNativeCallEvents().then(() => {
          if (sessionId) {
            markMissedCallsSeen(sessionId);
          }
        });
        callbacksRef.current.onOpenCallHistory?.();
        return;
      }

      if (action === 'callback_missed') {
        void reconcileNativeCallEvents().then(() => {
          if (sessionId) {
            markMissedCallsSeen(sessionId);
          }
        });
        if (callbacksRef.current.activeSessionId) {
          callbacksRef.current.onOpenActiveCall();
          return;
        }
        const placeholder = createLocalReminderSession({
          sessionId: sessionId || `cb_${Date.now()}`,
          scheduleId,
          title,
          aiPrompt,
        });
        // Omit sessionId so ActiveCallContext mints a fresh outgoing UUID and leaves the missed row untouched
        await callbacksRef.current.onStartScheduledCallback({
          scheduleId: placeholder.scheduleId,
          title: placeholder.title,
          aiPrompt: placeholder.aiPrompt,
          direction: 'outgoing',
          isMissedCallback: true,
          openUi: true,
        });
        return;
      }

      if (!sessionId) return;

      if (action === 'missed_timeout') {
        clearIncomingUi(sessionId);
        void reconcileNativeCallEvents();
        return;
      }

      if (action === 'decline') {
        clearIncomingUi(sessionId);
        void reconcileNativeCallEvents();
        return;
      }

      if (action === 'answer' || action === 'answer_background') {
        if (handledSessionsRef.current.has(sessionId) || processingRef.current) {
          if (action === 'answer') callbacksRef.current.onOpenActiveCall();
          return;
        }
        if (callbacksRef.current.activeSessionId) {
          nativeIncomingCall.dismissIncomingCall(sessionId);
          setIncomingSession(null);
          if (action === 'answer') callbacksRef.current.onOpenActiveCall();
          return;
        }

        markHandled(sessionId);
        nativeIncomingCall.dismissIncomingCall(sessionId);
        setIncomingSession(null);

        processingRef.current = true;
        setProcessing(true);
        try {
          const placeholder = createLocalReminderSession({
            sessionId,
            scheduleId,
            title,
            aiPrompt,
          });
          const started = await callbacksRef.current.onStartScheduledCallback({
            sessionId: placeholder.id,
            scheduleId: placeholder.scheduleId,
            title: placeholder.title,
            aiPrompt: placeholder.aiPrompt,
            direction: 'incoming',
            openUi: action === 'answer',
          });
          if (!started) {
            handledSessionsRef.current.delete(sessionId);
            if (Platform.OS === 'android') {
              nativeIncomingCall.setCallLockScreenMode(false);
            }
          }
        } finally {
          processingRef.current = false;
          setProcessing(false);
        }
        return;
      }

      // action === 'show'
      if (handledSessionsRef.current.has(sessionId)) {
        nativeIncomingCall.dismissIncomingCall(sessionId);
        return;
      }
      if (callbacksRef.current.activeSessionId) {
        nativeIncomingCall.dismissIncomingCall(sessionId);
        return;
      }
      if (incomingSessionRef.current?.id === sessionId) {
        return;
      }

      setIncomingSession(
        createLocalReminderSession({ sessionId, scheduleId, title, aiPrompt }),
      );
    },
    [clearIncomingUi, markHandled],
  );

  useEffect(() => {
    if (!incomingSession) {
      if (Platform.OS === 'android' && !callbacksRef.current.activeSessionId) {
        nativeIncomingCall.setCallLockScreenMode(false);
      }
      return;
    }
    if (Platform.OS === 'android') {
      nativeIncomingCall.setCallLockScreenMode(true);
    }
    const id = incomingSession.id;
    const timer = setTimeout(() => {
      // Defensive fallback past native 35s timeout: delegates to atomic native CAS (zero duplicates)
      nativeIncomingCall.triggerMissedCallTimeoutIfRinging(id);
      clearIncomingUi(id);
      void reconcileNativeCallEvents();
    }, JS_MISSED_FALLBACK_MS);
    return () => {
      clearTimeout(timer);
      if (Platform.OS === 'android' && !callbacksRef.current.activeSessionId) {
        nativeIncomingCall.setCallLockScreenMode(false);
      }
    };
  }, [clearIncomingUi, incomingSession]);

  useEffect(() => {
    if (Platform.OS !== 'android') return;
    let mounted = true;
    nativeIncomingCall.setIntentListenerReady(true);

    const initial = initialPendingRef.current;
    initialPendingRef.current = null;
    if (initial && initial.action !== 'show') {
      void handleNativeIntent(initial);
    }

    void nativeIncomingCall.consumePendingCallIntent().then((pending) => {
      if (mounted && pending) {
        void handleNativeIntent(pending);
      }
    });
    const unsubscribe = nativeIncomingCall.subscribeToIntents((event) => {
      void handleNativeIntent(event);
    });
    return () => {
      mounted = false;
      nativeIncomingCall.setIntentListenerReady(false);
      unsubscribe();
    };
  }, [handleNativeIntent]);

  const acceptIncomingCall = useCallback(async (): Promise<boolean> => {
    if (!incomingSession || processingRef.current) return false;
    const session = incomingSession;
    markHandled(session.id);
    void nativeIncomingCall.transitionCallState(
      session.id,
      'connecting',
      null,
      'js_modal',
      false,
    );
    nativeIncomingCall.dismissIncomingCall(session.id);
    setIncomingSession(null);

    processingRef.current = true;
    setProcessing(true);
    try {
      const started = await callbacksRef.current.onStartScheduledCallback({
        sessionId: session.id,
        scheduleId: session.scheduleId,
        title: session.title,
        aiPrompt: session.aiPrompt,
        direction: 'incoming',
        openUi: true,
      });
      if (!started) {
        handledSessionsRef.current.delete(session.id);
        if (Platform.OS === 'android') {
          nativeIncomingCall.setCallLockScreenMode(false);
        }
      }
      return started;
    } catch {
      handledSessionsRef.current.delete(session.id);
      if (Platform.OS === 'android') {
        nativeIncomingCall.setCallLockScreenMode(false);
      }
      return false;
    } finally {
      processingRef.current = false;
      setProcessing(false);
    }
  }, [incomingSession, markHandled]);

  const declineIncomingCall = useCallback(async () => {
    if (!incomingSession || processingRef.current) return;
    const session = incomingSession;
    const nowIso = new Date().toISOString();
    void nativeIncomingCall.transitionCallState(
      session.id,
      'declined',
      null,
      'js_modal',
      false,
    );
    saveCallSession({
      ...session,
      status: 'declined',
      direction: 'incoming',
      endedAt: nowIso,
      outcomeSource: 'js_modal',
      updatedAt: nowIso,
    });
    clearIncomingUi(session.id);
  }, [clearIncomingUi, incomingSession]);

  return {
    incomingSession,
    processing,
    dismissSession: clearIncomingUi,
    acceptIncomingCall,
    declineIncomingCall,
  };
}
