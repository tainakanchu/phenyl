---
"@phenyl/http-rules": major
"@phenyl/rest-api": major
"@phenyl/central-state": major
"@phenyl/express": major
"@phenyl/http-server": major
"@phenyl/lambda-adapter": major
---

Server response changes (wire protocol):

- **Breaking:** a successful `insertOne` / `insertMulti` now responds with **201 Created** instead of 200, like `insertAndGet` / `insertAndGetMulti` (`getStatusCode` checked a nonexistent method type). The body is unchanged. This affects the Express middlewares, `@phenyl/http-server` and `@phenyl/lambda-adapter`. Clients that call the HTTP API directly and test `status === 200` must also accept 201; `PhenylHttpClient`, `@phenyl/redux` and `@phenyl/client` do not look at the status.
- A `validate` function that throws now produces `"Validation Failed. <message>"` instead of `"Validation Failed. undefined"`, and throwing a non-object responds with 400 instead of 500.
- The `entity` of a push response with `hasEntity: 1` no longer contains the server-internal `_PhenylMeta` (only reachable with a custom `validatePushCommand`).
- A single-operation push stores and later returns the pushed operation as is, without the lock release merged into it; versions stored by earlier servers are returned without the `"_PhenylMeta.locked"` `$unset`.

See "Phase 5" in the migration guide (`docs/migration.md` in the repository).
