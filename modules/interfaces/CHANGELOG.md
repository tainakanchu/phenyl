# @phenylene/interfaces

## 5.0.0

### Major Changes

- Types of the push without a permanent lock (ADR-0022): `TransactionalEntityClient#releasePushLocks`, `ReleasePushLocksCommand`, `ReleasePushLocksResult`, optional `id`, `renewedAt` and `checkedAt` of `EntityMetaInfo["locked"]`, and the status `unsupported` of `DbTransactionOutcome`.

  **For DbClients of your own:** `push` now relies on `filter` of `updateById` and `updateAndGet`. It must be evaluated atomically with the update, and support equality and `$exists` on dotted paths, also with an array index. `updateAndGet` should return the entity as its own update left it.

  See "Push without a permanent lock" in the migration guide (`docs/migration.md` in the repository) and ADR-0022.

- d14274f: Compile to ES2022 (still CommonJS) instead of ES5, and require Node.js 20 or later (`engines.node: ">=20"`).

  - Classes are now native `class`es. An application that extends a Phenyl class (for example `StandardUserDefinition` or `PhenylRestApiClient`) and is itself compiled to ES5 (TypeScript `target: "es5"` or Babel's class transform) fails with `Class constructor X cannot be invoked without 'new'`. Compile the application to ES2015 or later, or run `@phenylene/*` through the same transform.
  - Environments that cannot run ES2022 (old browsers, some React Native / Hermes setups) need to transpile `node_modules/@phenylene/*`.
  - The declaration files no longer contain `/// <reference types="node" />`; install `@types/node` when you use the Node.js-specific types (for example of `@phenylene/http-server`).

  See "Distributed artifacts changed by the toolchain overhaul" in the migration guide (`docs/migration.md` in the repository).

- d6edb58: Publish ES modules next to CommonJS. `require` keeps loading the CommonJS build in `lib/` (`main` and `types` are unchanged); `import` (Node.js and bundlers) loads the ES module build in `lib/esm/`, with its own declarations, through new `exports` conditions.

  - `@phenylene/sync-client`, `@phenylene/react` and `@phenylene/redux` keep module-level state (the operation id fallback counter, the React context, the `actions` and `reducer` singletons). Their ES module entries re-export the CommonJS build, so `import` and `require` share one instance: the same engine, context and error classes.
  - The other packages ship compiled ES modules. Do not mix `require` and `import` of the same package if you compare their classes with `instanceof` (for example `PhenylSessionClient`): the two builds are separate copies. `@phenylene/sync-client`, `@phenylene/react` and `@phenylene/redux` load the CommonJS build of their dependencies (`@phenylene/utils`, `@phenylene/sync-core`, `@phenylene/http-rules`, `@phenylene/interfaces`), while the packages that ship ES modules (`@phenylene/http-client`, `@phenylene/websocket-client`, `@phenylene/devtools`, ...) load their ES module build. An ES module application that uses both kinds therefore bundles both copies of those dependencies. This only costs bundle size: they hold no state, and the values passed between packages (errors, write-result marks) work across copies.
  - Breaking: every package now has `exports` (`import`, `require`, and a last `default` that loads the CommonJS build). The packages that had none keep `lib/*` deep imports (for example `@phenylene/redux/lib/middleware`), which load the CommonJS build; other paths inside the packages no longer resolve, including `require("@phenylene/<name>/lib")` as a directory (use the package name). The `lib/*` pattern also reaches the ES module files under `lib/esm/`, which are not public API. `pkgDir` of `@phenylene/api-explorer/lib/utils` is still exported there.
  - Breaking: in Node.js ES modules, the default import of `@phenylene/http-client`, `@phenylene/http-server`, `@phenylene/rest-api`, `@phenylene/websocket-client` and `@phenylene/api-explorer` is now the class itself instead of the CommonJS `module.exports` object. Remove any `.default` workaround.
  - `module` now points to the ES module build, and every package declares `"sideEffects": false`.
  - `@phenylene/websocket-client`: `types` named a file that was never built, and the `browser` map named sources that were not published. Both now name the published files (the browser build uses the global `WebSocket`).
  - `@phenylene/http-client`: the nonexistent `global-fetch.js` is no longer listed in `files`.

  See "Both ES modules and CommonJS output" in the migration guide (`docs/migration.md` in the repository).

- e5df5c3: Breaking: the packages are published under the `@phenylene` npm scope. Every `@phenyl/<name>` package is now `@phenylene/<name>` with the same suffix (for example `@phenyl/redux` → `@phenylene/redux`, `@phenyl/mongodb` → `@phenylene/mongodb`). The `@phenyl/*` packages on npm are not updated by this release; the last version there stays 4.x.

  The framework-independent sync engine, which had not been published as `@phenyl/client`, is released as `@phenylene/sync-client` (subpath `@phenylene/sync-client/in-memory` for the in-memory transport).

  To migrate, replace the package names in `package.json` and in imports, and install all of the packages at the same version. Do not install `@phenyl/*` (4.x) and `@phenylene/*` (5.x) in one app; migrate all packages at once. For example, `@phenyl/redux` and `@phenylene/redux` in one store would both handle the same `phenyl/*` actions and the default storeKey `"phenyl"`, on top of loading two copies of the classes and the React context. The version continues from 4.x (this release is 5.0.0). Runtime identifiers are unchanged, so data, wire messages and Redux actions are compatible with 4.x: the `_PhenylMeta` fields, the action types (`phenyl/...`) and the error types. The `Symbol.for` keys (`"@phenyl/utils/markedServerErrorJSON/error"` in `@phenylene/utils`, `"phenyl.reduxConnection"`, `"phenyl.reduxConnectRegistry"` and `"phenyl.reduxConnectAmbiguous"` in `@phenylene/redux`) are new in 5.0.0 and have no 4.x counterpart; their strings are kept as they are so that the CommonJS and ES module copies of 5.x agree. `@phenylene/api-explorer` still uses the published `@phenyl/api-explorer-client`, now pinned to 4.2.0.

  The full name mapping is in the migration guide (`docs/migration.md` in the repository).

### Minor Changes

- d579c5a: Operation IDs on the wire and server-side deduplication (additive):

  - `PushCommand.operationIds?: string[]` (one ID per operation) and `PushCommandResult.appliedOperationIds?` / `duplicateOperationIds?`. For a push that sends `operationIds`, the server skips the operations it has already applied, so a resent push (after a lost response or a restart) is applied once. Pushes without `operationIds` (older clients) are handled exactly as before.
  - The stored version entries gain an optional `opId` in `_PhenylMeta.versions`; older servers ignore it.
  - `PhenylRestApi` option `respondWithOperationIds` (default `true`). When rolling out to several server nodes, first deploy every node with `false`, then switch to `true`; roll back in the reverse order. Restart clients (or use `operationIdDedup: "off"`) when rolling the server back to a version without deduplication.

  See "Phase 6: operation IDs on the wire and server-side deduplication" in the migration guide (`docs/migration.md` in the repository) and ADR-0012.

- 7807242: `@phenylene/redux` now runs on the `SyncEngine` of the new `@phenylene/sync-client` package and depends on it. Action shapes and dispatch return values are unchanged; LocalState only gains optional fields (`commitIds` on each entity and on `unreachedCommits`, used for operation IDs). Behavior that changes by default:

  - Synchronization fixes: commits made during a push or pull are no longer lost, a stale push is no longer applied twice to the origin, stale pull responses no longer move `versionId` backwards, and `patch` (VersionDiff) is applied only when it continues the current version.
  - Requests for the same entity (push, commitAndPush, pushAndCommit, repush, pull, delete) are serialized; different entities still run in parallel. A request that never settles blocks the later requests for that entity (head-of-line blocking), so give the transport a timeout (or use the new `requestTimeoutMs`).
  - `operationIdDedup: "auto"`: pushes carry `operationIds` when every commit has a trusted ID, so a server with deduplication applies a resent push once. Older servers ignore the field.
  - A push or delete whose result is unknown (the server marks the error `writeResult: "unknown"`, an unmarked `InternalServer` error from an older server, or a malformed push response) blocks further pushes of that entity until a pull confirms the result; `resolveUnknown(..., "retry" | "discard")` is the explicit way out.

  Added: `createReduxPhenylClient` / `createRedux(...).connect(store)`, `ActionCreator.patch` and `resolveUnknown` (`phenyl/resolveUnknown`), `requestTimeoutMs`, `createOperationId`. Deep imports of the removed internal modules (`lib/keyed-queue`, `lib/sync-core-adapter`, `lib/utils`) no longer work.

  `@phenylene/interfaces` adds `ResolveUnknownAction` to `ActionWithTypeMap` / `GeneralAction`, which can break exhaustive `switch` statements over action types.

  See the sections from "Behavior changes in Phase 1" to the "Phase 6" ones in the migration guide (`docs/migration.md` in the repository).

- 5286efa: Local transactions (ADR-0020; additions only). `client.transaction(tx => ...)` (`PhenylClient` and the Redux-backed client) applies several commits, on one or several entities, to the LocalState in one write (one notification, one `phenyl/assign`, one persisted snapshot), or none of them: nothing is applied when the callback throws or rejects, when a commit no longer applies, or when a logout / reset (or a follow again / unfollow / delete of a touched entity) happened while it was open. Nothing is pushed and the wire is unchanged; pushes stay per entity, so the server gives no atomicity across entities.

  New: `SyncEngine.commitBatch`, `runTransaction`, `TransactionAbortedError`, `TransactionWriteError` and the `Transaction*` types (`@phenylene/sync-client`); the `phenyl/commitBatch` action and `actions.commitBatch` (`@phenylene/redux`; `CommitBatchAction` in `@phenylene/interfaces`); `useTransaction` (`@phenylene/react`); the `transaction` developer-tool event, recorded without its operations unless `includeData` (`@phenylene/devtools`). `ActionWithTypeMap` / `GeneralAction` and `DevtoolsEvent` get a new member: exhaustive switches over them need a new case.

- 9ce12dd: Types of the server-side transactions (ADR-0021; additions only): `TransactionalEntityClient`, `TransactionalPhenylClients`, `EntityTransactionOptions`, `DbTransactionOutcome`, and the optional `DbClient#attemptTransaction`. Implementations of `EntityClient` and `DbClient` compile as they are.

  See "Server-side transactions" in the migration guide (`docs/migration.md` in the repository) and ADR-0021.

