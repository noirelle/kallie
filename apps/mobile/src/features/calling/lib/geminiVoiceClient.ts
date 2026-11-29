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
import { VOICE_REALTIME_CONFIG } from '../../ai/lib/providerConfig';
import { DirectVoiceCallbacks, DirectVoiceHandle } from '../../../types/voice';
import { directAudioBridge } from './directAudioBridge';
import { sendRealtimePayload } from './realtimeSocketClient';
import { createVoiceConfirmationController } from './voiceConfirmationController';
import { getGeminiVadConfig } from './voiceRecognitionConfig';
import { getVoiceSettings } from './voiceSettingsStore';

export type { DirectVoiceCallbacks, DirectVoiceHandle };

const DEFAULT_GEMINI_LIVE_MODEL = VOICE_REALTIME_CONFIG.geminiDefaultModel;
const MAX_INITIAL_CONNECT_ATTEMPTS = VOICE_REALTIME_CONFIG.maxInitialConnectAttempts;
const RECONNECT_BACKOFF_MS = VOICE_REALTIME_CONFIG.reconnectBackoffMs;
const SETUP_TIMEOUT_MS = VOICE_REALTIME_CONFIG.setupTimeoutMs;
const VALID_GEMINI_VOICES = new Set<string>(VOICE_REALTIME_CONFIG.geminiValidVoices);

function resolveGeminiVoiceName(requested?: string): string {
  if (!requested) return 'Aoede';
  const match = Array.from(VALID_GEMINI_VOICES).find(
    (v) => v.toLowerCase() === requested.trim().toLowerCase(),
  );
  return match || 'Aoede';
}

/**
 * 100% Serverless Direct-From-Android Google Gemini Live WebSocket Voice Engine.
 * Streams 16kHz PCM16 mic audio with hardware Android AEC + native pre-roll noise gate
 * directly to Google's edge and plays 24kHz PCM16 responses with instant barge-in,
 * serialized phone tools, local-STT confirmation support (avoiding Gemini barge-in
 * toolCallCancellation), and socket-generation guarded reconnect resilience.
 */
export async function startDirectGeminiVoiceSession(params: {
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
  let setupComplete = false;
  let everReady = false;
  let socketGen = 0;
  let serverTurnComplete = true;
  let playbackDraining = false;
  let confirmListeningActive = false;
  let endingCallPending = false;
  let lastEmittedState: 'connecting' | 'listening' | 'thinking' | 'speaking' | null = null;
  let lastMicEmitMs = 0;
  let speakingFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  let hangupTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let setupTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  let currentUserTurnId = `u_${Date.now()}`;
  let currentAgentTurnId = `a_${Date.now()}`;
  let userAccum = '';
  let agentAccum = '';
  let initialConnectAttempts = 0;
  let reconnectAttempts = 0;
  let includeThinkingZero = true;
  let includeContextCompression = true;
  let ws: WebSocket | null = null;
  let nativeSocketSessionId: string | null = null;
  let nativeSocketOpen = false;
  const useNativeTransport = directAudioBridge.isNativeRealtimeAvailable();
  let toolChain: Promise<void> = Promise.resolve();
  const activeToolCallIds = new Set<string>();
  const cancelledToolIds = new Set<string>();
  const recentContextTurns: string[] = [];

  const wsUrl = `${VOICE_REALTIME_CONFIG.geminiWsEndpoint}?key=${encodeURIComponent(
    params.apiKey,
  )}`;

  const systemInstruction = buildVoiceSystemPrompt({
    title: params.title,
    aiPrompt: params.aiPrompt,
    memoryContext: params.memoryContext,
    isScheduledCallback: params.isScheduledCallback,
    includePhoneTools: true,
    includeDateTime: true,
  });

  const localTools = getVoiceToolDefinitions();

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
      if (!closed && serverTurnComplete) {
        playbackDraining = false;
        markListeningIfDone();
      }
    }, 1500);
  };

  const markListeningIfDone = () => {
    if (closed) return;
    if (serverTurnComplete && !playbackDraining) {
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

  // Shared local Android STT confirmation bridge pauses native AudioRecord cleanly so
  // spoken "Yes, send it" never triggers Gemini server-side toolCallCancellation or mic contention.
  const confirmController = createVoiceConfirmationController({
    onPendingChange: (pending) => {
      confirmListeningActive = pending;
    },
  });

  const unsubChunk = directAudioBridge.onAudioChunk(({ pcmBase64, level }) => {
    if (closed || !setupComplete || confirmListeningActive || useNativeTransport) return;
    safeSend({
      realtimeInput: {
        audio: {
          mimeType: 'audio/pcm;rate=16000',
          data: pcmBase64,
        },
      },
    });
    // Publish throttled mic level while listening so Aura & Orb pulse with user voice
    if (serverTurnComplete && !playbackDraining && level > 0.01) {
      const now = Date.now();
      if (now - lastMicEmitMs >= 100) {
        lastMicEmitMs = now;
        params.callbacks.onAudioLevel(Math.max(0.14, Math.min(0.95, level * 1.45)));
      }
    }
  });

  const unsubMicLevel = directAudioBridge.onMicLevel(({ level }) => {
    if (closed || !setupComplete || confirmListeningActive) return;
    if (serverTurnComplete && !playbackDraining && level > 0.01) {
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

  const handleParsedMessage = async (msg: Record<string, any>, msgSocketGen: number) => {
    if (closed || msgSocketGen !== socketGen) return;

    if (msg.setupComplete) {
      if (setupTimeoutTimer) {
        clearTimeout(setupTimeoutTimer);
        setupTimeoutTimer = null;
      }
      const wasReconnect = everReady;
      setupComplete = true;
      everReady = true;
      initialConnectAttempts = 0;
      reconnectAttempts = 0;
      directAudioBridge.setUplinkStreaming(true);
      networkMonitor.setActiveVoiceTransport(true);
      networkMonitor.notifyTransportEvent('connected');
      params.callbacks.onReady();
      emitAgentState('listening');

      if (!wasReconnect) {
        const greetingPrompt = buildVoiceGreetingPrompt({
          title: params.title,
          isScheduledCallback: params.isScheduledCallback,
          isMissedCallback: params.isMissedCallback,
          isWakeWord: params.isWakeWord,
          wakePhrase: params.wakePhrase,
        });
        safeSend({
          clientContent: {
            turns: [{ role: 'user', parts: [{ text: greetingPrompt }] }],
            turnComplete: true,
          },
        });
      } else if (recentContextTurns.length > 0) {
        // Restore short conversational continuity after a transient reconnect without re-greeting
        safeSend({
          clientContent: {
            turns: [
              {
                role: 'user',
                parts: [
                  {
                    text: `[Brief connection blip recovered. Recent call context:\n${recentContextTurns.join('\n')}\nContinue listening quietly until the user speaks.]`,
                  },
                ],
              },
            ],
            turnComplete: false,
          },
        });
      }
      return;
    }

    if (msg.toolCallCancellation?.ids && Array.isArray(msg.toolCallCancellation.ids)) {
      let matchedActiveCall = false;
      for (const rawId of msg.toolCallCancellation.ids) {
        if (rawId) {
          const sid = String(rawId);
          cancelledToolIds.add(sid);
          if (activeToolCallIds.has(sid)) {
            matchedActiveCall = true;
          }
        }
      }
      // Only abort active phone automation if Gemini explicitly cancelled a call we are running
      if (matchedActiveCall) {
        cancelActivePhoneAutomation('internal');
      }
      return;
    }

    if (msg.toolCall?.functionCalls && Array.isArray(msg.toolCall.functionCalls)) {
      // Flush any accumulated user utterance so prior words never bleed into subsequent turns
      if (userAccum.trim()) {
        pushRecentTurn('User', userAccum);
        params.callbacks.onTranscriptDelta(currentUserTurnId, 'user', userAccum, true);
        userAccum = '';
        currentUserTurnId = `u_${Date.now()}`;
      }

      const calls = msg.toolCall.functionCalls as Array<Record<string, any>>;
      const callSocketGen = msgSocketGen;
      // Snapshot epoch BEFORE enqueueing so Orb-Stop during an earlier call aborts queued calls cleanly
      const batchEpoch = getAutomationEpochSnapshot();
      for (const c of calls) {
        if (c.id) activeToolCallIds.add(String(c.id));
      }

      toolChain = toolChain
        .then(async () => {
          if (closed || callSocketGen !== socketGen) return;
          emitAgentState('thinking');
          const functionResponses: Array<Record<string, unknown>> = [];

          try {
            for (const call of calls) {
              const name = String(call.name || '');
              const id = call.id ? String(call.id) : undefined;
              const args = (call.args || {}) as Record<string, unknown>;

              if (id && cancelledToolIds.has(id)) {
                cancelledToolIds.delete(id);
                activeToolCallIds.delete(id);
                continue;
              }

              if (name === 'end_call') {
                endingCallPending = true;
                functionResponses.push({
                  ...(id ? { id } : {}),
                  name,
                  response: { ok: true, ending: true },
                });
                if (id) activeToolCallIds.delete(id);
                if (!hangupTimer) {
                  hangupTimer = setTimeout(() => {
                    finishCallNow();
                  }, 5500);
                }
                continue;
              }

              let result: Record<string, unknown>;
              try {
                result = await executeLocalTool(name, args, null, {
                  signal: params.signal,
                  epoch: batchEpoch,
                });
              } catch (err) {
                result = { ok: false, error: formatSafeError(err, 'Tool execution error') };
              }

              if (id) activeToolCallIds.delete(id);
              if (closed || callSocketGen !== socketGen) return;

              if (id && cancelledToolIds.has(id)) {
                cancelledToolIds.delete(id);
                continue;
              }

              functionResponses.push({
                ...(id ? { id } : {}),
                name,
                response: result,
              });
            }
          } finally {
            for (const c of calls) {
              if (c.id) activeToolCallIds.delete(String(c.id));
            }
          }

          if (!closed && callSocketGen === socketGen && functionResponses.length > 0) {
            safeSend({ toolResponse: { functionResponses } });
          }
        })
        .catch(() => {
          // Ensure unresponded calls never leave Gemini Live stalled waiting for toolResponse
          if (!closed && callSocketGen === socketGen) {
            const fallbackResponses = calls
              .filter((c) => !c.id || !cancelledToolIds.has(String(c.id)))
              .map((c) => ({
                ...(c.id ? { id: String(c.id) } : {}),
                name: String(c.name || ''),
                response: { ok: false, error: 'Unexpected local tool failure.' },
              }));
            if (fallbackResponses.length > 0) {
              safeSend({ toolResponse: { functionResponses: fallbackResponses } });
            }
          }
        });
      return;
    }

    const sc = msg.serverContent;
    if (!sc) return;

    if (sc.interrupted) {
      directAudioBridge.clearPlayback();
      if (speakingFallbackTimer) {
        clearTimeout(speakingFallbackTimer);
        speakingFallbackTimer = null;
      }
      playbackDraining = false;
      serverTurnComplete = true;
      emitAgentState('listening');
      params.callbacks.onAudioLevel(0.12);
      if (agentAccum.trim()) {
        pushRecentTurn('Kallie', agentAccum);
        params.callbacks.onTranscriptDelta(currentAgentTurnId, 'kallie', agentAccum, true);
        agentAccum = '';
        currentAgentTurnId = `a_${Date.now()}`;
      }
    }

    if (sc.inputTranscription?.text) {
      userAccum += sc.inputTranscription.text;
      tryResolveConfirmationFromTranscript(userAccum, false);
      params.callbacks.onTranscriptDelta(currentUserTurnId, 'user', userAccum, false);
    }

    if (sc.outputTranscription?.text) {
      agentAccum += sc.outputTranscription.text;
      params.callbacks.onTranscriptDelta(currentAgentTurnId, 'kallie', agentAccum, false);
    }

    if (sc._nativeAudioPlayed) {
      if (userAccum.trim()) {
        pushRecentTurn('User', userAccum);
        tryResolveConfirmationFromTranscript(userAccum, true);
        params.callbacks.onTranscriptDelta(currentUserTurnId, 'user', userAccum, true);
        userAccum = '';
        currentUserTurnId = `u_${Date.now()}`;
      }
      serverTurnComplete = false;
      playbackDraining = true;
      emitAgentState('speaking');
      resetSpeakingFallback();
    }

    const parts = sc.modelTurn?.parts;
    if (Array.isArray(parts)) {
      for (const part of parts) {
        const audioData = part.inlineData?.data;
        if (typeof audioData === 'string' && audioData.length > 0) {
          if (userAccum.trim()) {
            pushRecentTurn('User', userAccum);
            tryResolveConfirmationFromTranscript(userAccum, true);
            params.callbacks.onTranscriptDelta(currentUserTurnId, 'user', userAccum, true);
            userAccum = '';
            currentUserTurnId = `u_${Date.now()}`;
          }
          serverTurnComplete = false;
          playbackDraining = true;
          directAudioBridge.playPcmChunk(audioData);
          emitAgentState('speaking');
          resetSpeakingFallback();
        }
      }
    }

    if (sc.turnComplete) {
      serverTurnComplete = true;
      if (userAccum.trim()) {
        pushRecentTurn('User', userAccum);
        tryResolveConfirmationFromTranscript(userAccum, true);
        params.callbacks.onTranscriptDelta(currentUserTurnId, 'user', userAccum, true);
        userAccum = '';
        currentUserTurnId = `u_${Date.now()}`;
      }
      if (agentAccum.trim()) {
        pushRecentTurn('Kallie', agentAccum);
        params.callbacks.onTranscriptDelta(currentAgentTurnId, 'kallie', agentAccum, true);
        agentAccum = '';
        currentAgentTurnId = `a_${Date.now()}`;
      }
      markListeningIfDone();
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
    setupComplete = false;
    serverTurnComplete = true;
    playbackDraining = false;
    cancelledToolIds.clear();
    directAudioBridge.setUplinkStreaming(false);
    if (everReady) {
      directAudioBridge.clearPlayback();
    }
    socketGen += 1;
    const currentGen = socketGen;

    const sendSetupPayload = () => {
      const modelName = params.model?.startsWith('models/')
        ? params.model
        : params.model
          ? `models/${params.model}`
          : DEFAULT_GEMINI_LIVE_MODEL;

      const supportsThinkingConfig = /2\.5|3\./.test(modelName);
      const generationConfig: Record<string, unknown> = {
        responseModalities: ['AUDIO'],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: {
              voiceName: resolveGeminiVoiceName(params.voiceName),
            },
          },
        },
        ...(includeThinkingZero && supportsThinkingConfig
          ? {
              thinkingConfig: {
                thinkingBudget: 0,
              },
            }
          : {}),
      };

      safeSend({
        setup: {
          model: modelName,
          generationConfig,
          ...(includeContextCompression
            ? {
                contextWindowCompression: {
                  triggerTokens: '6144',
                  slidingWindow: {
                    targetTokens: '3072',
                  },
                },
              }
            : {}),
          systemInstruction: {
            parts: [{ text: systemInstruction }],
          },
          realtimeInputConfig: {
            automaticActivityDetection: getGeminiVadConfig(
              getVoiceSettings().listeningSpeed,
            ),
          },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          tools: [
            {
              functionDeclarations: localTools.map((t) => ({
                name: t.name,
                description: t.description,
                parameters: t.parameters,
              })),
            },
          ],
        },
      });
    };

    const handleSocketClose = (code: number, reason: string) => {
      if (closed || currentGen !== socketGen) return;
      if (setupTimeoutTimer) {
        clearTimeout(setupTimeoutTimer);
        setupTimeoutTimer = null;
      }
      directAudioBridge.setUplinkStreaming(false);

      if (!everReady) {
        // Self-healing schema fallback: if Gemini Live rejects thinkingConfig or contextWindowCompression
        // before setupComplete (e.g. 1007 Invalid JSON payload), disable that optional field and retry immediately.
        const looksLikeSetupSchemaReject =
          !setupComplete &&
          (code === 1007 || /thinking|compression|invalid|unknown name|unsupported/i.test(reason));
        if (looksLikeSetupSchemaReject && includeThinkingZero) {
          includeThinkingZero = false;
          reconnectTimer = setTimeout(() => {
            if (!closed) connectSocket();
          }, 150);
          return;
        }
        if (looksLikeSetupSchemaReject && includeContextCompression) {
          includeContextCompression = false;
          reconnectTimer = setTimeout(() => {
            if (!closed) connectSocket();
          }, 150);
          return;
        }

        const isTransientClose = code !== 1008 && code !== 4003;
        if (isTransientClose && initialConnectAttempts + 1 < MAX_INITIAL_CONNECT_ATTEMPTS) {
          initialConnectAttempts += 1;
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
            'Unable to connect to Gemini Live. Verify your Gemini API key and internet connection.',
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

      const sid = `gem_${Date.now()}_${currentGen}`;
      nativeSocketSessionId = sid;
      nativeSocketOpen = false;

      unsubNativeOpen = directAudioBridge.onRealtimeOpen(({ sessionId }) => {
        if (closed || sessionId !== sid || currentGen !== socketGen) return;
        nativeSocketOpen = true;
        sendSetupPayload();
      });
      unsubNativeMsg = directAudioBridge.onRealtimeMessage(({ sessionId, data }) => {
        if (closed || sessionId !== sid || currentGen !== socketGen) return;
        try {
          void handleParsedMessage(JSON.parse(data), currentGen);
        } catch {
          // Ignore malformed frame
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
        if (closed || currentGen !== socketGen || setupComplete) return;
        directAudioBridge.closeRealtimeSocket(sid);
      }, SETUP_TIMEOUT_MS);

      directAudioBridge.connectRealtimeSocket(sid, 'gemini', wsUrl);
      return;
    }

    const socket = new WebSocket(wsUrl);
    ws = socket;

    setupTimeoutTimer = setTimeout(() => {
      if (closed || currentGen !== socketGen || setupComplete) return;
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
      sendSetupPayload();
    };

    socket.onmessage = (event) => {
      if (closed || ws !== socket || currentGen !== socketGen) return;
      try {
        if (typeof event.data === 'string') {
          void handleParsedMessage(JSON.parse(event.data), currentGen);
        } else if (event.data instanceof ArrayBuffer) {
          const text =
            typeof TextDecoder !== 'undefined'
              ? new TextDecoder().decode(new Uint8Array(event.data))
              : String.fromCharCode(...Array.from(new Uint8Array(event.data)));
          void handleParsedMessage(JSON.parse(text), currentGen);
        }
      } catch {
        // Ignore malformed frame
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
    inputSampleRate: 16000,
    outputSampleRate: 24000,
    speakerphone: params.speakerphone !== false,
  });

  try {
    await audioStartPromise;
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
        clientContent: {
          turns: [{ role: 'user', parts: [{ text: trimmed }] }],
          turnComplete: true,
        },
      });
    },
    setMuted(nextMuted: boolean) {
      directAudioBridge.setMuted(nextMuted);
      confirmController.setMuted(nextMuted);
    },
    setSpeakerphone(enabled: boolean) {
      directAudioBridge.setSpeakerphone(enabled);
    },
    close: cleanup,
  };
}
