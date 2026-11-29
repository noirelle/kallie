import { useCallback, useEffect, useRef, useState } from 'react';
import { AuraConnectionStatus } from '../../../theme/aura';
import { formatSafeError } from '../../../lib/errors';
import { generateUuidV4 } from '../../../lib/id';
import { CallDirection, TranscriptEntry } from '../../../types/database';
import { nativeIncomingCall } from '../lib/nativeIncomingCall';
import {
  getActiveProvider,
  loadProviderApiKey,
  getProviders,
} from '../../ai/lib/providerRepo';
import { extractMemoriesFromTurn } from '../../memory/lib/extractor';
import { localMemoryEngine } from '../../memory/lib/entryRepo';
import { cancelActivePhoneAutomation } from '../../phoneControl/lib/safetyStore';
import { DB_CONFIG } from '../../../lib/db';
import { saveCallSession } from '../lib/historyRepo';
import { publishAudioLevel, resetAudioLevel } from '../lib/audioLevelStore';
import { directAudioBridge } from '../lib/directAudioBridge';
import { AgentVisualizerState, DirectVoiceHandle } from '../../../types/voice';
import { startDirectGeminiVoiceSession } from '../lib/geminiVoiceClient';
import { startDirectOpenAiVoiceSession } from '../lib/openaiVoiceClient';
import { startUniversalVoiceSession } from '../lib/universalVoiceClient';
import {
  getVoiceSettings,
  subscribeVoiceSettings,
} from '../lib/voiceSettingsStore';

export type { AgentVisualizerState };

export type CallConnectionState =
  | 'connecting'
  | 'connected'
  | 'agent_speaking'
  | 'disconnected'
  | 'error';

export interface CallChatMessage {
  id: string;
  sender: 'user' | 'kallie';
  text: string;
  timestamp: number;
  isFinal?: boolean;
}

export interface DirectVoiceSessionParams {
  sessionId: string;
  scheduleId?: string | null;
  title?: string;
  aiPrompt?: string;
  direction?: CallDirection;
  isScheduledCallback?: boolean;
  isMissedCallback?: boolean;
  isWakeWord?: boolean;
  wakePhrase?: string;
  enabled: boolean;
  onRemoteEnded?: () => void;
  onMissingProviderKey?: () => void;
}

/**
 * 100% Serverless Direct Voice Session hook.
 * Connects straight from Android to Google Gemini Live, OpenAI Realtime, or Universal Voice
 * using the user's Android Keystore BYOK key — with pre-connect mute sync & live speaker toggle.
 */
export function useDirectVoiceSession(params: DirectVoiceSessionParams) {
  const [status, setStatus] = useState<CallConnectionState>('disconnected');
  const [agentState, setAgentState] = useState<AgentVisualizerState>('idle');
  const [agentReady, setAgentReady] = useState(false);
  const [connectionStatus, setConnectionStatus] =
    useState<AuraConnectionStatus>('idle');
  const [isMuted, setIsMuted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [messages, setMessages] = useState<CallChatMessage[]>([]);

  const handleRef = useRef<DirectVoiceHandle | null>(null);
  const isMutedRef = useRef(false);
  const messagesRef = useRef<CallChatMessage[]>([]);
  const persistedSessionRef = useRef<string | null>(null);
  const didConnectRef = useRef(false);
  const answeredAtMsRef = useRef<number | null>(null);
  const failureReasonRef = useRef<string | null>(null);
  const onRemoteEndedRef = useRef(params.onRemoteEnded);
  onRemoteEndedRef.current = params.onRemoteEnded;
  const onMissingKeyRef = useRef(params.onMissingProviderKey);
  onMissingKeyRef.current = params.onMissingProviderKey;

  messagesRef.current = messages;

  const upsertMessage = useCallback(
    (id: string, sender: 'user' | 'kallie', text: string, isFinal: boolean) => {
      const cleaned = text.trim();
      if (!cleaned) return;
      setMessages((prev) => {
        const idx = prev.findIndex((m) => m.id === id);
        let next: CallChatMessage[];
        if (idx >= 0) {
          next = [...prev];
          next[idx] = { ...next[idx], text: cleaned, isFinal: isFinal || next[idx].isFinal };
        } else {
          next = [...prev, { id, sender, text: cleaned, timestamp: Date.now(), isFinal }];
        }
        // Keep ref synchronously up to date so same-tick onEnded never drops the final utterance
        messagesRef.current = next;
        return next;
      });
    },
    [],
  );

  const persistSessionTranscript = useCallback(
    (
      sessionId: string,
      scheduleId: string | null,
      title: string,
      aiPrompt: string,
      direction: CallDirection,
      startedAtIso: string,
    ) => {
      const effectiveId = sessionId || startedAtIso;
      if (persistedSessionRef.current === effectiveId) return;

      const didConnect = didConnectRef.current;
      const failReason = failureReasonRef.current;
      // Persist whenever the call connected (even with 0 transcripts) OR failed pre-connect
      if (!didConnect && !failReason && direction !== 'incoming') return;

      persistedSessionRef.current = effectiveId;
      const msgs = messagesRef.current;
      const transcript: TranscriptEntry[] = msgs.map((m) => ({
        role: m.sender === 'user' ? 'user' : 'assistant',
        text: m.text,
        timestamp: new Date(m.timestamp).toISOString(),
      }));
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const answeredMs = answeredAtMsRef.current;
      const status = didConnect ? 'answered' : failReason ? 'failed' : 'cancelled';
      const resolvedFailure = didConnect
        ? failReason
          ? 'disconnected_after_connect'
          : null
        : failReason || 'cancelled_before_connect';

      const finalId = sessionId || generateUuidV4();
      void nativeIncomingCall.transitionCallState(
        finalId,
        status,
        resolvedFailure,
        'voice_session',
        false,
      );

      saveCallSession({
        id: finalId,
        scheduleId,
        roomName: DB_CONFIG.defaultRoomName,
        title,
        aiPrompt,
        status,
        direction,
        answeredAt: answeredMs ? new Date(answeredMs).toISOString() : null,
        durationMs: answeredMs ? Math.max(0, nowMs - answeredMs) : null,
        failureReason: resolvedFailure,
        outcomeSource: 'voice_session',
        startedAt: answeredMs ? new Date(answeredMs).toISOString() : startedAtIso,
        endedAt: nowIso,
        transcript,
        summary: null,
        createdAt: startedAtIso,
        updatedAt: nowIso,
      });

      const lastUser = [...msgs].reverse().find((m) => m.sender === 'user')?.text;
      const lastAgent = [...msgs].reverse().find((m) => m.sender === 'kallie')?.text;
      if (didConnect && lastUser && lastAgent) {
        void extractMemoriesFromTurn(lastUser, lastAgent, sessionId).catch(() => {});
      }
    },
    [],
  );

  // Sync mid-call speakerphone setting changes from Settings live onto the active audio handle
  useEffect(() => {
    if (!params.enabled) return;
    return subscribeVoiceSettings(() => {
      const speakerphone = getVoiceSettings().preferredAudioOutput !== 'earpiece';
      handleRef.current?.setSpeakerphone(speakerphone);
    });
  }, [params.enabled]);

  // Monitor native KallieAudioState events so unrecoverable mic errors never leave a silent zombie call
  useEffect(() => {
    if (!params.enabled) return;
    return directAudioBridge.onAudioState(({ state }) => {
      if (state === 'mic_error') {
        setError('Microphone capture stopped unexpectedly. Please restart the call.');
        setStatus('error');
        setConnectionStatus('disconnected');
        onRemoteEndedRef.current?.();
      } else if (state === 'mic_silenced' || state === 'focus_lost') {
        setConnectionStatus('weak');
      } else if (state === 'mic_active' || state === 'mic_recovered' || state === 'focus_gained') {
        setConnectionStatus((prev) => (prev === 'weak' ? 'connected' : prev));
      }
    });
  }, [params.enabled]);

  useEffect(() => {
    if (!params.enabled) {
      handleRef.current?.close();
      handleRef.current = null;
      isMutedRef.current = false;
      setStatus('disconnected');
      setAgentState('idle');
      setAgentReady(false);
      setConnectionStatus('idle');
      // Clear stale call errors when returning to idle so the Solar Core Aura never stays stuck red
      setError(null);
      resetAudioLevel();
      setIsMuted(false);
      const t = setTimeout(() => {
        messagesRef.current = [];
        setMessages([]);
      }, 280);
      return () => clearTimeout(t);
    }

    let cancelled = false;
    const startAbort = new AbortController();
    const startedAtIso = new Date().toISOString();
    const sessionTitle = params.title || 'Voice with Kallie';
    const sessionPrompt = params.aiPrompt || 'Natural voice conversation';
    const sessionScheduleId = params.scheduleId ?? null;
    const sessionDirection: CallDirection = params.direction ?? 'outgoing';
    persistedSessionRef.current = null;
    didConnectRef.current = false;
    answeredAtMsRef.current = null;
    failureReasonRef.current = null;

    setStatus('connecting');
    setAgentState('connecting');
    setAgentReady(false);
    setConnectionStatus('connecting');
    setError(null);
    messagesRef.current = [];
    setMessages([]);

    const start = async () => {
      try {
        const allProviders = getProviders();
        const active = getActiveProvider();

        // Respect the user's selected active provider: never silently hijack an inactive
        // Gemini/OpenAI key when the user explicitly chose Claude, OpenRouter, Ollama, or Bridge.
        const candidates = active
          ? active.providerType === 'gemini' || active.providerType === 'openai'
            ? [active]
            : []
          : allProviders.filter(
              (p) => p.providerType === 'gemini' || p.providerType === 'openai',
            );

        let chosenProvider: (typeof candidates)[number] | null = null;
        let chosenKey: string | null = null;
        for (const p of candidates) {
          const key = await loadProviderApiKey(p);
          if (key && key.trim()) {
            chosenProvider = p;
            chosenKey = key.trim();
            break;
          }
        }

        if (cancelled) return;
        const voiceSettings = getVoiceSettings();
        const speakerphone = voiceSettings.preferredAudioOutput !== 'earpiece';
        const memoryContext = localMemoryEngine.buildPromptContextSync(
          sessionTitle,
          6,
        );

        const callbacks = {
          onReady: () => {
            if (cancelled) return;
            if (!didConnectRef.current) {
              didConnectRef.current = true;
              answeredAtMsRef.current = Date.now();
              void nativeIncomingCall.transitionCallState(
                params.sessionId,
                'in_progress',
                null,
                'voice_session',
                false,
              );
            }
            setAgentReady(true);
            setStatus('connected');
            setConnectionStatus('connected');
          },
          onAgentState: (next: 'connecting' | 'listening' | 'thinking' | 'speaking') => {
            if (cancelled) return;
            setAgentState(next);
            if (next === 'connecting') {
              setStatus('connecting');
              if (didConnectRef.current) {
                setConnectionStatus('weak');
              }
            } else {
              setStatus(next === 'speaking' ? 'agent_speaking' : 'connected');
              setConnectionStatus('connected');
            }
          },
          onTranscriptDelta: (
            id: string,
            sender: 'user' | 'kallie',
            text: string,
            isFinal: boolean,
          ) => {
            if (!cancelled) {
              upsertMessage(id, sender, text, isFinal);
            }
          },
          onAudioLevel: (level: number) => {
            if (!cancelled) publishAudioLevel(level);
          },
          onEnded: () => {
            if (cancelled) return;
            persistSessionTranscript(
              params.sessionId,
              sessionScheduleId,
              sessionTitle,
              sessionPrompt,
              sessionDirection,
              startedAtIso,
            );
            onRemoteEndedRef.current?.();
          },
          onError: (msg: string) => {
            if (cancelled) return;
            failureReasonRef.current = 'provider_ws_error';
            setError(msg);
            setStatus('error');
            setConnectionStatus('disconnected');
            persistSessionTranscript(
              params.sessionId,
              sessionScheduleId,
              sessionTitle,
              sessionPrompt,
              sessionDirection,
              startedAtIso,
            );
            onRemoteEndedRef.current?.();
          },
        };

        if (!chosenProvider || !chosenKey) {
          if (active) {
            const fallbackHandle = await startUniversalVoiceSession({
              providerLabel: active.displayName || 'AI',
              title: sessionTitle,
              aiPrompt: sessionPrompt,
              memoryContext,
              isScheduledCallback: params.isScheduledCallback,
              isMissedCallback: params.isMissedCallback,
              isWakeWord: params.isWakeWord,
              wakePhrase: params.wakePhrase,
              speakerphone,
              signal: startAbort.signal,
              callbacks,
            });
            if (cancelled) {
              fallbackHandle.close();
              return;
            }
            handleRef.current = fallbackHandle;
            if (isMutedRef.current) {
              fallbackHandle.setMuted(true);
            }
            return;
          }

          failureReasonRef.current = 'missing_provider_key';
          persistSessionTranscript(
            params.sessionId,
            sessionScheduleId,
            sessionTitle,
            sessionPrompt,
            sessionDirection,
            startedAtIso,
          );
          setStatus('disconnected');
          setAgentState('idle');
          setConnectionStatus('idle');
          setError('Connect an AI provider or pair your PC in Settings to talk.');
          onMissingKeyRef.current?.();
          return;
        }

        // Apply any pre-connect mute preference natively before audio capture begins
        if (isMutedRef.current) {
          directAudioBridge.setMuted(true);
        }

        const handle =
          chosenProvider.providerType === 'openai'
            ? await startDirectOpenAiVoiceSession({
                apiKey: chosenKey,
                voiceName: voiceSettings.voiceName,
                title: sessionTitle,
                aiPrompt: sessionPrompt,
                memoryContext,
                isScheduledCallback: params.isScheduledCallback,
                isMissedCallback: params.isMissedCallback,
                isWakeWord: params.isWakeWord,
                wakePhrase: params.wakePhrase,
                speakerphone,
                signal: startAbort.signal,
                callbacks,
              })
            : await startDirectGeminiVoiceSession({
                apiKey: chosenKey,
                voiceName: voiceSettings.voiceName,
                title: sessionTitle,
                aiPrompt: sessionPrompt,
                memoryContext,
                isScheduledCallback: params.isScheduledCallback,
                isMissedCallback: params.isMissedCallback,
                isWakeWord: params.isWakeWord,
                wakePhrase: params.wakePhrase,
                speakerphone,
                signal: startAbort.signal,
                callbacks,
              });

        if (cancelled) {
          handle.close();
          return;
        }
        handleRef.current = handle;
        // Replay pre-connect mute state so UI & native audio capture can never desync
        if (isMutedRef.current) {
          handle.setMuted(true);
        }
      } catch (err) {
        if (cancelled) return;
        failureReasonRef.current = 'audio_init_error';
        setError(formatSafeError(err, 'Unable to start direct voice'));
        setStatus('error');
        setConnectionStatus('disconnected');
        persistSessionTranscript(
          params.sessionId,
          sessionScheduleId,
          sessionTitle,
          sessionPrompt,
          sessionDirection,
          startedAtIso,
        );
        onRemoteEndedRef.current?.();
      }
    };

    void start();

    return () => {
      cancelled = true;
      startAbort.abort();
      cancelActivePhoneAutomation('internal');
      persistSessionTranscript(
        params.sessionId,
        sessionScheduleId,
        sessionTitle,
        sessionPrompt,
        sessionDirection,
        startedAtIso,
      );
      handleRef.current?.close();
      handleRef.current = null;
      resetAudioLevel();
    };
  }, [
    params.aiPrompt,
    params.direction,
    params.enabled,
    params.isMissedCallback,
    params.isScheduledCallback,
    params.isWakeWord,
    params.scheduleId,
    params.sessionId,
    params.title,
    params.wakePhrase,
    persistSessionTranscript,
    upsertMessage,
  ]);

  const sendMessage = useCallback(
    async (text: string) => {
      const trimmed = text.trim();
      if (!trimmed || !handleRef.current) return;
      upsertMessage(`typed_${Date.now()}`, 'user', trimmed, true);
      setAgentState('thinking');
      handleRef.current.sendText(trimmed);
    },
    [upsertMessage],
  );

  const toggleMute = useCallback(async () => {
    const next = !isMutedRef.current;
    isMutedRef.current = next;
    setIsMuted(next);
    handleRef.current?.setMuted(next);
  }, []);

  const endCall = useCallback(async () => {
    cancelActivePhoneAutomation('internal');
    handleRef.current?.close();
    handleRef.current = null;
    isMutedRef.current = false;
    resetAudioLevel();
    setIsMuted(false);
    setError(null);
    setStatus('disconnected');
    setAgentState('idle');
    setAgentReady(false);
    setConnectionStatus('idle');
  }, []);

  return {
    status,
    agentState,
    agentReady,
    connectionStatus,
    isMuted,
    error,
    messages,
    sendMessage,
    toggleMute,
    endCall,
  };
}
