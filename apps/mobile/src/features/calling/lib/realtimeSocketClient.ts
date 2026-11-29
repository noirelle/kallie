import { VOICE_REALTIME_CONFIG } from '../../ai/lib/providerConfig';
import { directAudioBridge } from './directAudioBridge';

export interface RealtimeTransportState {
  closed: boolean;
  useNativeTransport: boolean;
  nativeSocketSessionId: string | null;
  nativeSocketOpen: boolean;
  ws: WebSocket | null;
}

/**
 * Safely serializes and transmits a JSON control payload over either the native OkHttp
 * realtime bridge or React Native's JS WebSocket.
 */
export function sendRealtimePayload(
  state: RealtimeTransportState,
  payload: Record<string, unknown>,
): boolean {
  if (state.closed) return false;
  if (state.useNativeTransport) {
    if (!state.nativeSocketSessionId || !state.nativeSocketOpen) return false;
    try {
      directAudioBridge.sendRealtimeJson(state.nativeSocketSessionId, JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return false;
  try {
    state.ws.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

export function getReconnectBackoffMs(attemptIndex: number): number {
  const table = VOICE_REALTIME_CONFIG.reconnectBackoffMs;
  return table[Math.min(Math.max(0, attemptIndex), table.length - 1)];
}
