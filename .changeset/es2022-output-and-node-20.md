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

Compile to ES2022 (still CommonJS) instead of ES5, and require Node.js 20 or later (`engines.node: ">=20"`).

- Classes are now native `class`es. An application that extends a Phenyl class (for example `StandardUserDefinition` or `PhenylRestApiClient`) and is itself compiled to ES5 (TypeScript `target: "es5"` or Babel's class transform) fails with `Class constructor X cannot be invoked without 'new'`. Compile the application to ES2015 or later, or run `@phenyl/*` through the same transform.
- Environments that cannot run ES2022 (old browsers, some React Native / Hermes setups) need to transpile `node_modules/@phenyl/*`.
- The declaration files no longer contain `/// <reference types="node" />`; install `@types/node` when you use the Node.js-specific types (for example of `@phenyl/http-server`).

See "ツールチェーン刷新で変わる配布物" in the migration guide (`docs/migration.md` in the repository).
