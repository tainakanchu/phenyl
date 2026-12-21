---
"@phenylene/interfaces": minor
"@phenylene/central-state": minor
"@phenylene/rest-api": minor
---

Operation IDs on the wire and server-side deduplication (additive):

- `PushCommand.operationIds?: string[]` (one ID per operation) and `PushCommandResult.appliedOperationIds?` / `duplicateOperationIds?`. For a push that sends `operationIds`, the server skips the operations it has already applied, so a resent push (after a lost response or a restart) is applied once. Pushes without `operationIds` (older clients) are handled exactly as before.
- The stored version entries gain an optional `opId` in `_PhenylMeta.versions`; older servers ignore it.
- `PhenylRestApi` option `respondWithOperationIds` (default `true`). When rolling out to several server nodes, first deploy every node with `false`, then switch to `true`; roll back in the reverse order. Restart clients (or use `operationIdDedup: "off"`) when rolling the server back to a version without deduplication.

See "Phase 6: Operation ID の wire 対応とサーバー側重複排除" in the migration guide (`docs/migration.md` in the repository) and ADR-0012.
