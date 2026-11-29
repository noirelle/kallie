const githubRepo = (process.env.NEXT_PUBLIC_GITHUB_REPO || 'noirelle/kallie').replace(/^\/+|\/+$/g, '');
const repoUrl = `https://github.com/${githubRepo}`;
const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL || 'https://kallie.app').replace(/\/+$/, '');

export const siteConfig = {
  name: 'Kallie',
  siteUrl,
  title: 'Kallie — Local-First AI Companion for Android',
  description:
    'Kallie is a private, local-first AI companion for Android with PC QR bridge pairing, 1-tap OpenRouter connect, on-device SQLite memory, and serverless direct real-time voice.',
  githubRepo,
  repoUrl,
  releasesUrl: `${repoUrl}/releases`,
  latestReleaseUrl: `${repoUrl}/releases/latest`,
  ogImagePath: '/opengraph-image-bg.png',
} as const;
