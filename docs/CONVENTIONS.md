# Kallie Architecture & Naming Conventions

All human contributors and AI agents working in this repository **MUST** follow these standards. Keep code modular, practical, and free of unnecessary abstractions.

---

## 1. Repository Layout

- `apps/mobile/` — Expo / React Native local-first Android companion (`expo-router` routes in `app/`, domain code in `src/`, config plugins in `plugins/`).
- `apps/bridge/` — Local Node/TS desktop AI CLI bridge (`src/`, `test/`).
- `apps/web/` — Static Next.js landing page (`app/`, `components/`, `lib/`, `styles/`).
- `scripts/` — Unified monorepo automation (`build/`, `ci/`, `dev/`, `lib/`, `mobile/`).
- `docs/` — Project conventions and static documentation assets.

Inside `apps/mobile/src/`:
- `features/<domain>/` — Feature-scoped modules (`components/`, `hooks/`, `context/`, `lib/`).
- `components/` — Cross-feature UI primitives only (no feature-specific logic).
- `theme/` — Design tokens and palettes (`mono.ts`, `aura.ts`). Theme files must never import from `features/`.
- `lib/` — Cross-cutting infrastructure (`db/`, `storage/`, `appConfig.ts`, `cacheManager.ts`, `http.ts`, `id.ts`, `errors.ts`, `createStoreListeners.ts`).
- `types/` — Shared domain interfaces (strictly `camelCase`).
- `__tests__/` — Unit tests executed by `node --test`.

---

## 2. File & Folder Naming

### Core Rules
1. **Never repeat the parent folder name in the filename.**
   - Good: `features/settings/components/ProviderTab.tsx`, `BackupCard.tsx`
   - Bad: `features/settings/components/ProviderSettingsTab.tsx`, `SettingsBackupCard.tsx`
   - Good: `features/ai/lib/tools/schedule.ts`, `memory.ts`, `phone.ts`
   - Bad: `features/ai/lib/tools/scheduleTools.ts`, `memoryTools.ts`
   - Good: `features/ai/lib/providers/openai.ts`, `gemini.ts`, `messageFormatting.ts`
   - Bad: `features/ai/lib/providers/openaiProvider.ts`, `providerMessageFormatting.ts`
   - Good: `theme/mono.ts`, `theme/aura.ts`
   - Bad: `theme/monoTheme.ts`, `components/auraTheme.ts`
2. **Case by file role:**
   - React components: `PascalCase.tsx` (e.g., `ProviderTab.tsx`, `BackupCard.tsx`, `ThemeProvider.tsx`)
   - React hooks: `useCamelCase.ts` (e.g., `useAutoUpdate.ts`, `useNetworkQuality.ts`)
   - Logic, utilities, types, repos, stores: `camelCase.ts`
   - Expo Router / Next.js route files follow framework conventions (`_layout.tsx`, `index.tsx`, `[sessionId].tsx`, `layout.tsx`, `page.tsx`).
3. **Standardized short suffixes (mandatory for stateful/IO/config modules):**
   - `*Repo.ts` — SQLite / database table queries and persistence (e.g., `conversationRepo.ts`, `providerRepo.ts`, `historyRepo.ts`, `reminderRepo.ts`, `entryRepo.ts`, `toolPermissionRepo.ts`).
   - `*Store.ts` — Reactive in-memory or preference-backed state with subscriber listeners (e.g., `voiceSettingsStore.ts`, `audioLevelStore.ts`, `screenStateStore.ts`, `flagsStore.ts`, `preferencesStore.ts`, `cacheStore.ts`).
   - `*Client.ts` — Network, HTTP, WebSocket, or external bridge clients (e.g., `desktopClient.ts`, `geminiVoiceClient.ts`, `openaiVoiceClient.ts`, `universalVoiceClient.ts`, `realtimeSocketClient.ts`, `openRouterClient.ts`).
   - `*Config.ts` — Environment variables, static presets, and typed constants (e.g., `appConfig.ts`, `schemaConfig.ts`, `providerConfig.ts`, `probeConfig.ts`, `siteConfig.ts`, `runtimeConfig.ts`).
4. **No single-file wrapper directories** unless a clear submodule group already exists (e.g., use `src/lib/cacheManager.ts`, not `src/lib/cache/cacheManager.ts`).
5. **No permanent re-export barrels for deprecated paths.** Migrate imports directly and delete legacy files.

---

## 3. Function & Variable Naming

### Verb-First `camelCase`
Every exported function must start with a clear action verb:
- **Read (sync):** `get*` (e.g., `getSchedules()`, `getActiveProvider()`, `getPreference()`)
- **Read (async local/vault/disk):** `load*` (e.g., `loadProviderApiKey()`, `loadInstallationId()`)
- **Read (async network/API/bridge):** `fetch*` (e.g., `fetchBridgeEngines()`, `fetchLatestRelease()`)
- **Write / persist:** `save*` (entity upsert) or `set*` (single value/flag/active selection)
- **Create new entity:** `create*` (e.g., `createConversation()`)
- **Partial mutation:** `update*` (e.g., `updateVoiceSettings()`)
- **Remove / reset:** `delete*` (single record) / `clear*` (wipe collection or cache) / `reset*` (restore defaults)
- **Boolean predicates:** `is*`, `has*`, `can*`
- **Events & handlers:** `on*` / `handle*` for callbacks and UI handlers; `subscribe*` for reactive store subscriptions returning `() => void`

### Ban on Redundant `Sync` / `Local` Suffixes
- **Never** append `Sync` or `Local` to function names by default.
  - Good: `clearLocalData()`, `getSchedules()`, `saveSchedule()`, `deleteSchedule()`, `getPreference()`
  - Bad: `wipeAllLocalCompanionDataSync()`, `getSchedulesSync()`, `upsertScheduleLocal()`
- **Exception:** `Sync` is permitted **only** when an async twin of the exact same operation exists in the same module (e.g., `buildPromptContextSync()` alongside `async buildPromptContext()`).

---

## 4. Data & Database Boundary Rules

1. **Strict `snake_case` vs `camelCase` boundary:**
   - `snake_case` is restricted **exclusively** to SQLite DDL, SQL queries, and module-private `*Row` interfaces inside `*Repo.ts`.
   - Every object, DTO, and type leaving `*Repo.ts` (including `src/types/database.ts`) **MUST** be `camelCase`.
2. **Centralized DB Ownership (`apps/mobile/src/lib/db/`):**
   - Only `src/lib/db/` opens SQLite, applies PRAGMAs, runs migrations, or lists tables for maintenance.
   - All schema changes must be added as numbered, atomic migrations in `src/lib/db/migrations/` wrapped in `db.withTransactionSync(...)` with `PRAGMA user_version` updated inside the same transaction.
   - **Never silently swallow DB initialization or migration errors.** Failed migrations must close the handle, transition `dbStatus` to `migration_failed`, and surface a safe recovery UI — never allow the app to run on a half-migrated schema.
3. **Backward-Compatibility Safeguards (Non-Negotiable):**
   - Default SQLite filename remains `kallie.db` (overridable via config/tests only).
   - `PRAGMA user_version` stays monotonic; never rewrite or reorder historical migrations `v1`–`v4`.
   - Existing `local_preferences` key strings stored in `PREFERENCE_KEYS` must remain byte-for-byte identical across upgrades.
   - Backup import must remain backward-compatible with legacy `snake_case` JSON snapshots (`kallie-local-backup-v1`).
4. **Configuration & Secrets:**
   - Zero hardcoded credentials, hostnames, ports, repo slugs, or personal timezones (`'Asia/Manila'`) in business logic or SQL schemas. Use `*Config.ts`, environment variables, or `getDeviceTimezone()`.
   - API keys and pairing tokens live strictly in `secureVault` (Android Keystore / iOS Keychain) and are never written to SQLite, logs, or backups.

---

## 5. Native Android & Component Guidelines

- Keep all Android Kotlin ↔ JS native contracts (`NativeModules`, event names, SharedPreferences names/keys, `com.kallie.app`) synchronized and never break them silently during TS refactors.
- Keep `version: '<semver>'` in `apps/mobile/app.config.ts` as a plain string literal so `scripts/build/lintAll.mjs` version-sync checks remain reliable.
- Keep route files (`apps/mobile/app/*.tsx`) thin (~100–250 lines); extract tab views and complex sections into `src/features/<domain>/components/`.
- Prefer shared utilities (`createStoreListeners.ts`, `http.ts`) over copy-pasting listener Sets or fetch timeout wrappers.
- Never add dependencies without justification, and never remove peer dependencies required by Expo Router (`expo-linking`, `react-native-screens`).
- Never modify files in `node_modules/`, `dist/`, `.next/`, or `out/`.

---

## 6. Verification Before Completing Any Change

Every PR / AI task must pass:
- `npm run check:all -- --skip-native` (runs web build, web lint, repo hygiene, mobile typecheck, mobile JS unit tests, and bridge build + tests in parallel)
- When Android SDK + generated native project are present: `npm run check:all`
