import Constants from 'expo-constants';

interface ExpoExtraConfig {
  githubRepo?: string;
  dbName?: string;
  networkProbeUrl?: string;
}

const extra = (Constants.expoConfig?.extra || {}) as ExpoExtraConfig;

const DEFAULT_GITHUB_REPO = 'noirelle/kallie';
const DEFAULT_APP_SCHEME = 'kallie';
const DEFAULT_APP_ORIGIN = 'https://kallie.app';

export const appConfig = {
  appName: Constants.expoConfig?.name || 'Kallie',
  appScheme: typeof Constants.expoConfig?.scheme === 'string'
    ? Constants.expoConfig.scheme
    : DEFAULT_APP_SCHEME,
  appOrigin: process.env.EXPO_PUBLIC_APP_ORIGIN || DEFAULT_APP_ORIGIN,
  appVersion: Constants.expoConfig?.version || '0.2.0',
  githubRepo: process.env.EXPO_PUBLIC_GITHUB_REPO || extra.githubRepo || DEFAULT_GITHUB_REPO,
  dbName: process.env.EXPO_PUBLIC_DB_NAME || extra.dbName || 'kallie.db',
  networkProbeUrl:
    process.env.EXPO_PUBLIC_NETWORK_PROBE_URL ||
    extra.networkProbeUrl ||
    'https://clients3.google.com/generate_204',
} as const;
