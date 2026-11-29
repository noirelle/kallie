# Kallie Monorepo — Agent Instructions

Before creating, renaming, moving, or refactoring any file or function in this repository, **read and follow [`docs/CONVENTIONS.md`](./docs/CONVENTIONS.md)**.

## Quick Checklist
- **No parent-folder repetition in filenames** (`features/settings/components/ProviderTab.tsx`, `features/ai/lib/tools/schedule.ts`).
- **Standardized suffixes:** `*Repo.ts` (SQLite), `*Store.ts` (reactive state), `*Client.ts` (network/WS/bridge), `*Config.ts` (env/constants).
- **Verb-first `camelCase` functions;** no redundant `Sync`/`Local` suffixes unless an async twin exists.
- **`snake_case` stays inside SQLite / `*Repo.ts` row types only;** all exported models are `camelCase`.
- **Database changes** go through `apps/mobile/src/lib/db/migrations/` atomically and must preserve `kallie.db`, monotonic `PRAGMA user_version`, existing `local_preferences` keys, and Kotlin ↔ JS native contracts.
- **Verification:** run `npm run check:all -- --skip-native` before finishing.
- For Expo/React Native SDK specifics, also follow [`apps/mobile/AGENTS.md`](./apps/mobile/AGENTS.md).
