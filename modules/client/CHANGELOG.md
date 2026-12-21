# @phenylene/sync-client

## 5.0.0

### Major Changes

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

- 7807242: Initial release, at the same version as the other `@phenylene/*` packages. Compiled to ES2022 (CommonJS); requires Node.js 20 or later.

  - `@phenylene/sync-core`: the pure synchronization rules (rebase, stale responses, operation identity, conflict classification).
  - `@phenylene/sync-client`: `SyncEngine` and `createClient` (a client without Redux), operation IDs and server-side deduplication, request timeouts and unknown push results, LocalState persistence and resume, conflict notification and devtools events.
  - `@phenylene/react`: React hooks (`createPhenylHooks`, `useEntity`, `useSyncStatus`, `useConflicts`, ...) for `createClient` and for the Redux-backed client of `@phenylene/redux`.
  - `@phenylene/devtools`: a sync recorder, a Redux DevTools bridge, `usePhenylDevtools` and a web panel.

  See each package's README.

- 5286efa: Local transactions (ADR-0020; additions only). `client.transaction(tx => ...)` (`PhenylClient` and the Redux-backed client) applies several commits, on one or several entities, to the LocalState in one write (one notification, one `phenyl/assign`, one persisted snapshot), or none of them: nothing is applied when the callback throws or rejects, when a commit no longer applies, or when a logout / reset (or a follow again / unfollow / delete of a touched entity) happened while it was open. Nothing is pushed and the wire is unchanged; pushes stay per entity, so the server gives no atomicity across entities.

  New: `SyncEngine.commitBatch`, `runTransaction`, `TransactionAbortedError`, `TransactionWriteError` and the `Transaction*` types (`@phenylene/sync-client`); the `phenyl/commitBatch` action and `actions.commitBatch` (`@phenylene/redux`; `CommitBatchAction` in `@phenylene/interfaces`); `useTransaction` (`@phenylene/react`); the `transaction` developer-tool event, recorded without its operations unless `includeData` (`@phenylene/devtools`). `ActionWithTypeMap` / `GeneralAction` and `DevtoolsEvent` get a new member: exhaustive switches over them need a new case.

### Patch Changes

- Updated dependencies [d14274f]
- Updated dependencies [d6edb58]
- Updated dependencies [7807242]
- Updated dependencies [d14274f]
- Updated dependencies [d579c5a]
- Updated dependencies [e5df5c3]
- Updated dependencies [7807242]
- Updated dependencies [2f28a7f]
- Updated dependencies [d14274f]
  - @phenylene/http-rules@5.0.0
  - @phenylene/interfaces@5.0.0
  - @phenylene/utils@5.0.0
  - @phenylene/sync-core@5.0.0
