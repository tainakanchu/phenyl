---
"@phenyl/sync-core": minor
"@phenyl/client": minor
"@phenyl/react": minor
"@phenyl/devtools": minor
---

Initial release, at the same version as the other `@phenyl/*` packages. Compiled to ES2022 (CommonJS); requires Node.js 20 or later.

- `@phenyl/sync-core`: the pure synchronization rules (rebase, stale responses, operation identity, conflict classification).
- `@phenyl/client`: `SyncEngine` and `createClient` (a client without Redux), operation IDs and server-side deduplication, request timeouts and unknown push results, LocalState persistence and resume, conflict notification and devtools events.
- `@phenyl/react`: React hooks (`createPhenylHooks`, `useEntity`, `useSyncStatus`, `useConflicts`, ...) for `createClient` and for the Redux-backed client of `@phenyl/redux`.
- `@phenyl/devtools`: a sync recorder, a Redux DevTools bridge, `usePhenylDevtools` and a web panel.

See each package's README.
