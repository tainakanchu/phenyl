# @phenylene/central-state
central-state is handling entity and abstraction layer from DB. It's independent from DB like mongo or memory.

## Installation

```sh
npm install @phenylene/central-state
```

## Push deduplication (Phase 6, ADR-0012)

When `PhenylEntityClient#push` receives `PushCommand.operationIds` (optional; IDs of the same length as `operations`), it records an `opId` on each version, and
if already-recorded IDs form a leading part of the command, it skips those operations and applies only the rest. The response carries `appliedOperationIds` / `duplicateOperationIds`,
and if anything was skipped, it returns the whole entity (`hasEntity: 1`). A known ID that is not part of a leading prefix, a known ID attached to a different operation, or a base outside the window (after versions have been truncated beyond 100 entries)
is rejected with `BadRequest` (`detail.writeResult: "unknown"`) without applying anything. A push without `operationIds` behaves as before. For details, see `docs/adr/0012-*.md`.

While rolling out to multiple nodes, run `PhenylRestApi` with `respondWithOperationIds: false` (recording mode: it records and deduplicates but does not put the IDs in the response),
and switch to the default `true` once all nodes are on the new version (Phase 6 in `docs/migration.md`).
