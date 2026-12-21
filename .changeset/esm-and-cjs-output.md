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

Publish ES modules next to CommonJS. `require` keeps loading the CommonJS build in `lib/` (`main` and `types` are unchanged); `import` (Node.js and bundlers) loads the ES module build in `lib/esm/`, with its own declarations, through new `exports` conditions.

- `@phenylene/sync-client`, `@phenylene/react` and `@phenylene/redux` keep module-level state (the operation id fallback counter, the React context, the `actions` and `reducer` singletons). Their ES module entries re-export the CommonJS build, so `import` and `require` share one instance: the same engine, context and error classes.
- The other packages ship compiled ES modules. Do not mix `require` and `import` of the same package if you compare their classes with `instanceof` (for example `PhenylSessionClient`): the two builds are separate copies. `@phenylene/sync-client`, `@phenylene/react` and `@phenylene/redux` load the CommonJS build of their dependencies (`@phenylene/utils`, `@phenylene/sync-core`, `@phenylene/http-rules`, `@phenylene/interfaces`), while the packages that ship ES modules (`@phenylene/http-client`, `@phenylene/websocket-client`, `@phenylene/devtools`, ...) load their ES module build. An ES module application that uses both kinds therefore bundles both copies of those dependencies. This only costs bundle size: they hold no state, and the values passed between packages (errors, write-result marks) work across copies.
- Breaking: every package now has `exports` (`import`, `require`, and a last `default` that loads the CommonJS build). The packages that had none keep `lib/*` deep imports (for example `@phenylene/redux/lib/middleware`), which load the CommonJS build; other paths inside the packages no longer resolve, including `require("@phenylene/<name>/lib")` as a directory (use the package name). The `lib/*` pattern also reaches the ES module files under `lib/esm/`, which are not public API. `pkgDir` of `@phenylene/api-explorer/lib/utils` is still exported there.
- Breaking: in Node.js ES modules, the default import of `@phenylene/http-client`, `@phenylene/http-server`, `@phenylene/rest-api`, `@phenylene/websocket-client` and `@phenylene/api-explorer` is now the class itself instead of the CommonJS `module.exports` object. Remove any `.default` workaround.
- `module` now points to the ES module build, and every package declares `"sideEffects": false`.
- `@phenylene/websocket-client`: `types` named a file that was never built, and the `browser` map named sources that were not published. Both now name the published files (the browser build uses the global `WebSocket`).
- `@phenylene/http-client`: the nonexistent `global-fetch.js` is no longer listed in `files`.

See "ES modules と CommonJS の両方の出力" in the migration guide (`docs/migration.md` in the repository).
