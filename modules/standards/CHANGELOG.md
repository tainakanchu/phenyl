# @phenylene/standards

## 5.0.0

### Major Changes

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

### Patch Changes

- 10e0d73: **Security fix:** `StandardUserDefinition` could store a plaintext password, or return or publish it.

  - A nested `passwordPropName` (a DocumentPath such as `"auth.password"`) is encrypted in place. Before, `encryptPasswordInRequestData` read the password at the path but wrote the hash to a new flat key named after the path, so the plaintext password stayed at the path, login failed and responses returned the hash. Escaped names (`"auth\\.password"`) and array indices are handled the same way.
  - Update operations are encrypted when an operand key is the password path (`$set: {"auth.password": ...}`, previously stored in plaintext) or a parent of it (`$set: {auth: {password: ...}}`).
  - `push` operations are now encrypted before they are applied and recorded in the entity's versions (they were stored in plaintext, even with the default `"password"`). A resent push with `operationIds` is still deduplicated (`encrypt` must be deterministic, as login already requires).
  - The password is removed from the `operations` of pull and push results, as from entities.
  - An update operation without operators (`{password: "..."}`, which sp2 applies as a `$set` operand) is now encrypted (it was stored in plaintext). A value below another key in such an operation (`{x: {password: "..."}}`, stored at `x.password`) is no longer encrypted: it is not the password.
  - Update and push operations that would write the password in another way are rejected with **400 `BadRequest`** and nothing is written: keys that memory-db and MongoDB read differently (`".password"`, `"auth..password"`, positional `$[]`, a dotted name in an `$append` object), `$inc` / `$min` / `$max` / `$mul` / `$bit` / `$currentDate` / `$push` / `$addToSet` on the password or a parent of it, `$append` of a non-object, `$set` below the password, `$pull` / `$pullAll` / `$pop` on an array that is a parent of the password (they shift another element to it), `$rename` from or to the password path (names are no longer encrypted), `$unset` below the password (`"password."`), and, for an indexed path such as `"accounts[0].password"`, names that MongoDB reads as the same index (`"accounts.00.password"`). The rules are in the README. `encryptPasswordInRequestData` throws that error.

  Existing records may hold a plaintext password; see "Password encryption fixes" in the migration guide (`docs/migration.md` in the repository) for how to find and repair them.

- Updated dependencies [d14274f]
- Updated dependencies [d6edb58]
- Updated dependencies [d579c5a]
- Updated dependencies [e5df5c3]
- Updated dependencies [7807242]
- Updated dependencies [d14274f]
  - @phenylene/interfaces@5.0.0
  - @phenylene/utils@5.0.0
