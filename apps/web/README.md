# Kallie Web

Static Next.js landing page for Kallie — the local-first AI companion for Android.

## Development

```bash
npm run dev:web
```

## Build & Verify

```bash
npm run build:web
npm --prefix apps/web run lint
```

## Configuration

Copy `.env.example` to `.env.local` if you need to override the GitHub repository used for Android APK download links (`NEXT_PUBLIC_GITHUB_REPO`).
