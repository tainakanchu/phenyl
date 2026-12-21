# @phenylene/express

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

- 2f28a7f: **Breaking (wire protocol):** a request whose query string has a non-string value is rejected with **400 `BadRequest`**, with the usual error body (`{type: "error", payload: {ok: 0, at: "server", type: "BadRequest", message, stack}}`, no `writeResult`), and nothing is executed.

  - A repeated key (`?sessionId=a&sessionId=b`, `?d=...&d=...`, any other key) is rejected by the Express middlewares, `@phenylene/http-server` and `@phenylene/lambda-adapter`. Before, a repeated `d` failed with 500, a repeated unknown key was ignored, and `@phenylene/lambda-adapter` silently used the last value.
  - A bracketed key that Express's query parser turns into an object or array (`?d[x]=1`) is rejected by the Express middlewares, even when it is not repeated and even when Phenyl does not read it (`?x[]=1` or `?filter[a]=1`, which used to be ignored with 200). `@phenylene/http-server` and API Gateway do not nest such keys: `"d[x]"` stays an unknown string key and is ignored as before.
  - `ServerLogic#handleRequest` checks the query before dispatching, so non-API paths (`customRequestHandler`) get the same 400.

  `PhenylHttpClient` sends only the single key `d`, so it is not affected.

  API changes:

  - `@phenylene/http-rules`: new `toQueryStringParams(qsParams: unknown): QueryStringParams | undefined` (throws a BadRequest `ServerError`) and type `UncheckedHttpRequest` (`EncodedHttpRequest` with `qsParams: unknown`). `ServerLogic#handleRequest` takes an `UncheckedHttpRequest` (an `EncodedHttpRequest` still fits), so `Parameters<ServerLogic["handleRequest"]>[0]` is no longer assignable to `EncodedHttpRequest`: a possible compile break. It no longer modifies the request it receives (it used to overwrite the `path` of an API request); `customRequestHandler` receives a shallow copy.
  - `@phenylene/lambda-adapter`: `LambdaEvent.queryStringParameters` is `QueryStringParams | null` (a possible compile break for code that reads it without a null check), and `multiValueQueryStringParameters` is declared; a key takes its values from it when it has some there, otherwise from `queryStringParameters`. The adapter reads payload format 1.0 events (REST APIs, or HTTP APIs with `payloadFormatVersion` 1.0); format 2.0 has no `httpMethod` / `path` and joins repeated values with commas.

  See "Rejecting non-string query string values" in the migration guide (`docs/migration.md` in the repository).

### Patch Changes

- 7807242: Raise the minimum versions of runtime dependencies: `express` `^4.22.3` (was `^4.17.1`), `ws` `^7.5.15` (was `^7.5.0`), `cross-fetch` `^3.2.0` (was `^3.1.4`) and `ejs` `^3.1.10` (was `^3.1.6`).
- Updated dependencies [d14274f]
- Updated dependencies [d6edb58]
- Updated dependencies [d14274f]
- Updated dependencies [d579c5a]
- Updated dependencies [e5df5c3]
- Updated dependencies [7807242]
- Updated dependencies [2f28a7f]
- Updated dependencies [d14274f]
  - @phenylene/http-rules@5.0.0
  - @phenylene/interfaces@5.0.0
  - @phenylene/utils@5.0.0
