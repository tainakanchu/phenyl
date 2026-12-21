---
"@phenylene/sync-core": minor
"@phenylene/sync-client": minor
"@phenylene/react": minor
"@phenylene/devtools": minor
---

Initial release, at the same version as the other `@phenylene/*` packages. Compiled to ES2022 (CommonJS); requires Node.js 20 or later.

- `@phenylene/sync-core`: the pure synchronization rules (rebase, stale responses, operation identity, conflict classification).
- `@phenylene/sync-client`: `SyncEngine` and `createClient` (a client without Redux), operation IDs and server-side deduplication, request timeouts and unknown push results, LocalState persistence and resume, conflict notification and devtools events.
- `@phenylene/react`: React hooks (`createPhenylHooks`, `useEntity`, `useSyncStatus`, `useConflicts`, ...) for `createClient` and for the Redux-backed client of `@phenylene/redux`.
- `@phenylene/devtools`: a sync recorder, a Redux DevTools bridge, `usePhenylDevtools` and a web panel.

See each package's README.
