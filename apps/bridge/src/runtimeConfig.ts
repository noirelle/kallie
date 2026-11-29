import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function readPackageVersion(): string {
  try {
    const raw = fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw) as { version?: string };
    return parsed.version || '0.2.0';
  } catch {
    return '0.2.0';
  }
}

function normalizeOllamaBaseUrl(raw?: string): string {
  const trimmed = (raw || '').trim().replace(/\/+$/, '');
  if (!trimmed) return 'http://127.0.0.1:11434';
  return /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

export const bridgeRuntimeConfig = {
  serviceName: 'kallie-desktop-bridge',
  version: readPackageVersion(),
  defaultPort: Number(process.env.PORT || 4789) || 4789,
  defaultHost: process.env.HOST || '0.0.0.0',
  defaultPublicUrl: process.env.KALLIE_BRIDGE_URL || '',
  defaultConfigPath:
    process.env.KALLIE_BRIDGE_CONFIG || path.join(os.homedir(), '.kallie-bridge', 'config.json'),
  ollamaBaseUrl: normalizeOllamaBaseUrl(process.env.KALLIE_OLLAMA_URL || process.env.OLLAMA_HOST),
  maxBodyBytes: 2 * 1024 * 1024,
  cliProbeTimeoutMs: 3500,
  ollamaProbeTimeoutMs: 1500,
} as const;
