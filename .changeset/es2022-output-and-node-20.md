---
"@phenylene/api-explorer": major
"@phenylene/central-state": major
"@phenylene/express": major
"@phenylene/http-client": major
"@phenylene/http-rules": major
"@phenylene/http-server": major
"@phenylene/interfaces": major
"@phenylene/lambda-adapter": major
"@phenylene/memory-db": major
"@phenylene/mongodb": major
"@phenylene/redux": major
"@phenylene/rest-api": major
"@phenylene/standards": major
"@phenylene/state": major
"@phenylene/utils": major
"@phenylene/websocket-client": major
"@phenylene/websocket-server": major
---

Compile to ES2022 (still CommonJS) instead of ES5, and require Node.js 20 or later (`engines.node: ">=20"`).

- Classes are now native `class`es. An application that extends a Phenyl class (for example `StandardUserDefinition` or `PhenylRestApiClient`) and is itself compiled to ES5 (TypeScript `target: "es5"` or Babel's class transform) fails with `Class constructor X cannot be invoked without 'new'`. Compile the application to ES2015 or later, or run `@phenylene/*` through the same transform.
- Environments that cannot run ES2022 (old browsers, some React Native / Hermes setups) need to transpile `node_modules/@phenylene/*`.
- The declaration files no longer contain `/// <reference types="node" />`; install `@types/node` when you use the Node.js-specific types (for example of `@phenylene/http-server`).

See "ツールチェーン刷新で変わる配布物" in the migration guide (`docs/migration.md` in the repository).
