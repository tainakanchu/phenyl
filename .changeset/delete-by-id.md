---
"@phenyl/memory-db": major
"@phenyl/mongodb": major
---

`delete` fixes in the database clients:

- A command with both `id` and `where` deletes by `id` (ignoring `where`) in both clients; memory-db used to delete by `where`. `where` is used only when there is no `id` key.
- `@phenyl/memory-db`: deleting by id returns the number of deleted entities (0 when none), not always 1. `DeleteCommandResult.n` and the REST `delete` response follow.
- `@phenyl/memory-db`: an id containing `.` or `[n]` is no longer read as a path into another entity; only an object stored by `insertOne` with that `id` is deleted.
- `@phenyl/mongodb`: an empty-string id deletes by id (0 when nothing matches); a `null` / `undefined` id deletes nothing and returns 0, instead of throwing or deleting by `where`.

See "小さなバグ修正と公開型の厳格化" in the migration guide (`docs/migration.md` in the repository).
