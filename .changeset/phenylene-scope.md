---
"@phenylene/api-explorer": major
"@phenylene/central-state": major
"@phenylene/sync-client": major
"@phenylene/devtools": major
"@phenylene/express": major
"@phenylene/http-client": major
"@phenylene/http-rules": major
"@phenylene/http-server": major
"@phenylene/interfaces": major
"@phenylene/lambda-adapter": major
"@phenylene/memory-db": major
"@phenylene/mongodb": major
"@phenylene/react": major
"@phenylene/redux": major
"@phenylene/rest-api": major
"@phenylene/standards": major
"@phenylene/state": major
"@phenylene/sync-core": major
"@phenylene/utils": major
"@phenylene/websocket-client": major
"@phenylene/websocket-server": major
---

Breaking: the packages are published under the `@phenylene` npm scope. Every `@phenyl/<name>` package is now `@phenylene/<name>` with the same suffix (for example `@phenyl/redux` → `@phenylene/redux`, `@phenyl/mongodb` → `@phenylene/mongodb`). The `@phenyl/*` packages on npm are not updated by this release; the last version there stays 4.x.

The framework-independent sync engine, which had not been published as `@phenyl/client`, is released as `@phenylene/sync-client` (subpath `@phenylene/sync-client/in-memory` for the in-memory transport).

To migrate, replace the package names in `package.json` and in imports, and install all of the packages at the same version. Do not install `@phenyl/*` (4.x) and `@phenylene/*` (5.x) in one app; migrate all packages at once. For example, `@phenyl/redux` and `@phenylene/redux` in one store would both handle the same `phenyl/*` actions and the default storeKey `"phenyl"`, on top of loading two copies of the classes and the React context. The version continues from 4.x (this release is 5.0.0). Runtime identifiers are unchanged, so data, wire messages and Redux actions are compatible with 4.x: the `_PhenylMeta` fields, the action types (`phenyl/...`) and the error types. The `Symbol.for` keys (`"@phenyl/utils/markedServerErrorJSON/error"` in `@phenylene/utils`, `"phenyl.reduxConnection"`, `"phenyl.reduxConnectRegistry"` and `"phenyl.reduxConnectAmbiguous"` in `@phenylene/redux`) are new in 5.0.0 and have no 4.x counterpart; their strings are kept as they are so that the CommonJS and ES module copies of 5.x agree. `@phenylene/api-explorer` still uses the published `@phenyl/api-explorer-client`, now pinned to 4.2.0.

The full name mapping is in the migration guide (`docs/migration.md` in the repository).
