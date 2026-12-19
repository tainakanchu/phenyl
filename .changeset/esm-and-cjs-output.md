---
"@phenyl/api-explorer": major
"@phenyl/central-state": major
"@phenyl/client": major
"@phenyl/devtools": major
"@phenyl/express": major
"@phenyl/http-client": major
"@phenyl/http-rules": major
"@phenyl/http-server": major
"@phenyl/interfaces": major
"@phenyl/lambda-adapter": major
"@phenyl/memory-db": major
"@phenyl/mongodb": major
"@phenyl/react": major
"@phenyl/redux": major
"@phenyl/rest-api": major
"@phenyl/standards": major
"@phenyl/state": major
"@phenyl/sync-core": major
"@phenyl/utils": major
"@phenyl/websocket-client": major
"@phenyl/websocket-server": major
---

Publish ES modules next to CommonJS. `require` keeps loading the CommonJS build in `lib/` (`main` and `types` are unchanged); `import` (Node.js and bundlers) loads the ES module build in `lib/esm/`, with its own declarations, through new `exports` conditions.

- `@phenyl/client`, `@phenyl/react` and `@phenyl/redux` keep module-level state (the operation id fallback counter, the React context, the `actions` and `reducer` singletons). Their ES module entries re-export the CommonJS build, so `import` and `require` share one instance: the same engine, context and error classes.
- The other packages ship compiled ES modules. Do not mix `require` and `import` of the same package if you compare their classes with `instanceof` (for example `PhenylSessionClient`): the two builds are separate copies. Since `@phenyl/client`, `@phenyl/react` and `@phenyl/redux` load the CommonJS build of their dependencies (`@phenyl/utils`, `@phenyl/sync-core`, ...), an ES module application that also imports those dependencies loads both copies; the values passed between packages (errors, write-result marks) work across copies.
- Breaking: every package now has `exports`. The packages that had none keep `lib/*` deep imports (for example `@phenyl/redux/lib/middleware`), which load the CommonJS build; other paths inside the packages no longer resolve.
- Breaking: in Node.js ES modules, the default import of `@phenyl/http-client`, `@phenyl/http-server`, `@phenyl/rest-api`, `@phenyl/websocket-client` and `@phenyl/api-explorer` is now the class itself instead of the CommonJS `module.exports` object. Remove any `.default` workaround.
- `module` now points to the ES module build, and every package declares `"sideEffects": false`.
- `@phenyl/websocket-client`: `types` named a file that was never built, and the `browser` map named sources that were not published. Both now name the published files (the browser build uses the global `WebSocket`).
- `@phenyl/http-client`: the nonexistent `global-fetch.js` is no longer listed in `files`.

See "ES modules と CommonJS の両方の出力" in the migration guide (`docs/migration.md` in the repository).
