# @phenylene/mongodb

## 5.0.0

### Major Changes

- A push of several operations runs in a transaction on a replica set (ADR-0022): it is applied as a whole or not at all, and a crashed server leaves no lock. On a standalone server it is written operation by operation, and a crash can leave it half done: a replica set (a single node is enough) is recommended. If a server is killed during such a push, other writes of the entity wait until MongoDB drops the transaction (`transactionLifetimeLimitSeconds`, 60 seconds by default). A push that takes longer than that (roughly 20,000–35,000 operations) can never be applied; see the README.

  - `updateAndGet` is one `findOneAndUpdate`: it returns the entity as its own update left it. It was an update followed by a read, which could contain later writes.
  - Errors of `updateById` and `updateAndGet` that prove that the server refused the update (e.g. an invalid operation) are marked `detail.writeResult: "notApplied"`.

  See "Push without a permanent lock" in the migration guide (`docs/migration.md` in the repository) and ADR-0022.

- d14274f: `delete` fixes in the database clients:

  - A command with both `id` and `where` deletes by `id` (ignoring `where`) in both clients; memory-db used to delete by `where`. `where` is used only when there is no `id` key.
  - `@phenylene/memory-db`: deleting by id returns the number of deleted entities (0 when none), not always 1. `DeleteCommandResult.n` and the REST `delete` response follow.
  - `@phenylene/memory-db`: deleting by an id containing `.` or `[n]` no longer removes whatever value sits at that path (`"a.name"` used to delete the `name` field of entity `a`). It deletes only when the object at the position where `insertOne` stores that id has the same `id`; a nested object of another entity with that `id` (for example `child` in `{ id: "a", child: { id: "a.child" } }`) is still deleted. How such ids are stored is unchanged.
  - `@phenylene/mongodb`: an empty-string id deletes by id (0 when nothing matches); a `null` / `undefined` id deletes nothing and returns 0, instead of throwing or deleting by `where`.

  See "Small bug fixes and stricter public types" in the migration guide (`docs/migration.md` in the repository).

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

- d14274f: Upgrade the MongoDB Node.js driver from 4.x to `^7.10.1` and require Node.js `>=20.19.0`.

  - `connect()` options, `MongoDbConnection#collection` and `watch()` use the driver 7 types; `collection` is typed `Collection<PhenylMongoDocument>`.
  - Connection options removed from the driver (`keepAlive`, `sslValidate`, `sslCA` and the other `ssl*` options, `useNewUrlParser`, `useUnifiedTopology`) make `connect()` reject with `MongoParseError`. Connection strings accept only lowercase `true` / `false` and no repeated options.
  - `bson` is no longer a dependency; pass `ObjectId` from `mongodb` (bson 7).
  - MONGODB-AWS authentication needs `@aws-sdk/credential-providers`.
  - Fixed: `sort` by `id` now sorts by `_id`, and bracket paths in `sort` (`items[0].n`) are converted to dot notation; both used to leave the results unsorted.

  Deploy this version before upgrading an Atlas cluster to MongoDB 8.0. See "`@phenylene/mongodb`: MongoDB driver update" in the migration guide (`docs/migration.md` in the repository) and ADR-0013.

- e5df5c3: Breaking: the packages are published under the `@phenylene` npm scope. Every `@phenyl/<name>` package is now `@phenylene/<name>` with the same suffix (for example `@phenyl/redux` → `@phenylene/redux`, `@phenyl/mongodb` → `@phenylene/mongodb`). The `@phenyl/*` packages on npm are not updated by this release; the last version there stays 4.x.

  The framework-independent sync engine, which had not been published as `@phenyl/client`, is released as `@phenylene/sync-client` (subpath `@phenylene/sync-client/in-memory` for the in-memory transport).

  To migrate, replace the package names in `package.json` and in imports, and install all of the packages at the same version. Do not install `@phenyl/*` (4.x) and `@phenylene/*` (5.x) in one app; migrate all packages at once. For example, `@phenyl/redux` and `@phenylene/redux` in one store would both handle the same `phenyl/*` actions and the default storeKey `"phenyl"`, on top of loading two copies of the classes and the React context. The version continues from 4.x (this release is 5.0.0). Runtime identifiers are unchanged, so data, wire messages and Redux actions are compatible with 4.x: the `_PhenylMeta` fields, the action types (`phenyl/...`) and the error types. The `Symbol.for` keys (`"@phenyl/utils/markedServerErrorJSON/error"` in `@phenylene/utils`, `"phenyl.reduxConnection"`, `"phenyl.reduxConnectRegistry"` and `"phenyl.reduxConnectAmbiguous"` in `@phenylene/redux`) are new in 5.0.0 and have no 4.x counterpart; their strings are kept as they are so that the CommonJS and ES module copies of 5.x agree. `@phenylene/api-explorer` still uses the published `@phenyl/api-explorer-client`, now pinned to 4.2.0.

  The full name mapping is in the migration guide (`docs/migration.md` in the repository).

### Minor Changes

- 66061e5: Server-side transactions (ADR-0021; additions only): `entityClient.transaction(async (tx) => { ... })` runs reads and writes over several entities as one MongoDB transaction (snapshot, majority). It needs a replica set (a single node is enough) or a sharded cluster, also in development and tests; on a standalone server only `transaction` is refused. `MongoDbConnection` gets an optional `dbClient`, and `createPhenylClients` returns the narrower `TransactionalPhenylClients`.

  See "Server-side transactions" in the migration guide (`docs/migration.md` in the repository) and ADR-0021.

### Patch Changes

- Updated dependencies [d14274f]
- Updated dependencies [d6edb58]
- Updated dependencies [d14274f]
- Updated dependencies [d579c5a]
- Updated dependencies [e5df5c3]
- Updated dependencies [7807242]
- Updated dependencies [d14274f]
  - @phenylene/central-state@5.0.0
  - @phenylene/interfaces@5.0.0
  - @phenylene/utils@5.0.0
