---
"@phenylene/redux": major
"@phenylene/interfaces": minor
---

`@phenylene/redux` now runs on the `SyncEngine` of the new `@phenylene/sync-client` package and depends on it. Action shapes and dispatch return values are unchanged; LocalState only gains optional fields (`commitIds` on each entity and on `unreachedCommits`, used for operation IDs). Behavior that changes by default:

- Synchronization fixes: commits made during a push or pull are no longer lost, a stale push is no longer applied twice to the origin, stale pull responses no longer move `versionId` backwards, and `patch` (VersionDiff) is applied only when it continues the current version.
- Requests for the same entity (push, commitAndPush, pushAndCommit, repush, pull, delete) are serialized; different entities still run in parallel. A request that never settles blocks the later requests for that entity (head-of-line blocking), so give the transport a timeout (or use the new `requestTimeoutMs`).
- `operationIdDedup: "auto"`: pushes carry `operationIds` when every commit has a trusted ID, so a server with deduplication applies a resent push once. Older servers ignore the field.
- A push or delete whose result is unknown (the server marks the error `writeResult: "unknown"`, an unmarked `InternalServer` error from an older server, or a malformed push response) blocks further pushes of that entity until a pull confirms the result; `resolveUnknown(..., "retry" | "discard")` is the explicit way out.

Added: `createReduxPhenylClient` / `createRedux(...).connect(store)`, `ActionCreator.patch` and `resolveUnknown` (`phenyl/resolveUnknown`), `requestTimeoutMs`, `createOperationId`. Deep imports of the removed internal modules (`lib/keyed-queue`, `lib/sync-core-adapter`, `lib/utils`) no longer work.

`@phenylene/interfaces` adds `ResolveUnknownAction` to `ActionWithTypeMap` / `GeneralAction`, which can break exhaustive `switch` statements over action types.

See "Phase 1" to "Phase 6" in the migration guide (`docs/migration.md` in the repository).
