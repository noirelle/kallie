import { AppState, AppStateStatus, Platform } from 'react-native';
import { NETWORK_PROBE_CONFIG } from './probeConfig';

export type NetworkQuality = 'connected' | 'weak' | 'disconnected';

export interface NetworkQualitySnapshot {
  quality: NetworkQuality;
  rttMs: number | null;
  lastCheckedAt: number | null;
}

type NetworkListener = (snapshot: NetworkQualitySnapshot) => void;

const PROBE_URL = NETWORK_PROBE_CONFIG.probeUrl;
const PROBE_TIMEOUT_MS = NETWORK_PROBE_CONFIG.timeoutMs;
const HEALTHY_INTERVAL_MS = NETWORK_PROBE_CONFIG.healthyIntervalMs;
const WEAK_INTERVAL_MS = NETWORK_PROBE_CONFIG.weakIntervalMs;
const OFFLINE_INTERVAL_MS = NETWORK_PROBE_CONFIG.offlineIntervalMs;
const WEAK_RTT_THRESHOLD_MS = NETWORK_PROBE_CONFIG.weakRttThresholdMs;
const RECOVER_HEALTHY_RTT_MS = NETWORK_PROBE_CONFIG.recoverHealthyRttMs;
const UNSTABLE_JITTER_MS = NETWORK_PROBE_CONFIG.unstableJitterMs;
const MIN_PROBE_GAP_MS = NETWORK_PROBE_CONFIG.minProbeGapMs;

/**
 * Centralized real-time internet connection quality monitor (zero native deps,
 * works identically across Android, iOS, and Web via instant OTA).
 *
 * Detection strategy:
 * - Instant OS socket drop/reconnect events from Direct Voice WebSockets (Gemini Live /
 *   OpenAI Realtime) trigger immediate reachability probes (~5–30ms fail when offline),
 *   including while minimized during an active call.
 * - While a Direct Voice WebSocket is actively healthy, redundant 4s HTTP polling pauses
 *   to reduce radio/CPU churn, resuming immediately on transport degradation or idle.
 */
class NetworkMonitor {
  private snapshot: NetworkQualitySnapshot = {
    quality:
      Platform.OS === 'web' && typeof navigator !== 'undefined' && navigator.onLine === false
        ? 'disconnected'
        : 'connected',
    rttMs: null,
    lastCheckedAt: null,
  };

  private listeners = new Set<NetworkListener>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private appStateSub: { remove: () => void } | null = null;
  private webListenersBound = false;
  private inFlight: Promise<NetworkQualitySnapshot> | null = null;
  private isForeground = AppState.currentState === 'active';
  private activeVoiceTransport = false;
  private started = false;
  private lastProbeStartedAt = 0;

  // Rolling stability counters for hysteresis (prevents rapid color flicker)
  private consecutiveTimeouts = 0;
  private consecutiveHealthy = 0;
  private lastSuccessRttMs: number | null = null;

  getSnapshot(): NetworkQualitySnapshot {
    return this.snapshot;
  }

  subscribe(listener: NetworkListener): () => void {
    this.listeners.add(listener);
    if (!this.started) {
      this.start();
    }
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        this.stop();
      }
    };
  }

  private emit(next: NetworkQualitySnapshot): void {
    const qualityChanged = next.quality !== this.snapshot.quality;
    this.snapshot = next;
    // Only notify UI subscribers when connection quality actually transitions
    // (connected <-> weak <-> disconnected). Prevents idle RTT jitter from
    // triggering full-tree React re-renders in ActiveCallProvider.
    if (!qualityChanged) {
      return;
    }

    this.listeners.forEach((listener) => {
      try {
        listener(this.snapshot);
      } catch {
        // Isolate subscriber errors
      }
    });
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.isForeground = Platform.OS === 'web' ? true : AppState.currentState === 'active';

    if (Platform.OS !== 'web') {
      this.appStateSub = AppState.addEventListener('change', this.handleAppStateChange);
    } else if (typeof window !== 'undefined' && !this.webListenersBound) {
      window.addEventListener('offline', this.handleWebOffline);
      window.addEventListener('online', this.handleWebOnline);
      this.webListenersBound = true;
    }

    if (this.isForeground) {
      void this.probeNow(true);
    }
  }

  stop(): void {
    this.started = false;
    this.clearTimer();
    this.appStateSub?.remove();
    this.appStateSub = null;
    if (Platform.OS === 'web' && typeof window !== 'undefined' && this.webListenersBound) {
      window.removeEventListener('offline', this.handleWebOffline);
      window.removeEventListener('online', this.handleWebOnline);
      this.webListenersBound = false;
    }
  }

  /**
   * Tracks whether a Direct Voice WebSocket transport is currently connected so we can
   * pause redundant 4s HTTP polling while healthy and still accept transport signals
   * while the app is minimized during an active call.
   */
  setActiveVoiceTransport(active: boolean): void {
    if (this.activeVoiceTransport === active) return;
    this.activeVoiceTransport = active;
    if (active && this.snapshot.quality === 'connected') {
      this.clearTimer();
    } else if (!active && this.started && this.isForeground && !this.timer && !this.inFlight) {
      this.scheduleNext();
    }
  }

  /**
   * Called by Direct Voice WebSocket transports (Gemini Live / OpenAI Realtime)
   * when a socket error, reconnect, or recovery happens so Aura reacts immediately
   * (<200ms), even when minimized in the background during an active call.
   */
  notifyTransportEvent(kind: 'dropped' | 'weak' | 'connected'): void {
    if (!this.started) return;
    if (!this.isForeground && !this.activeVoiceTransport) return;
    if (kind === 'dropped') {
      void this.probeNow(true);
    } else if (kind === 'weak') {
      if (this.snapshot.quality === 'connected') {
        this.consecutiveHealthy = 0;
        this.emit({
          quality: 'weak',
          rttMs: this.snapshot.rttMs,
          lastCheckedAt: Date.now(),
        });
      }
      void this.probeNow(false);
    } else if (kind === 'connected') {
      if (this.snapshot.quality !== 'connected') {
        this.consecutiveTimeouts = 0;
        this.consecutiveHealthy = 2;
        this.emit({
          quality: 'connected',
          rttMs: this.snapshot.rttMs,
          lastCheckedAt: Date.now(),
        });
      }
      if (this.activeVoiceTransport) {
        this.clearTimer();
      }
    }
  }

  async probeNow(force = false): Promise<NetworkQualitySnapshot> {
    if (this.inFlight) {
      return this.inFlight;
    }
    const now = Date.now();
    if (!force && now - this.lastProbeStartedAt < MIN_PROBE_GAP_MS) {
      return this.snapshot;
    }
    this.lastProbeStartedAt = now;
    this.clearTimer();

    this.inFlight = this.executeProbe().finally(() => {
      this.inFlight = null;
      const shouldPoll =
        this.started &&
        (this.isForeground || (this.activeVoiceTransport && this.snapshot.quality !== 'connected')) &&
        !(this.activeVoiceTransport && this.snapshot.quality === 'connected');
      if (shouldPoll) {
        this.scheduleNext();
      }
    });
    return this.inFlight;
  }

  private handleAppStateChange = (nextState: AppStateStatus): void => {
    const active = nextState === 'active';
    this.isForeground = active;
    if (active) {
      void this.probeNow(true);
    } else {
      this.clearTimer();
    }
  };

  private handleWebOffline = (): void => {
    this.consecutiveTimeouts = 2;
    this.consecutiveHealthy = 0;
    this.emit({
      quality: 'disconnected',
      rttMs: null,
      lastCheckedAt: Date.now(),
    });
  };

  private handleWebOnline = (): void => {
    void this.probeNow(true);
  };

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private scheduleNext(): void {
    this.clearTimer();
    const delayMs =
      this.snapshot.quality === 'disconnected'
        ? OFFLINE_INTERVAL_MS
        : this.snapshot.quality === 'weak'
          ? WEAK_INTERVAL_MS
          : HEALTHY_INTERVAL_MS;
    this.timer = setTimeout(() => {
      if (this.started && this.isForeground) {
        void this.probeNow(false);
      }
    }, delayMs);
  }

  private async executeProbe(): Promise<NetworkQualitySnapshot> {
    if (Platform.OS === 'web' && typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.consecutiveTimeouts = 2;
      this.consecutiveHealthy = 0;
      this.emit({ quality: 'disconnected', rttMs: null, lastCheckedAt: Date.now() });
      return this.snapshot;
    }

    const controller = new AbortController();
    let timedOut = false;
    const timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, PROBE_TIMEOUT_MS);

    const startedAt = Date.now();
    try {
      const response = await fetch(`${PROBE_URL}?t=${startedAt}`, {
        method: 'GET',
        cache: 'no-store',
        signal: controller.signal,
      });
      clearTimeout(timeoutId);

      const rttMs = Math.max(1, Date.now() - startedAt);
      if (!response.ok && response.status !== 204) {
        // Captive portal or upstream error while link exists -> treat as weak/unstable
        this.consecutiveHealthy = 0;
        this.emit({ quality: 'weak', rttMs, lastCheckedAt: Date.now() });
        return this.snapshot;
      }

      const prevRtt = this.lastSuccessRttMs;
      this.lastSuccessRttMs = rttMs;
      const jitterMs = prevRtt !== null ? Math.abs(rttMs - prevRtt) : 0;
      const wasDisconnected = this.snapshot.quality === 'disconnected';
      this.consecutiveTimeouts = 0;

      const isSlowOrJittery =
        rttMs >= WEAK_RTT_THRESHOLD_MS ||
        (jitterMs >= UNSTABLE_JITTER_MS && rttMs >= 350);

      if (isSlowOrJittery) {
        this.consecutiveHealthy = 0;
        this.emit({ quality: 'weak', rttMs, lastCheckedAt: Date.now() });
      } else {
        this.consecutiveHealthy += 1;
        // Recover immediately from offline; require 2 clean probes to clear 'weak'
        if (
          wasDisconnected ||
          this.snapshot.quality === 'connected' ||
          (rttMs < RECOVER_HEALTHY_RTT_MS && this.consecutiveHealthy >= 2)
        ) {
          this.emit({ quality: 'connected', rttMs, lastCheckedAt: Date.now() });
        } else {
          this.emit({ quality: 'weak', rttMs, lastCheckedAt: Date.now() });
        }
      }
      return this.snapshot;
    } catch {
      clearTimeout(timeoutId);
      this.consecutiveHealthy = 0;
      this.lastSuccessRttMs = null;

      if (timedOut) {
        // 1st timeout -> weak/unstable (yellow); 2 consecutive timeouts -> disconnected (red)
        this.consecutiveTimeouts += 1;
        const nextQuality: NetworkQuality =
          this.consecutiveTimeouts >= 2 ? 'disconnected' : 'weak';
        this.emit({
          quality: nextQuality,
          rttMs: null,
          lastCheckedAt: Date.now(),
        });
      } else {
        // Immediate OS network error (Wi-Fi / Mobile Data turned off, DNS unreachable) -> RED immediately
        this.consecutiveTimeouts = 2;
        this.emit({
          quality: 'disconnected',
          rttMs: null,
          lastCheckedAt: Date.now(),
        });
      }
      return this.snapshot;
    }
  }
}

export const networkMonitor = new NetworkMonitor();
