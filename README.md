<div align="center">
  <img src="./docs/assets/kallie-icon.png" alt="Kallie" width="84" />
  <h1>Kallie</h1>
  <p><strong>100% Serverless, Local-First AI Companion for Android — No Accounts, No Cloud Backend, ~12.3 MB Release APK.</strong></p>
  <p>
    <a href="https://kallie.nozorin.com"><img src="https://img.shields.io/badge/Website-kallie.nozorin.com-000000?style=for-the-badge" alt="Website" /></a>
    <a href="https://github.com/noirelle/kallie/releases/latest"><img src="https://img.shields.io/badge/Android_APK-Latest_Release-111111?style=for-the-badge" alt="Android APK" /></a>
    <a href="https://github.com/noirelle/kallie/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/noirelle/kallie/ci.yml?branch=main&style=for-the-badge&label=CI&color=111111" alt="CI Status" /></a>
  </p>
</div>

---

## Overview

Kallie is a standalone, local-first AI companion for Android. Install the APK, open it with zero sign-up, connect your preferred AI provider API key (stored strictly in Android Keystore), and immediately chat or talk in real time.

- **Zero Backend / \$0 Server Cost:** No EC2, no LiveKit server, no Supabase, no Firebase.
- **Direct Real-Time Voice:** Streams bidirectional PCM16 audio with native Android hardware `AcousticEchoCanceler` directly from your phone to **Google Gemini Live** or **OpenAI Realtime** over WebSocket.
- **Multi-Provider AI Chat & Tools:** Native SSE streaming and tool calling for **Google Gemini**, **OpenAI**, **Anthropic Claude**, and **Custom OpenAI-Compatible** endpoints (Ollama, OpenRouter, LM Studio, DeepSeek, Groq).
- **Local-First Storage & Hybrid Memory:** Conversations, reminders, settings, and long-term memories live on-device in SQLite (`kallie.db`, FTS5 + L2-normalized Float32 vector search) with portable JSON export/restore.
- **Offline Local Alarms:** Voice-created reminders schedule native Android `AlarmManager` alerts that work even offline.

---

## Architecture

```text
kallie/
├── apps/
│   ├── web/       # Pure static Next.js landing & APK download site (output: 'export', $0 static hosting)
│   ├── bridge/    # Local LAN/Tailscale OpenAI-compatible HTTP proxy (port 4789, QR pairing) for desktop AI CLIs
│   └── mobile/    # Expo React Native Android client (~12.3 MB release APK, SQLite, Android Keystore,
│                  # custom Kotlin PCM+AEC direct audio, AlarmManager & WorkManager calling plugins)
├── scripts/
│   ├── build/     # Parallel install, typecheck, lint, test, pre-push, check:all, and clean scripts
│   ├── mobile/    # Incremental Android build CLI (apk-fast, sync-native, release-local, test-native)
│   ├── dev/       # Concurrent local dev launcher (dev:all) and environment doctor
│   └── ci/        # Emulator verification, APK size budget check, and CD release orchestrator
└── .github/
    └── workflows/ # CI build/lint/tests, EAS OTA updates, Android APK GitHub Releases
```

---

## Local Development

```bash
npm run doctor                 # Verify Node, JDK 17, Android SDK, Gradle & Windows Defender setup
npm run install:all            # Parallel dependency install across web, bridge, mobile
npm run dev:all                # Run web + bridge + mobile Metro concurrently

# Fast verification & quality gates
npm run pre-push               # Lightweight parallel incremental typecheck + lint
npm run lint:all               # Standalone parallel lint & repo hygiene
npm run test:all               # Standalone parallel tests (mobile JS + Kotlin + bridge)
npm run check:all              # Full parallel verification (build + typecheck + lint + test)

# Android mobile client (incremental, seconds per rebuild)
npm run mobile:sync-native     # Sub-second sync of modified Kotlin/C++/XML plugin templates
npm run mobile:apk-fast        # Fast incremental debug APK build + install (no R8, no --clean)
npm run mobile:release-local   # Smart incremental ~12.3 MB arm64-v8a release APK (-- --clean for cold)
npm run mobile:test-native     # Run Android Kotlin JUnit tests

# CD Releases
npm run release -- patch --dry-run
npm run release:ota -- "Fix voice indicator"
```

---

## License

MIT
