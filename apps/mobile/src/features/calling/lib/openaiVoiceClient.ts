import { formatSafeError } from '../../../lib/errors';
import {
  buildVoiceGreetingPrompt,
  buildVoiceSystemPrompt,
} from '../../ai/lib/kalliePersona';
import {
  executeLocalTool,
  getAutomationEpochSnapshot,
  getVoiceToolDefinitions,
} from '../../ai/lib/toolRegistry';
import {
  cancelActivePhoneAutomation,
  tryResolveConfirmationFromTranscript,
} from '../../phoneControl/lib/safetyStore';
import { networkMonitor } from '../../network/lib/qualityMonitor';
import { DirectVoiceCallbacks, DirectVoiceHandle } from '../../../types/voice';
import { directAudioBridge } from './directAudioBridge';
import { sendRealtimePayload } from './realtimeSocketClient';
import { createVoiceConfirmationController } from './voiceConfirmationController';
import { getOpenAiAudioConfig } from './voiceRecognitionConfig';
import { VOICE_REALTIME_CONFIG } from '../../ai/lib/providerConfig';
import { getVoiceSettings } from './voiceSettingsStore';

const DEFAULT_OPENAI_REALTIME_MODEL = VOICE_REALTIME_CONFIG.openaiDefaultModel;
const MAX_INITIAL_CONNECT_ATTEMPTS = VOICE_REALTIME_CONFIG.maxInitialConnectAttempts;
const RECONNECT_BACKOFF_MS = VOICE_REALTIME_CONFIG.reconnectBackoffMs;
const SETUP_TIMEOUT_MS = VOICE_REALTIME_CONFIG.setupTimeoutMs;
const NON_FATAL_OPENAI_ERRORS = new Set([
  'conversation_already_has_active_response',
  'response_cancel_not_active',
  'input_audio_buffer_commit_empty',
]);

/**
 * 100% Serverless Direct-From-Android OpenAI Realtime WebSocket Voice Engine.
 * Streams 24kHz PCM16 audio directly to OpenAI using OkHttp WebSocket auth headers,
 * with hardware Android AEC + pre-roll noise gate, serialized tool calls, active-response
 * tracking, non-fatal conflict handling, and socket-generation guarded reconnects.
 */
export async function startDirectOpenAiVoiceSession(params: {
  apiKey: string;
  voiceName?: string;
  model?: string;
  title?: string;
  aiPrompt?: string;
  memoryContext?: string;
  isScheduledCallback?: boolean;
  isMissedCallback?: boolean;
  isWakeWord?: boolean;
  wakePhrase?: string;
  speakerphone?: boolean;
  signal?: AbortSignal;
  callbacks: DirectVoiceCallbacks;
}): Promise<DirectVoiceHandle> {
  let closed = false;
  let sessionReady = false;
  let everReady = false;
  let socketGen = 0;
  let serverResponseDone = true;
  let activeResponseInFlight = false;
  let pendingResponseCreate = false;
  let playbackDraining = false;
  let confirmListeningActive = false;
  let endingCallPending = false;
  let initialGreetingPipelined = false;
  let speakerphoneActive = params.speakerphone !== false;
  let externalHeadsetActive = false;
  let lastEmittedState: 'connecting' | 'listening' | 'thinking' | 'speaking' | null = null;
  let lastMicEmitMs = 0;
  let speakingFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  let agentTurnId = `oa_${Date.now()}`;
  let agentAccum = '';
  let hangupTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let setupTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  let initialConnectAttempts = 0;
  let reconnectAttempts = 0;
  let ws: WebSocket | null = null;
  let nativeSocketSessionId: string | null = null;
  let nativeSocketOpen = false;
  const useNativeTransport = directAudioBridge.isNativeRealtimeAvailable();
  let pendingToolCount = 0;
  let toolChain: Promise<void> = Promise.resolve();
  const recentContextTurns: string[] = [];

  const model = params.model || DEFAULT_OPENAI_REALTIME_MODEL;
  const wsUrl = `${VOICE_REALTIME_CONFIG.openaiWsEndpoint}?model=${encodeURIComponent(model)}`;

  const RNWebSocket = WebSocket as unknown as new (
    url: string,
    protocols?: string | string[] | null,
    options?: { headers?: Record<string, string> },
  ) => WebSocket;

  const instructions = buildVoiceSystemPrompt({
    title: params.title,
    aiPrompt: params.aiPrompt,
    memoryContext: params.memoryContext,
    isScheduledCallback: params.isScheduledCallback,
    includePhoneTools: true,
    includeDateTime: true,
  });

  const tools = getVoiceToolDefinitions().map((t) => ({
    type: 'function',
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  }));

  const emitAgentState = (next: 'connecting' | 'listening' | 'thinking' | 'speaking') => {
    if (closed || lastEmittedState === next) return;
    lastEmittedState = next;
    params.callbacks.onAgentState(next);
  };

  const safeSend = (payload: Record<string, unknown>): boolean =>
    sendRealtimePayload(
      { closed, useNativeTransport, nativeSocketSessionId, nativeSocketOpen, ws },
      payload,
    );

  const pushRecentTurn = (who: 'User' | 'Kallie', text: string) => {
    const clean = text.trim();
    if (!clean) return;
    recentContextTurns.push(`${who}: ${clean.slice(0, 140)}`);
    if (recentContextTurns.length > 6) {
      recentContextTurns.splice(0, recentContextTurns.length - 6);
    }
  };

  const finishCallNow = () => {
    if (closed) return;
    cleanup();
    params.callbacks.onEnded('ended_by_voice');
  };

  const resetSpeakingFallback = () => {
    if (speakingFallbackTimer) clearTimeout(speakingFallbackTimer);
    speakingFallbackTimer = setTimeout(() => {
      if (!closed && serverResponseDone) {
        playbackDraining = false;
        markListeningIfDone();
      }
    }, 1500);
  };

  const markListeningIfDone = () => {
    if (closed) return;
    if (serverResponseDone && !playbackDraining && pendingToolCount === 0) {
      if (speakingFallbackTimer) {
        clearTimeout(speakingFallbackTimer);
        speakingFallbackTimer = null;
      }
      if (endingCallPending) {
        finishCallNow();
        return;
      }
      emitAgentState('listening');
      params.callbacks.onAudioLevel(0.12);
    }
  };

  const closeActiveSocket = () => {
    if (useNativeTransport) {
      const sid = nativeSocketSessionId;
      nativeSocketSessionId = null;
      nativeSocketOpen = false;
      if (sid) {
        directAudioBridge.closeRealtimeSocket(sid);
      }
      return;
    }
    const active = ws;
    ws = null;
    if (!active) return;
    try {
      active.onopen = null;
      active.onmessage = null;
      active.onerror = null;
      active.onclose = null;
      if (active.readyState === WebSocket.OPEN || active.readyState === WebSocket.CONNECTING) {
        active.close();
      }
    } catch {
      // Ignore socket close race
    }
  };

  // Shared local Android STT confirmation bridge pauses AudioRecord cleanly so spoken
  // "Yes, send it" resolves confirmations without competing server_vad responses.
  const confirmController = createVoiceConfirmationController({
    onPendingChange: (pending) => {
      confirmListeningActive = pending;
    },
  });

  const unsubChunk = directAudioBridge.onAudioChunk(({ pcmBase64, level }) => {
    if (closed || !sessionReady || confirmListeningActive || useNativeTransport) return;
    safeSend({
      type: 'input_audio_buffer.append',
      audio: pcmBase64,
    });
    if (serverResponseDone && !playbackDraining && pendingToolCount === 0 && level > 0.01) {
      const now = Date.now();
      if (now - lastMicEmitMs >= 100) {
        lastMicEmitMs = now;
        params.callbacks.onAudioLevel(Math.max(0.14, Math.min(0.95, level * 1.45)));
      }
    }
  });

  const unsubMicLevel = directAudioBridge.onMicLevel(({ level }) => {
    if (closed || !sessionReady || confirmListeningActive) return;
    if (serverResponseDone && !playbackDraining && pendingToolCount === 0 && level > 0.01) {
      params.callbacks.onAudioLevel(Math.max(0.14, Math.min(0.95, level * 1.45)));
    }
  });

  const unsubPlayback = directAudioBridge.onPlaybackLevel(({ level }) => {
    if (closed) return;
    playbackDraining = true;
    resetSpeakingFallback();
    params.callbacks.onAudioLevel(Math.max(0.28, Math.min(1, level)));
  });

  const unsubPlaybackIdle = directAudioBridge.onPlaybackIdle(() => {
    if (closed) return;
    playbackDraining = false;
    markListeningIfDone();
  });

  let unsubNativeOpen = () => {};
  let unsubNativeMsg = () => {};
  let unsubNativeErr = () => {};
  let unsubNativeClose = () => {};

  const syncNoiseReductionProfile = () => {
    if (closed || !sessionReady) return;
    const useFarField = speakerphoneActive && !externalHeadsetActive;
    safeSend({
      type: 'session.update',
      session: {
        input_audio_noise_reduction: { type: useFarField ? 'far_field' : 'near_field' },
      },
    });
  };

  const unsubAudioRoute = directAudioBridge.onAudioState(({ state }) => {
    if (closed) return;
    if (state === 'audio_route_external') {
      externalHeadsetActive = true;
      syncNoiseReductionProfile();
    } else if (state === 'audio_route_internal') {
      externalHeadsetActive = false;
      syncNoiseReductionProfile();
    } else if (state === 'audio_route_speaker') {
      speakerphoneActive = true;
      externalHeadsetActive = false;
      syncNoiseReductionProfile();
    } else if (state === 'audio_route_earpiece') {
      speakerphoneActive = false;
      externalHeadsetActive = false;
      syncNoiseReductionProfile();
    }
  });

  const cleanup = () => {
    if (closed) return;
    closed = true;
    confirmListeningActive = false;
    if (speakingFallbackTimer) clearTimeout(speakingFallbackTimer);
    if (hangupTimer) clearTimeout(hangupTimer);
    if (reconnectTimer) clearTimeout(reconnectTimer);
    if (setupTimeoutTimer) clearTimeout(setupTimeoutTimer);
    networkMonitor.setActiveVoiceTransport(false);
    directAudioBridge.setUplinkStreaming(true);
    params.signal?.removeEventListener('abort', cleanup);
    cancelActivePhoneAutomation('internal');
    confirmController.dispose();
    unsubChunk();
    unsubMicLevel();
    unsubPlayback();
    unsubPlaybackIdle();
    unsubAudioRoute();
    unsubNativeOpen();
    unsubNativeMsg();
    unsubNativeErr();
    unsubNativeClose();
    closeActiveSocket();
    void directAudioBridge.stop();
  };

  if (params.signal?.aborted) {
    cleanup();
    throw new Error('Voice session cancelled');
  }
  params.signal?.addEventListener('abort', cleanup, { once: true });

  const handleEvent = async (evt: Record<string, any>, evtSocketGen: number) => {
    if (closed || evtSocketGen !== socketGen) return;

    if (evt.type === 'session.updated' && !sessionReady) {
      if (setupTimeoutTimer) {
        clearTimeout(setupTimeoutTimer);
        setupTimeoutTimer = null;
      }
      const wasReconnect = everReady;
      sessionReady = true;
      everReady = true;
      initialConnectAttempts = 0;
      reconnectAttempts = 0;
      directAudioBridge.setUplinkStreaming(true);
      networkMonitor.setActiveVoiceTransport(true);
      networkMonitor.notifyTransportEvent('connected');
      params.callbacks.onReady();
      emitAgentState('listening');
      if (!wasReconnect && !initialGreetingPipelined) {
        initialGreetingPipelined = true;
        safeSend({
          type: 'response.create',
          response: {
            instructions: buildVoiceGreetingPrompt({
              title: params.title,
              isScheduledCallback: params.isScheduledCallback,
              isMissedCallback: params.isMissedCallback,
              isWakeWord: params.isWakeWord,
              wakePhrase: params.wakePhrase,
            }),
          },
        });
      } else if (wasReconnect && recentContextTurns.length > 0) {
        safeSend({
          type: 'conversation.item.create',
          item: {
            type: 'message',
            role: 'system',
            content: [
              {
                type: 'input_text',
                text: `Reconnected after a brief network blip. Recent conversation:\n${recentContextTurns.join('\n')}`,
              },
            ],
          },
        });
      }
      return;
    }

    if (evt.type === 'response.created') {
      activeResponseInFlight = true;
      serverResponseDone = false;
      return;
    }

    if (evt.type === 'input_audio_buffer.speech_started') {
      directAudioBridge.clearPlayback();
      if (speakingFallbackTimer) {
        clearTimeout(speakingFallbackTimer);
        speakingFallbackTimer = null;
      }
      playbackDraining = false;
      serverResponseDone = true;
      activeResponseInFlight = false;
      emitAgentState('listening');
      params.callbacks.onAudioLevel(0.12);
      return;
    }

    if (evt.type === 'kallie.native_audio_started') {
      serverResponseDone = false;
      playbackDraining = true;
      emitAgentState('speaking');
      resetSpeakingFallback();
      return;
    }

    if (
      (evt.type === 'response.audio.delta' || evt.type === 'response.output_audio.delta') &&
      typeof evt.delta === 'string'
    ) {
      serverResponseDone = false;
      playbackDraining = true;
      directAudioBridge.playPcmChunk(evt.delta);
      emitAgentState('speaking');
      resetSpeakingFallback();
      return;
    }

    if (
      (evt.type === 'response.audio_transcript.delta' ||
        evt.type === 'response.output_audio_transcript.delta') &&
      typeof evt.delta === 'string'
    ) {
      agentAccum += evt.delta;
      params.callbacks.onTranscriptDelta(agentTurnId, 'kallie', agentAccum, false);
      return;
    }

    if (evt.type === 'conversation.item.input_audio_transcription.completed' && evt.transcript) {
      const spoken = String(evt.transcript);
      pushRecentTurn('User', spoken);
      tryResolveConfirmationFromTranscript(spoken, true);
      params.callbacks.onTranscriptDelta(
        `ou_${evt.item_id || Date.now()}`,
        'user',
        spoken,
        true,
      );
      return;
    }

    if (evt.type === 'response.function_call_arguments.done') {
      const name = String(evt.name || '');
      const callId = String(evt.call_id || '');
      let args: Record<string, unknown> = {};
      try {
        args = evt.arguments ? JSON.parse(String(evt.arguments)) : {};
      } catch {
        args = {};
      }

      const callSocketGen = evtSocketGen;
      // Snapshot epoch BEFORE enqueueing so Orb-Stop during an earlier tool aborts queued tools cleanly
      const callEpoch = getAutomationEpochSnapshot();
      pendingToolCount += 1;
      toolChain = toolChain
        .then(async () => {
          try {
            if (closed || callSocketGen !== socketGen) return;
            emitAgentState('thinking');

            if (name === 'end_call') {
              endingCallPending = true;
              safeSend({
                type: 'conversation.item.create',
                item: {
                  type: 'function_call_output',
                  call_id: callId,
                  output: JSON.stringify({ ok: true, ending: true }),
                },
              });
              if (!activeResponseInFlight) {
                safeSend({ type: 'response.create' });
              } else {
                pendingResponseCreate = true;
              }
              if (!hangupTimer) {
                hangupTimer = setTimeout(() => {
                  finishCallNow();
                }, 5500);
              }
              return;
            }

            let result: Record<string, unknown>;
            try {
              result = await executeLocalTool(name, args, null, {
                signal: params.signal,
                epoch: callEpoch,
              });
            } catch (err) {
              result = { ok: false, error: formatSafeError(err, 'Tool execution error') };
            }
            if (!closed && callSocketGen === socketGen) {
              safeSend({
                type: 'conversation.item.create',
                item: {
                  type: 'function_call_output',
                  call_id: callId,
                  output: JSON.stringify(result),
                },
              });
            }
          } finally {
            pendingToolCount = Math.max(0, pendingToolCount - 1);
            // Batch response.create until all queued tool calls finish; if OpenAI's previous
            // response hasn't emitted response.done yet, defer and drain inside response.done
            // so the session can never deadlock silently mid-workflow.
            if (
              !closed &&
              callSocketGen === socketGen &&
              pendingToolCount === 0 &&
              name !== 'end_call'
            ) {
              if (!activeResponseInFlight) {
                pendingResponseCreate = false;
                safeSend({ type: 'response.create' });
              } else {
                pendingResponseCreate = true;
              }
            }
          }
        })
        .catch(() => {
          // Keep toolChain alive on unexpected errors
        });
      return;
    }

    if (evt.type === 'response.done' || evt.type === 'response.cancelled') {
      activeResponseInFlight = false;
      serverResponseDone = true;
      if (agentAccum.trim()) {
        pushRecentTurn('Kallie', agentAccum);
        params.callbacks.onTranscriptDelta(agentTurnId, 'kallie', agentAccum, true);
        agentAccum = '';
        agentTurnId = `oa_${Date.now()}`;
      }
      if (pendingResponseCreate && pendingToolCount === 0 && !closed && evtSocketGen === socketGen) {
        pendingResponseCreate = false;
        safeSend({ type: 'response.create' });
        return;
      }
      markListeningIfDone();
      return;
    }

    if (evt.type === 'error') {
      const code = String(evt.error?.code || '');
      if (NON_FATAL_OPENAI_ERRORS.has(code)) {
        // Recoverable race (e.g. spoken confirmation triggered a response while tool finished)
        return;
      }
      const msg = evt.error?.message || 'OpenAI Realtime error';
      params.callbacks.onError(formatSafeError(msg, 'OpenAI Realtime error'));
    }
  };

  const connectSocket = () => {
    if (closed) return;
    closeActiveSocket();
    if (setupTimeoutTimer) {
      clearTimeout(setupTimeoutTimer);
      setupTimeoutTimer = null;
    }
    if (speakingFallbackTimer) {
      clearTimeout(speakingFallbackTimer);
      speakingFallbackTimer = null;
    }
    sessionReady = false;
    activeResponseInFlight = false;
    pendingResponseCreate = false;
    serverResponseDone = true;
    playbackDraining = false;
    pendingToolCount = 0;
    directAudioBridge.setUplinkStreaming(false);
    if (everReady) {
      directAudioBridge.clearPlayback();
    }
    socketGen += 1;
    const currentGen = socketGen;

    const sendSessionInit = () => {
      const openAiVoices = new Set([
        'alloy',
        'ash',
        'ballad',
        'coral',
        'echo',
        'sage',
        'shimmer',
        'verse',
      ]);
      const voice =
        params.voiceName && openAiVoices.has(params.voiceName.toLowerCase())
          ? params.voiceName.toLowerCase()
          : 'coral';

      const voiceSettings = getVoiceSettings();
      const audioConfig = getOpenAiAudioConfig({
        speed: voiceSettings.listeningSpeed,
        languageMode: voiceSettings.languageMode,
        useFarField: speakerphoneActive && !externalHeadsetActive,
      });

      safeSend({
        type: 'session.update',
        session: {
          modalities: ['audio', 'text'],
          instructions,
          voice,
          input_audio_format: 'pcm16',
          output_audio_format: 'pcm16',
          ...audioConfig,
          tools,
        },
      });

      // Pipeline initial greeting immediately behind session.update over ordered FIFO WebSocket
      // to eliminate 1 full RTT (150-350ms faster TTFA).
      if (!everReady && !initialGreetingPipelined) {
        initialGreetingPipelined = true;
        safeSend({
          type: 'response.create',
          response: {
            instructions: buildVoiceGreetingPrompt({
              title: params.title,
              isScheduledCallback: params.isScheduledCallback,
              isMissedCallback: params.isMissedCallback,
              isWakeWord: params.isWakeWord,
              wakePhrase: params.wakePhrase,
            }),
          },
        });
      }
    };

    const handleSocketClose = (code: number, reason: string) => {
      if (closed || currentGen !== socketGen) return;
      if (setupTimeoutTimer) {
        clearTimeout(setupTimeoutTimer);
        setupTimeoutTimer = null;
      }
      directAudioBridge.setUplinkStreaming(false);

      if (!everReady) {
        const isTransientClose = code !== 1008 && code !== 4003;
        if (isTransientClose && initialConnectAttempts + 1 < MAX_INITIAL_CONNECT_ATTEMPTS) {
          initialConnectAttempts += 1;
          initialGreetingPipelined = false;
          networkMonitor.notifyTransportEvent('weak');
          reconnectTimer = setTimeout(() => {
            if (!closed) connectSocket();
          }, 500);
          return;
        }
        networkMonitor.notifyTransportEvent('dropped');
        cleanup();
        params.callbacks.onError(
          formatSafeError(
            reason,
            'OpenAI Realtime rejected the connection. Verify your OpenAI API key in Settings.',
          ),
        );
        return;
      }
      if (reconnectAttempts < RECONNECT_BACKOFF_MS.length && code !== 1000) {
        const delayMs = RECONNECT_BACKOFF_MS[reconnectAttempts];
        reconnectAttempts += 1;
        networkMonitor.notifyTransportEvent('weak');
        emitAgentState('connecting');
        reconnectTimer = setTimeout(() => {
          if (!closed) connectSocket();
        }, delayMs);
        return;
      }
      networkMonitor.notifyTransportEvent('dropped');
      cleanup();
      params.callbacks.onEnded(reason || 'closed');
    };

    if (useNativeTransport) {
      unsubNativeOpen();
      unsubNativeMsg();
      unsubNativeErr();
      unsubNativeClose();

      const sid = `oa_${Date.now()}_${currentGen}`;
      nativeSocketSessionId = sid;
      nativeSocketOpen = false;

      unsubNativeOpen = directAudioBridge.onRealtimeOpen(({ sessionId }) => {
        if (closed || sessionId !== sid || currentGen !== socketGen) return;
        nativeSocketOpen = true;
        sendSessionInit();
      });
      unsubNativeMsg = directAudioBridge.onRealtimeMessage(({ sessionId, data }) => {
        if (closed || sessionId !== sid || currentGen !== socketGen) return;
        try {
          void handleEvent(JSON.parse(data), currentGen);
        } catch {
          // Ignore parse errors
        }
      });
      unsubNativeErr = directAudioBridge.onRealtimeError(({ sessionId }) => {
        if (closed || sessionId !== sid || currentGen !== socketGen) return;
        networkMonitor.notifyTransportEvent(everReady ? 'weak' : 'dropped');
      });
      unsubNativeClose = directAudioBridge.onRealtimeClose(({ sessionId, code, reason }) => {
        if (closed || sessionId !== sid || currentGen !== socketGen) return;
        nativeSocketOpen = false;
        handleSocketClose(code, reason);
      });

      setupTimeoutTimer = setTimeout(() => {
        if (closed || currentGen !== socketGen || sessionReady) return;
        directAudioBridge.closeRealtimeSocket(sid);
      }, SETUP_TIMEOUT_MS);

      directAudioBridge.connectRealtimeSocket(sid, 'openai', wsUrl, {
        Authorization: `Bearer ${params.apiKey}`,
        'OpenAI-Beta': 'realtime=v1',
      });
      return;
    }

    const socket = new RNWebSocket(wsUrl, null, {
      headers: {
        Authorization: `Bearer ${params.apiKey}`,
        'OpenAI-Beta': 'realtime=v1',
      },
    });
    ws = socket;

    setupTimeoutTimer = setTimeout(() => {
      if (closed || currentGen !== socketGen || sessionReady) return;
      try {
        socket.close();
      } catch {
        // Ignore close error on timeout
      }
    }, SETUP_TIMEOUT_MS);

    socket.onopen = () => {
      if (closed || ws !== socket || currentGen !== socketGen) {
        socket.close();
        return;
      }
      sendSessionInit();
    };

    socket.onmessage = (event) => {
      if (closed || ws !== socket || currentGen !== socketGen || typeof event.data !== 'string') {
        return;
      }
      try {
        void handleEvent(JSON.parse(event.data), currentGen);
      } catch {
        // Ignore parse errors
      }
    };

    socket.onerror = () => {
      if (closed || ws !== socket || currentGen !== socketGen) return;
      networkMonitor.notifyTransportEvent(everReady ? 'weak' : 'dropped');
    };

    socket.onclose = (event) => {
      if (closed || ws !== socket || currentGen !== socketGen) return;
      handleSocketClose(event.code, event.reason || '');
    };
  };

  // Start WebSocket handshake and hardware audio capture in parallel
  connectSocket();
  const audioStartPromise = directAudioBridge.start({
    inputSampleRate: 24000,
    outputSampleRate: 24000,
    speakerphone: params.speakerphone !== false,
  });

  try {
    const audioInfo = await audioStartPromise;
    if (typeof audioInfo?.usingExternalHeadset === 'boolean') {
      externalHeadsetActive = audioInfo.usingExternalHeadset;
      syncNoiseReductionProfile();
    }
  } catch (err) {
    cleanup();
    throw err;
  }

  if (closed) {
    throw new Error('Voice session closed during startup');
  }

  return {
    sendText(text: string) {
      if (closed) return;
      const trimmed = text.trim();
      if (!trimmed) return;
      if (tryResolveConfirmationFromTranscript(trimmed, true)) return;
      pushRecentTurn('User', trimmed);
      safeSend({
        type: 'conversation.item.create',
        item: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: trimmed }],
        },
      });
      if (!activeResponseInFlight) {
        safeSend({ type: 'response.create' });
      }
    },
    setMuted(muted: boolean) {
      directAudioBridge.setMuted(muted);
      confirmController.setMuted(muted);
    },
    setSpeakerphone(enabled: boolean) {
      directAudioBridge.setSpeakerphone(enabled);
    },
    close: cleanup,
  };
}
