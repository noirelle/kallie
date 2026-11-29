import { appConfig } from '../../../lib/appConfig';

export const NETWORK_PROBE_CONFIG = {
  probeUrl: appConfig.networkProbeUrl,
  timeoutMs: 2400,
  healthyIntervalMs: 4000,
  weakIntervalMs: 2000,
  offlineIntervalMs: 1500,
  weakRttThresholdMs: 750,
  recoverHealthyRttMs: 600,
  unstableJitterMs: 450,
  minProbeGapMs: 350,
} as const;
