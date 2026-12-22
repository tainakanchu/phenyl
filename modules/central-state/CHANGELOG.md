# @phenylene/central-state

## 5.0.0

### Major Changes

- `push` no longer leaves an entity locked or half pushed when a server crashes, and never erases acknowledged writes of others (ADR-0022).

  - A push is one atomic write: a conditional update for one operation, a transaction of the database for several. No lock is taken. A push that is refused writes nothing.
  - Fixed: a push that failed or was refused restored the whole entity, and so erased an `updateById` acknowledged meanwhile; a push of one operation whose read-back failed erased later pushes and was reported as not applied; a lost answer of the database left the entity locked for good; the `versionId` of the result could be newer than the operations returned, so that the client never got an `updateById` made at the same time.
  - **On a DbClient without transactions** (a standalone MongoDB), the operations of a push are still written one by one, under a lock that now expires (`pushLockExpiryMsec`, 60 seconds by default). A crash can leave the first ones applied, and so can a failing push if others wrote the same fields. A replica set (a single node is enough) is recommended.
  - **Upgrade step:** after every 4.x server has been stopped, call the new `entityClient.releasePushLocks({ entityName })` for each entity name, to remove the locks that crashed 4.x servers left. Repeat it until the `skipped` that it returns (locks younger than 60 seconds) is empty.
  - `validatePushCommand` may run several times for one push, and must have no side effect. Neither that number nor the sequence of calls to the DbClient is part of the API.
  - After an error of the database, the result of a push is `"unknown"` (`detail.writeResult`) unless the entity shows that it was applied, or the DbClient marks the error `"notApplied"`.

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

- d14274f: Server response changes (wire protocol):

  - **Breaking:** a successful `insertOne` / `insertMulti` now responds with **201 Created** instead of 200, like `insertAndGet` / `insertAndGetMulti` (`getStatusCode` checked a nonexistent method type). The body is unchanged. This affects the Express middlewares, `@phenylene/http-server` and `@phenylene/lambda-adapter`. Clients that call the HTTP API directly and test `status === 200` must also accept 201; `PhenylHttpClient`, `@phenylene/redux` and `@phenylene/sync-client` do not look at the status.
  - A `validate` function that throws now produces `"Validation Failed. <message>"` instead of `"Validation Failed. undefined"`, and throwing a non-object responds with 400 instead of 500.
  - The `entity` of a push response with `hasEntity: 1` no longer contains the server-internal `_PhenylMeta` (only reachable with a custom `validatePushCommand`).
  - A single-operation push stores and later returns the pushed operation as is, without the lock release merged into it; versions stored by earlier servers are returned without the `"_PhenylMeta.locked"` `$unset`.

  See "Phase 5" in the migration guide (`docs/migration.md` in the repository).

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

- 9ce12dd: Transactions over several entities on the server (ADR-0021; additions only). `entityClient.transaction(async (tx) => { ... }, { maxRetryTimeMsec })` applies every write made through `tx`, or none when the callback throws, e.g. in a custom command. `tx` is an `EntityClient` (`push` included). The callback runs again on a write conflict, so it must have no other side effect; external API calls are not undone.

  Refused with an error instead of losing atomicity: a DbClient without transactions, parallel or un-awaited calls of `tx`, and the outer entity client or a nested transaction inside the callback. `entityClient.outsideTransaction(fn)` is the way out for shared code (a queue, a cached initialization) that a callback happens to start first.

  Reads and writes of `tx` wait, by retrying, for an ordinary push that holds the lock of the entity; a lock left by a crashed process has to be removed by hand (see the README). Passwords written through `tx` are not encrypted, as with a direct call of `entityClient`.

  See "Server-side transactions" in the migration guide (`docs/migration.md` in the repository) and ADR-0021.

### Patch Changes

- Updated dependencies [d14274f]
- Updated dependencies [d6edb58]
- Updated dependencies [d579c5a]
- Updated dependencies [e5df5c3]
- Updated dependencies [7807242]
- Updated dependencies [d14274f]
  - @phenylene/interfaces@5.0.0
  - @phenylene/utils@5.0.0
