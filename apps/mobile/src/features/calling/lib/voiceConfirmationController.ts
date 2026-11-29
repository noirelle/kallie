import {
  buildSpokenConfirmationPrompt,
  getPendingConfirmationInfo,
  isConfirmationPending,
  registerVoiceConfirmationHandler,
  subscribeConfirmationState,
  tryResolveConfirmationFromTranscript,
} from '../../phoneControl/lib/safetyStore';
import { directAudioBridge } from './directAudioBridge';
import {
  getAndroidSpeechOptions,
  resolveWithAlternatives,
} from './voiceRecognitionConfig';
import { getVoiceSettings } from './voiceSettingsStore';

export interface VoiceConfirmationController {
  isActive: () => boolean;
  setMuted: (muted: boolean) => void;
  dispose: () => void;
}

/**
 * Shared local Android TTS + STT confirmation bridge for Gemini Live and OpenAI Realtime.
 *
 * - For Tier-2 actions (Send/Post/Reply): no Confirm Card popup is shown during a voice call;
 *   Kallie speaks a brief prompt ("Send to John: ... Say yes or cancel.") and opens local
 *   SpeechRecognizer after a short echo guard so you can reply hands-free.
 * - For Tier-3 actions (Pay/Transfer/Delete/Permissions): the tap-only Confirm Card is shown
 *   and local STT listens only for spoken cancel ("Cancel"/"Huwag") — voice approval is blocked.
 */
export function createVoiceConfirmationController(options?: {
  onPendingChange?: (pending: boolean) => void;
}): VoiceConfirmationController {
  let disposed = false;
  let muted = false;
  let active = false;
  let sttTimer: ReturnType<typeof setTimeout> | null = null;
  let promptFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  let activePromptUttId: string | null = null;

  const speechReady = directAudioBridge.isSpeechAndTtsAvailable();
  if (speechReady) {
    directAudioBridge.prewarmTts();
  }
  const unregisterVoiceConfirm = speechReady ? registerVoiceConfirmationHandler() : () => {};

  const clearTimers = () => {
    if (sttTimer) {
      clearTimeout(sttTimer);
      sttTimer = null;
    }
    if (promptFallbackTimer) {
      clearTimeout(promptFallbackTimer);
      promptFallbackTimer = null;
    }
  };

  const scheduleLocalStt = (delayMs = 180) => {
    if (sttTimer) {
      clearTimeout(sttTimer);
      sttTimer = null;
    }
    if (disposed || muted || !active || !speechReady) {
      return;
    }
    sttTimer = setTimeout(() => {
      if (disposed || muted || !active || !isConfirmationPending()) return;
      const listenOpts = getAndroidSpeechOptions({
        speed: 'snappy',
        languageMode: getVoiceSettings().languageMode,
      });
      void directAudioBridge.startSpeechListeningWithOptions(listenOpts).catch(() => {
        if (!disposed && !muted && active && isConfirmationPending()) {
          scheduleLocalStt(380);
        }
      });
    }, delayMs);
  };

  const unsubTtsDone = directAudioBridge.onTtsDone(({ utteranceId }) => {
    if (disposed || !activePromptUttId || utteranceId !== activePromptUttId) return;
    activePromptUttId = null;
    if (promptFallbackTimer) {
      clearTimeout(promptFallbackTimer);
      promptFallbackTimer = null;
    }
    if (active && isConfirmationPending()) {
      // 260ms post-TTS echo guard so STT doesn't hear trailing speaker reverb
      scheduleLocalStt(260);
    }
  });

  const unsubConfirmState = subscribeConfirmationState((pending) => {
    if (disposed) return;
    active = pending;
    options?.onPendingChange?.(pending);
    clearTimers();

    if (pending) {
      // Pause AudioRecord cleanly so Android SpeechRecognizer gets clean mic access
      directAudioBridge.setCapturePausedForStt(true);
      directAudioBridge.clearPlayback();

      const info = getPendingConfirmationInfo();
      if (info?.voiceOnly && speechReady) {
        const prompt = buildSpokenConfirmationPrompt(info);
        const uttId = `confirm_prompt_${Date.now()}`;
        activePromptUttId = uttId;
        promptFallbackTimer = setTimeout(() => {
          if (activePromptUttId === uttId) {
            activePromptUttId = null;
            if (active && isConfirmationPending()) {
              scheduleLocalStt(160);
            }
          }
        }, 4500);
        void directAudioBridge
          .speakText(prompt, uttId, true)
          .then((queued) => {
            if (!queued && activePromptUttId === uttId) {
              activePromptUttId = null;
              clearTimers();
              scheduleLocalStt(160);
            }
          })
          .catch(() => {
            if (activePromptUttId === uttId) {
              activePromptUttId = null;
              clearTimers();
              scheduleLocalStt(160);
            }
          });
      } else {
        scheduleLocalStt(180);
      }
    } else {
      if (activePromptUttId) {
        activePromptUttId = null;
        directAudioBridge.stopSpeaking();
      }
      directAudioBridge.stopSpeechListening();
      directAudioBridge.setCapturePausedForStt(false);
    }
  });

  const unsubPartial = directAudioBridge.onSpeechPartial(({ text }) => {
    if (disposed || !active || !isConfirmationPending()) return;
    if (text.trim()) {
      tryResolveConfirmationFromTranscript(text, false);
    }
  });

  const unsubResult = directAudioBridge.onSpeechResult(({ text, alternatives }) => {
    if (disposed || !active || !isConfirmationPending()) return;
    if (
      resolveWithAlternatives(text, alternatives, (candidate) =>
        tryResolveConfirmationFromTranscript(candidate, true),
      )
    ) {
      return;
    }
    if (isConfirmationPending()) {
      scheduleLocalStt(200);
    }
  });

  const unsubError = directAudioBridge.onSpeechError(() => {
    if (disposed || !active || !isConfirmationPending()) return;
    scheduleLocalStt(380);
  });

  return {
    isActive: () => active,
    setMuted(nextMuted: boolean) {
      muted = nextMuted;
      if (muted) {
        if (sttTimer) {
          clearTimeout(sttTimer);
          sttTimer = null;
        }
        directAudioBridge.stopSpeechListening();
      } else if (active && isConfirmationPending() && !activePromptUttId) {
        scheduleLocalStt(160);
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      const wasActive = active;
      active = false;
      clearTimers();
      unregisterVoiceConfirm();
      unsubConfirmState();
      unsubTtsDone();
      unsubPartial();
      unsubResult();
      unsubError();
      if (activePromptUttId) {
        activePromptUttId = null;
        directAudioBridge.stopSpeaking();
      }
      directAudioBridge.stopSpeechListening();
      if (wasActive) {
        directAudioBridge.setCapturePausedForStt(false);
      }
    },
  };
}
