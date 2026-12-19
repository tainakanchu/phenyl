---
"@phenyl/sync-core": minor
"@phenyl/client": minor
"@phenyl/react": minor
"@phenyl/devtools": minor
"@phenyl/redux": major
"@phenyl/interfaces": minor
---

New synchronization packages, published for the first time:

- `@phenyl/sync-core`: the pure synchronization rules (rebase, stale responses, operation identity, conflict classification).
- `@phenyl/client`: `SyncEngine` and `createClient` (a client without Redux), operation IDs and server-side deduplication, request timeouts and unknown push results, LocalState persistence and resume, conflict notification and devtools events.
- `@phenyl/react`: React hooks (`createPhenylHooks`, `useEntity`, `useSyncStatus`, `useConflicts`, ...) for `createClient` and for the Redux-backed client.
- `@phenyl/devtools`: a sync recorder, a Redux DevTools bridge, `usePhenylDevtools` and a web panel.

`@phenyl/redux` now runs on the `@phenyl/client` engine and depends on it. Action and LocalState shapes are unchanged, but several synchronization results change (bug fixes for lost commits, double application and versions going backwards), and `createReduxPhenylClient`, `phenyl/resolveUnknown` and `ActionCreator.patch` are added. Deep imports of the removed internal modules (`lib/keyed-queue`, `lib/sync-core-adapter`, `lib/utils`) no longer work. `@phenyl/interfaces` adds `ResolveUnknownAction` to the action unions, which can break exhaustive `switch` statements over action types.

Publish `@phenyl/client` and `@phenyl/sync-core` together with `@phenyl/redux` (the release does this: all packages share one version). See "Phase 1" to "Phase 6" in `docs/migration.md`.
