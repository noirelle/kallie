export type AgentVisualizerState =
  | 'idle'
  | 'disconnected'
  | 'connecting'
  | 'initializing'
  | 'listening'
  | 'thinking'
  | 'speaking';

export interface DirectVoiceCallbacks {
  onReady: () => void;
  onAgentState: (state: 'connecting' | 'listening' | 'thinking' | 'speaking') => void;
  onTranscriptDelta: (
    id: string,
    sender: 'user' | 'kallie',
    text: string,
    isFinal: boolean,
  ) => void;
  onAudioLevel: (level: number) => void;
  onEnded: (reason?: string) => void;
  onError: (message: string) => void;
}

export interface DirectVoiceHandle {
  sendText: (text: string) => void;
  setMuted: (muted: boolean) => void;
  setSpeakerphone: (enabled: boolean) => void;
  close: () => void;
}
