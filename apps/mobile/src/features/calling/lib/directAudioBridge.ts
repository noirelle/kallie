import { NativeEventEmitter, NativeModules, Platform } from 'react-native';

interface NativeDirectAudioModule {
  startSession: (
    inputSampleRate: number,
    outputSampleRate: number,
    speakerphone: boolean,
  ) => Promise<{
    aecEnabled: boolean;
    nsEnabled: boolean;
    dspEnabled?: boolean;
    rnnoiseEnabled?: boolean;
    usingExternalHeadset?: boolean;
    inputSampleRate: number;
    outputSampleRate: number;
  }>;
  playPcmChunk: (base64Pcm: string) => void;
  clearPlayback: () => void;
  setMuted: (isMuted: boolean) => void;
  setUplinkStreaming?: (enabled: boolean) => void;
  setCapturePausedForStt?: (paused: boolean) => void;
  setSpeakerphone: (enabled: boolean) => void;
  prepareVoiceAudioRoute?: (speakerphone: boolean) => void;
  releaseVoiceAudioRoute?: () => void;
  prewarmTts?: () => void;
  stopSession: () => Promise<boolean>;
  connectRealtimeSocket?: (
    sessionId: string,
    protocol: string,
    url: string,
    headers: Record<string, string> | null,
  ) => void;
  sendRealtimeJson?: (sessionId: string, json: string) => void;
  closeRealtimeSocket?: (sessionId: string | null) => void;
  getClipboardText?: () => Promise<string>;
  startSpeechListening?: (localeTag: string) => Promise<boolean>;
  startSpeechListeningWithOptions?: (
    localeTag: string,
    languageMode: string,
    silenceMs: number,
    preferOnDevice: boolean,
    biasingStrings: string[],
  ) => Promise<boolean>;
  stopSpeechListening?: () => void;
  speakText?: (text: string, utteranceId: string, flush: boolean) => Promise<boolean>;
  stopSpeaking?: () => void;
}

const nativeMod =
  Platform.OS === 'android'
    ? (NativeModules.KallieDirectAudio as NativeDirectAudioModule | undefined)
    : undefined;

const emitter = nativeMod ? new NativeEventEmitter(nativeMod as never) : null;

export const directAudioBridge = {
  isAvailable(): boolean {
    return Boolean(nativeMod);
  },

  isSpeechAndTtsAvailable(): boolean {
    return Boolean(
      nativeMod &&
        typeof nativeMod.startSpeechListening === 'function' &&
        typeof nativeMod.speakText === 'function',
    );
  },

  isNativeRealtimeAvailable(): boolean {
    return Boolean(
      nativeMod &&
        typeof nativeMod.connectRealtimeSocket === 'function' &&
        typeof nativeMod.sendRealtimeJson === 'function' &&
        typeof nativeMod.closeRealtimeSocket === 'function',
    );
  },

  connectRealtimeSocket(
    sessionId: string,
    protocol: 'gemini' | 'openai',
    url: string,
    headers?: Record<string, string>,
  ): void {
    nativeMod?.connectRealtimeSocket?.(sessionId, protocol, url, headers ?? null);
  },

  sendRealtimeJson(sessionId: string, json: string): void {
    nativeMod?.sendRealtimeJson?.(sessionId, json);
  },

  closeRealtimeSocket(sessionId?: string): void {
    nativeMod?.closeRealtimeSocket?.(sessionId ?? null);
  },

  async start(options: {
    inputSampleRate: 16000 | 24000;
    outputSampleRate: 16000 | 24000;
    speakerphone?: boolean;
  }) {
    if (!nativeMod) {
      throw new Error(
        'Direct Android audio module not installed. Install the v0.2.0 serverless APK to use direct voice.',
      );
    }
    return nativeMod.startSession(
      options.inputSampleRate,
      options.outputSampleRate,
      options.speakerphone !== false,
    );
  },

  playPcmChunk(base64Pcm: string): void {
    nativeMod?.playPcmChunk(base64Pcm);
  },

  clearPlayback(): void {
    nativeMod?.clearPlayback();
  },

  setMuted(muted: boolean): void {
    nativeMod?.setMuted(muted);
  },

  setUplinkStreaming(enabled: boolean): void {
    nativeMod?.setUplinkStreaming?.(enabled);
  },

  setCapturePausedForStt(paused: boolean): void {
    nativeMod?.setCapturePausedForStt?.(paused);
  },

  setSpeakerphone(enabled: boolean): void {
    nativeMod?.setSpeakerphone(enabled);
  },

  prepareVoiceAudioRoute(speakerphone = true): void {
    nativeMod?.prepareVoiceAudioRoute?.(speakerphone);
  },

  releaseVoiceAudioRoute(): void {
    nativeMod?.releaseVoiceAudioRoute?.();
  },

  prewarmTts(): void {
    nativeMod?.prewarmTts?.();
  },

  async stop(): Promise<void> {
    if (!nativeMod) return;
    await nativeMod.stopSession().catch(() => {});
  },

  async getClipboardText(): Promise<string> {
    if (!nativeMod?.getClipboardText) return '';
    try {
      const value = await nativeMod.getClipboardText();
      return typeof value === 'string' ? value : '';
    } catch {
      return '';
    }
  },

  async startSpeechListening(localeTag = 'en-PH'): Promise<boolean> {
    if (!nativeMod?.startSpeechListening) {
      throw new Error('Native Android speech recognition is not available in this build.');
    }
    return nativeMod.startSpeechListening(localeTag);
  },

  async startSpeechListeningWithOptions(options: {
    localeTag: string;
    languageMode?: string;
    silenceMs?: number;
    preferOnDevice?: boolean;
    biasingStrings?: string[];
  }): Promise<boolean> {
    if (nativeMod?.startSpeechListeningWithOptions) {
      return nativeMod.startSpeechListeningWithOptions(
        options.localeTag,
        options.languageMode || 'auto',
        options.silenceMs ?? 550,
        options.preferOnDevice !== false,
        options.biasingStrings || [],
      );
    }
    return this.startSpeechListening(options.localeTag);
  },

  stopSpeechListening(): void {
    nativeMod?.stopSpeechListening?.();
  },

  async speakText(text: string, utteranceId: string, flush = false): Promise<boolean> {
    if (!nativeMod?.speakText) return false;
    return nativeMod.speakText(text, utteranceId, flush);
  },

  stopSpeaking(): void {
    nativeMod?.stopSpeaking?.();
  },

  onAudioChunk(listener: (event: { pcmBase64: string; level: number }) => void): () => void {
    if (!emitter) return () => {};
    const sub = emitter.addListener('KallieAudioChunk', (raw) => {
      listener(raw as { pcmBase64: string; level: number });
    });
    return () => sub.remove();
  },

  onMicLevel(listener: (event: { level: number }) => void): () => void {
    if (!emitter) return () => {};
    const sub = emitter.addListener('KallieMicLevel', (raw) => {
      listener(raw as { level: number });
    });
    return () => sub.remove();
  },

  onRealtimeOpen(listener: (event: { sessionId: string }) => void): () => void {
    if (!emitter) return () => {};
    const sub = emitter.addListener('KallieRealtimeOpen', (raw) => {
      listener(raw as { sessionId: string });
    });
    return () => sub.remove();
  },

  onRealtimeMessage(listener: (event: { sessionId: string; data: string }) => void): () => void {
    if (!emitter) return () => {};
    const sub = emitter.addListener('KallieRealtimeMessage', (raw) => {
      listener(raw as { sessionId: string; data: string });
    });
    return () => sub.remove();
  },

  onRealtimeError(listener: (event: { sessionId: string; message: string }) => void): () => void {
    if (!emitter) return () => {};
    const sub = emitter.addListener('KallieRealtimeError', (raw) => {
      listener(raw as { sessionId: string; message: string });
    });
    return () => sub.remove();
  },

  onRealtimeClose(
    listener: (event: { sessionId: string; code: number; reason: string }) => void,
  ): () => void {
    if (!emitter) return () => {};
    const sub = emitter.addListener('KallieRealtimeClose', (raw) => {
      listener(raw as { sessionId: string; code: number; reason: string });
    });
    return () => sub.remove();
  },

  onPlaybackLevel(listener: (event: { level: number }) => void): () => void {
    if (!emitter) return () => {};
    const sub = emitter.addListener('KalliePlaybackLevel', (raw) => {
      listener(raw as { level: number });
    });
    return () => sub.remove();
  },

  onPlaybackIdle(listener: () => void): () => void {
    if (!emitter) return () => {};
    const sub = emitter.addListener('KalliePlaybackIdle', () => listener());
    return () => sub.remove();
  },

  onAudioState(listener: (event: { state: string }) => void): () => void {
    if (!emitter) return () => {};
    const sub = emitter.addListener('KallieAudioState', (raw) => {
      listener(raw as { state: string });
    });
    return () => sub.remove();
  },

  onSpeechPartial(listener: (event: { text: string }) => void): () => void {
    if (!emitter) return () => {};
    const sub = emitter.addListener('KallieSpeechPartial', (raw) => {
      listener(raw as { text: string });
    });
    return () => sub.remove();
  },

  onSpeechResult(
    listener: (event: { text: string; alternatives?: string[] }) => void,
  ): () => void {
    if (!emitter) return () => {};
    const sub = emitter.addListener('KallieSpeechResult', (raw) => {
      listener(raw as { text: string; alternatives?: string[] });
    });
    return () => sub.remove();
  },

  onSpeechRms(listener: (event: { level: number }) => void): () => void {
    if (!emitter) return () => {};
    const sub = emitter.addListener('KallieSpeechRms', (raw) => {
      listener(raw as { level: number });
    });
    return () => sub.remove();
  },

  onSpeechError(listener: (event: { code: number; message: string }) => void): () => void {
    if (!emitter) return () => {};
    const sub = emitter.addListener('KallieSpeechError', (raw) => {
      listener(raw as { code: number; message: string });
    });
    return () => sub.remove();
  },

  onTtsStart(listener: (event: { utteranceId: string }) => void): () => void {
    if (!emitter) return () => {};
    const sub = emitter.addListener('KallieTtsStart', (raw) => {
      listener(raw as { utteranceId: string });
    });
    return () => sub.remove();
  },

  onTtsDone(listener: (event: { utteranceId: string }) => void): () => void {
    if (!emitter) return () => {};
    const sub = emitter.addListener('KallieTtsDone', (raw) => {
      listener(raw as { utteranceId: string });
    });
    return () => sub.remove();
  },
};
