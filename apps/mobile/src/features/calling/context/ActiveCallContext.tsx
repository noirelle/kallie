import { useRouter } from 'expo-router';
import React, {
  createContext,
  ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { AppState } from 'react-native';
import { AuraConnectionStatus } from '../../../theme/aura';
import { generateUuidV4 } from '../../../lib/id';
import {
  getActiveProvider,
  loadProviderApiKey,
} from '../../ai/lib/providerRepo';
import { isPhoneToolRunning } from '../../ai/lib/toolRegistry';
import {
  NetworkQuality,
  useNetworkQuality,
} from '../../network/hooks/useNetworkQuality';
import { permissionManager } from '../../permissions/lib/permissionManager';
import {
  getPhoneControlSettings,
  isConfirmationPending,
  subscribeNotchStopRequest,
  subscribePhoneControlSettings,
} from '../../phoneControl/lib/safetyStore';
import {
  NotchVisualState,
  phoneControlBridge,
} from '../../phoneControl/lib/nativeBridge';
import { DB_CONFIG } from '../../../lib/db';
import { syncAlarms } from '../../schedules/lib/reminderRepo';
import { saveCallSession } from '../lib/historyRepo';
import { CallDirection } from '../../../types/database';
import {
  AgentVisualizerState,
  CallChatMessage,
  CallConnectionState,
  useDirectVoiceSession,
} from '../hooks/useDirectVoiceSession';
import { setNotchAudioSyncActive } from '../lib/audioLevelStore';
import { directAudioBridge } from '../lib/directAudioBridge';
import { nativeIncomingCall } from '../lib/nativeIncomingCall';
import {
  getVoiceSettings,
  subscribeVoiceSettings,
} from '../lib/voiceSettingsStore';
import { wakeWordBridge } from '../lib/wakeWordBridge';

interface ActiveVoiceSessionMeta {
  id: string;
  scheduleId?: string | null;
  title: string;
  aiPrompt?: string;
  direction?: CallDirection;
  isScheduledCallback?: boolean;
  isMissedCallback?: boolean;
  isWakeWord?: boolean;
  wakePhrase?: string;
  forceShowOrb?: boolean;
}

interface ActiveCallActionsValue {
  sessionActive: boolean;
  activeSessionId: string | null;
  startImmediateCall: (options?: {
    sessionId?: string;
    scheduleId?: string | null;
    title?: string;
    aiPrompt?: string;
    direction?: CallDirection;
    isScheduledCallback?: boolean;
    isMissedCallback?: boolean;
    isWakeWord?: boolean;
    wakePhrase?: string;
    forceShowOrb?: boolean;
  }) => Promise<boolean>;
  prewarmCallIntent: () => void;
  endActiveCall: (expectedSessionId?: string) => void;
}

interface ActiveCallContextValue extends ActiveCallActionsValue {
  status: CallConnectionState;
  agentState: AgentVisualizerState;
  agentReady: boolean;
  connectionStatus: AuraConnectionStatus;
  networkQuality: NetworkQuality;
  error: string | null;
  isMuted: boolean;
  toggleMute: () => Promise<void>;
  sendMessage: (text: string) => Promise<void>;
}

const ActiveCallActionsContext = createContext<ActiveCallActionsValue | null>(null);
const ActiveCallContext = createContext<ActiveCallContextValue | null>(null);
const ActiveCallTranscriptContext = createContext<CallChatMessage[]>([]);

function isLocalLanBaseUrl(baseUrl?: string | null): boolean {
  if (!baseUrl) return false;
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host.endsWith('.local') ||
      /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
      /^192\.168\.\d{1,3}\.\d{1,3}$/.test(host) ||
      /^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(host) ||
      /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/.test(host)
    );
  } catch {
    return false;
  }
}

export function ActiveCallProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const network = useNetworkQuality();
  const [activeSession, setActiveSession] = useState<ActiveVoiceSessionMeta | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const [isAppBackgrounded, setIsAppBackgrounded] = useState(
    () => AppState.currentState !== 'active',
  );
  const [dynamicNotchEnabled, setDynamicNotchEnabled] = useState(
    () => getPhoneControlSettings().dynamicNotchEnabled,
  );

  const sessionActive = Boolean(activeSession);
  const activeSessionIdRef = useRef<string | null>(null);
  activeSessionIdRef.current = activeSession?.id ?? null;
  const isAppBackgroundedRef = useRef(isAppBackgrounded);
  isAppBackgroundedRef.current = isAppBackgrounded;
  const startingCallRef = useRef(false);
  const hadActiveSessionRef = useRef(false);
  const callStartNonceRef = useRef(0);
  const notchVisibleRef = useRef(false);
  const lastWakeTriggerMsRef = useRef(0);
  const networkRef = useRef(network);
  networkRef.current = network;

  const redirectToPermissions = useCallback(
    (reason: 'call_microphone' | 'incoming_call') => {
      try {
        router.push({ pathname: '/permissions', params: { reason } });
      } catch {
        // Safe no-op if navigator not mounted
      }
    },
    [router],
  );

  const handleRemoteEnded = useCallback(() => {
    callStartNonceRef.current += 1;
    startingCallRef.current = false;
    nativeIncomingCall.stopCallForegroundService();
    nativeIncomingCall.setCallLockScreenMode(false);
    wakeWordBridge.resumeAfterCall();
    setActiveSession(null);
    syncAlarms();
  }, []);

  const handleMissingProviderKey = useCallback(() => {
    callStartNonceRef.current += 1;
    startingCallRef.current = false;
    nativeIncomingCall.stopCallForegroundService();
    nativeIncomingCall.setCallLockScreenMode(false);
    wakeWordBridge.resumeAfterCall();
    setActiveSession(null);
    try {
      router.push('/settings');
    } catch {
      // Safe no-op
    }
  }, [router]);

  const voice = useDirectVoiceSession({
    sessionId: activeSession?.id ?? '',
    scheduleId: activeSession?.scheduleId ?? null,
    title: activeSession?.title,
    aiPrompt: activeSession?.aiPrompt,
    direction: activeSession?.direction ?? 'outgoing',
    isScheduledCallback: activeSession?.isScheduledCallback,
    isMissedCallback: activeSession?.isMissedCallback,
    isWakeWord: activeSession?.isWakeWord,
    wakePhrase: activeSession?.wakePhrase,
    enabled: sessionActive,
    onRemoteEnded: handleRemoteEnded,
    onMissingProviderKey: handleMissingProviderKey,
  });

  useEffect(() => {
    const appSub = AppState.addEventListener('change', (nextState) => {
      setIsAppBackgrounded(nextState !== 'active');
    });
    const settingsSub = subscribePhoneControlSettings((settings) => {
      setDynamicNotchEnabled(settings.dynamicNotchEnabled);
    });
    return () => {
      appSub.remove();
      settingsSub();
    };
  }, []);

  // Only tear down FGS & lock-screen flags on a true -> false active-call transition
  // (never on initial provider mount, which could race a cold-start foreground service).
  useEffect(() => {
    if (sessionActive) {
      hadActiveSessionRef.current = true;
      wakeWordBridge.pauseForCall();
      return;
    }
    if (hadActiveSessionRef.current) {
      hadActiveSessionRef.current = false;
      nativeIncomingCall.stopCallForegroundService();
      nativeIncomingCall.setCallLockScreenMode(false);
      wakeWordBridge.resumeAfterCall();
    }
  }, [sessionActive]);

  // Show/hide Floating Orb strictly on visibility/state transitions — zero audioLevel/transcript re-renders!
  useEffect(() => {
    const shouldShow =
      sessionActive &&
      dynamicNotchEnabled &&
      (isAppBackgrounded || Boolean(activeSession?.forceShowOrb));
    setNotchAudioSyncActive(shouldShow);

    if (!shouldShow) {
      if (notchVisibleRef.current) {
        // Keep active Confirm Card alive if the user returned to foreground while confirming
        if (sessionActive && isConfirmationPending()) {
          return;
        }
        notchVisibleRef.current = false;
        phoneControlBridge.hideNotch();
      }
      return;
    }

    const notchState: NotchVisualState = voice.isMuted
      ? 'muted'
      : voice.agentState === 'connecting'
        ? 'connecting'
        : voice.agentState === 'speaking'
          ? 'speaking'
          : voice.agentState === 'thinking'
            ? 'thinking'
            : 'listening';

    const statusLabel = voice.isMuted
      ? 'Muted'
      : voice.agentState === 'connecting'
        ? 'Waking…'
        : voice.agentState === 'speaking'
          ? 'Kallie'
          : voice.agentState === 'thinking'
            ? 'Thinking…'
            : 'Listening';

    notchVisibleRef.current = true;
    phoneControlBridge.showNotch(notchState, statusLabel, 0.14);
  }, [
    activeSession?.forceShowOrb,
    dynamicNotchEnabled,
    isAppBackgrounded,
    sessionActive,
    voice.agentState,
    voice.isMuted,
  ]);

  // Surface Android background mic silencing / AudioFocus loss on the Floating Orb
  useEffect(() => {
    if (!sessionActive || !isAppBackgrounded || !dynamicNotchEnabled) return;
    return directAudioBridge.onAudioState(({ state }) => {
      if (state === 'mic_silenced' || state === 'focus_lost') {
        phoneControlBridge.updateNotch('muted', 'Mic paused', 0.05);
      } else if (state === 'mic_active' || state === 'focus_gained' || state === 'mic_recovered') {
        phoneControlBridge.updateNotch('listening', 'Listening', 0.14);
      }
    });
  }, [dynamicNotchEnabled, isAppBackgrounded, sessionActive]);

  const startImmediateCall = useCallback(
    async (options?: {
      sessionId?: string;
      scheduleId?: string | null;
      title?: string;
      aiPrompt?: string;
      direction?: CallDirection;
      isScheduledCallback?: boolean;
      isMissedCallback?: boolean;
      isWakeWord?: boolean;
      wakePhrase?: string;
      forceShowOrb?: boolean;
    }): Promise<boolean> => {
      if (activeSessionIdRef.current || startingCallRef.current) return false;
      startingCallRef.current = true;
      wakeWordBridge.pauseForCall();
      const myNonce = ++callStartNonceRef.current;
      const incomingId = options?.sessionId?.trim() || null;
      const sessionTitle = options?.title || 'Voice with Kallie';
      const direction: CallDirection =
        options?.direction ?? (incomingId ? 'incoming' : 'outgoing');

      const recordPreflightFailure = (reason: string) => {
        if (!incomingId) return;
        const nowIso = new Date().toISOString();
        void nativeIncomingCall.transitionCallState(
          incomingId,
          'failed',
          reason,
          'voice_session',
          false,
        );
        saveCallSession({
          id: incomingId,
          scheduleId: options?.scheduleId ?? null,
          roomName: DB_CONFIG.defaultRoomName,
          title: sessionTitle,
          aiPrompt: options?.aiPrompt || '',
          status: 'failed',
          direction,
          failureReason: reason,
          outcomeSource: 'voice_session',
          startedAt: null,
          endedAt: nowIso,
          transcript: [],
          summary: null,
          createdAt: nowIso,
          updatedAt: nowIso,
        });
      };

      let started = false;
      try {
        const settings = getVoiceSettings();
        if (!settings.liveVoiceEnabled) {
          recordPreflightFailure('live_voice_disabled');
          router.push('/settings');
          return false;
        }

        // Fast-path cached mic permission (background refresh); native FGS enforces hard OS check
        const micAlreadyGranted = permissionManager.isGranted('microphone');
        if (micAlreadyGranted) {
          void permissionManager.checkPermission('microphone');
        } else {
          const micStatus = await permissionManager.checkPermission('microphone');
          if (callStartNonceRef.current !== myNonce) return false;
          if (micStatus !== 'granted') {
            recordPreflightFailure('microphone_denied');
            setStartError(null);
            redirectToPermissions('call_microphone');
            return false;
          }
        }

        const activeProvider = getActiveProvider();
        const usesLocalLanEndpoint = isLocalLanBaseUrl(activeProvider?.baseUrl);

        if (!usesLocalLanEndpoint && networkRef.current.quality === 'disconnected') {
          const fresh = await networkRef.current.checkNow();
          if (callStartNonceRef.current !== myNonce) return false;
          if (fresh.quality === 'disconnected') {
            recordPreflightFailure('network_disconnected');
            setStartError('No internet connection. Check your network and try again.');
            return false;
          }
        }

        const resolvedSessionId = incomingId || generateUuidV4();
        // Overlap FGS promotion with Keystore API key prewarm so key is cached before WS dial
        const [fgsOk] = await Promise.all([
          nativeIncomingCall.startCallForegroundService(resolvedSessionId, sessionTitle),
          activeProvider ? loadProviderApiKey(activeProvider).catch(() => null) : Promise.resolve(null),
        ]);

        // If user hung up mid-flight while FGS was starting, stop FGS and abort cleanly
        if (callStartNonceRef.current !== myNonce) {
          nativeIncomingCall.stopCallForegroundService();
          nativeIncomingCall.setCallLockScreenMode(false);
          return false;
        }

        if (!fgsOk) {
          recordPreflightFailure('fgs_start_failed');
          setStartError('Unable to start background call audio service. Check microphone permission.');
          nativeIncomingCall.setCallLockScreenMode(false);
          return false;
        }

        started = true;
        setStartError(null);
        setActiveSession({
          id: resolvedSessionId,
          scheduleId: options?.scheduleId ?? null,
          title: sessionTitle,
          aiPrompt: options?.aiPrompt,
          direction,
          isScheduledCallback: options?.isScheduledCallback,
          isMissedCallback: options?.isMissedCallback,
          isWakeWord: options?.isWakeWord,
          wakePhrase: options?.wakePhrase,
          forceShowOrb: options?.forceShowOrb,
        });
        return true;
      } finally {
        if (callStartNonceRef.current === myNonce) {
          startingCallRef.current = false;
          if (!started) {
            wakeWordBridge.resumeAfterCall();
          }
        }
      }
    },
    [redirectToPermissions, router],
  );

  const prewarmCallIntent = useCallback(() => {
    void permissionManager.checkPermission('microphone');
    const active = getActiveProvider();
    if (active) {
      void loadProviderApiKey(active).catch(() => {});
      if (active.providerType !== 'gemini' && active.providerType !== 'openai') {
        directAudioBridge.prewarmTts();
      }
    }
  }, []);

  const voiceEndCall = voice.endCall;

  const endActiveCall = useCallback(
    (expectedSessionId?: string) => {
      if (
        expectedSessionId &&
        activeSessionIdRef.current &&
        activeSessionIdRef.current !== expectedSessionId
      ) {
        return;
      }
      callStartNonceRef.current += 1;
      startingCallRef.current = false;
      const currentId = activeSessionIdRef.current || expectedSessionId;
      setStartError(null);
      nativeIncomingCall.stopCallForegroundService();
      nativeIncomingCall.setCallLockScreenMode(false);
      if (currentId) {
        nativeIncomingCall.dismissIncomingCall(currentId);
      }
      setActiveSession(null);
      void voiceEndCall();
      wakeWordBridge.resumeAfterCall();
      syncAlarms();
    },
    [voiceEndCall],
  );

  const activeSessionId = activeSession?.id ?? null;

  // Sync always-listening "Hello Kallie" / "Hey Kallie" native service with voice settings & mic permission
  useEffect(() => {
    if (!wakeWordBridge.isAvailable()) return;
    let disposed = false;

    const syncWakeWordService = async () => {
      if (disposed) return;
      const settings = getVoiceSettings();
      const wantEnabled = settings.liveVoiceEnabled && settings.wakeWordEnabled !== false;
      const screenOffEnabled = settings.wakeWordScreenOffEnabled !== false;

      if (!wantEnabled) {
        await wakeWordBridge.stopListening();
        return;
      }

      if (!permissionManager.isGranted('microphone')) {
        return;
      }

      const status = await wakeWordBridge.getStatus();
      if (disposed || !status.available || !status.modelReady) return;

      if (status.running) {
        if (status.screenOffEnabled !== screenOffEnabled) {
          wakeWordBridge.setScreenOffEnabled(screenOffEnabled);
        }
      } else if (AppState.currentState === 'active') {
        await wakeWordBridge.startListening(screenOffEnabled);
      }
    };

    void syncWakeWordService();
    const unsubSettings = subscribeVoiceSettings(() => {
      void syncWakeWordService();
    });
    const unsubPerms = permissionManager.subscribe((snap) => {
      if (snap.statuses.microphone === 'granted') {
        void syncWakeWordService();
      }
    });
    const appSub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        void syncWakeWordService();
      }
    });

    return () => {
      disposed = true;
      unsubSettings();
      unsubPerms();
      appSub.remove();
    };
  }, []);

  // Handle live & buffered "Hello Kallie" / "Hey Kallie" wake triggers -> instant Floating Orb + greeting
  useEffect(() => {
    if (!wakeWordBridge.isAvailable()) return;
    wakeWordBridge.setListenerReady(true);

    const handleWakeTrigger = (evt: {
      phrase: string;
      timestampMs: number;
      wasScreenOff: boolean;
      wasLocked: boolean;
    }) => {
      const now = Date.now();
      if (now - lastWakeTriggerMsRef.current < 2_500) return;
      if (activeSessionIdRef.current || startingCallRef.current) return;
      lastWakeTriggerMsRef.current = now;

      void startImmediateCall({
        title: evt.phrase || 'Hello Kallie',
        aiPrompt:
          'Hands-free wake word activation. Greet warmly like a loving partner and ask how you can help.',
        direction: 'outgoing',
        isWakeWord: true,
        wakePhrase: evt.phrase || 'Hello Kallie',
        forceShowOrb: isAppBackgroundedRef.current || evt.wasLocked,
      });
    };

    void wakeWordBridge.consumePendingWake().then((pending) => {
      if (pending) handleWakeTrigger(pending);
    });
    const unsubWake = wakeWordBridge.onWakeDetected(handleWakeTrigger);

    return () => {
      wakeWordBridge.setListenerReady(false);
      unsubWake();
    };
  }, [startImmediateCall]);

  // Wire physical Floating Orb drag-to-X ONLY: stops running automation if active, else ends call cleanly
  useEffect(() => {
    if (!sessionActive) return;
    return subscribeNotchStopRequest(({ hadPendingConfirm }) => {
      if (!isPhoneToolRunning() && !hadPendingConfirm) {
        endActiveCall();
      }
    });
  }, [endActiveCall, sessionActive]);

  const actionsValue = useMemo<ActiveCallActionsValue>(
    () => ({
      sessionActive,
      activeSessionId,
      startImmediateCall,
      prewarmCallIntent,
      endActiveCall,
    }),
    [activeSessionId, endActiveCall, prewarmCallIntent, sessionActive, startImmediateCall],
  );

  const mergedConnectionStatus: AuraConnectionStatus = useMemo(() => {
    if (network.quality === 'disconnected' || startError) {
      return 'disconnected';
    }
    if (sessionActive) {
      if (voice.connectionStatus === 'disconnected') return 'disconnected';
      if (network.quality === 'weak' || voice.connectionStatus === 'weak') return 'weak';
      return voice.connectionStatus;
    }
    if (network.quality === 'weak') return 'weak';
    return 'idle';
  }, [network.quality, sessionActive, startError, voice.connectionStatus]);

  const value = useMemo<ActiveCallContextValue>(
    () => ({
      ...actionsValue,
      status: voice.status,
      agentState: voice.agentState,
      agentReady: voice.agentReady,
      connectionStatus: mergedConnectionStatus,
      networkQuality: network.quality,
      error: startError ?? voice.error,
      isMuted: voice.isMuted,
      toggleMute: voice.toggleMute,
      sendMessage: voice.sendMessage,
    }),
    [
      actionsValue,
      mergedConnectionStatus,
      network.quality,
      startError,
      voice.agentReady,
      voice.agentState,
      voice.error,
      voice.isMuted,
      voice.sendMessage,
      voice.status,
      voice.toggleMute,
    ],
  );

  return (
    <ActiveCallActionsContext.Provider value={actionsValue}>
      <ActiveCallContext.Provider value={value}>
        <ActiveCallTranscriptContext.Provider value={voice.messages}>
          {children}
        </ActiveCallTranscriptContext.Provider>
      </ActiveCallContext.Provider>
    </ActiveCallActionsContext.Provider>
  );
}

export function useActiveCallActions(): ActiveCallActionsValue {
  const ctx = useContext(ActiveCallActionsContext);
  if (!ctx) {
    throw new Error('useActiveCallActions must be used inside ActiveCallProvider');
  }
  return ctx;
}

export function useActiveCall(): ActiveCallContextValue {
  const ctx = useContext(ActiveCallContext);
  if (!ctx) {
    throw new Error('useActiveCall must be used inside ActiveCallProvider');
  }
  return ctx;
}

export function useActiveCallTranscript(): CallChatMessage[] {
  return useContext(ActiveCallTranscriptContext);
}
