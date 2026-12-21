---
"@phenylene/memory-db": major
"@phenylene/mongodb": major
---

`delete` fixes in the database clients:

- A command with both `id` and `where` deletes by `id` (ignoring `where`) in both clients; memory-db used to delete by `where`. `where` is used only when there is no `id` key.
- `@phenylene/memory-db`: deleting by id returns the number of deleted entities (0 when none), not always 1. `DeleteCommandResult.n` and the REST `delete` response follow.
- `@phenylene/memory-db`: deleting by an id containing `.` or `[n]` no longer removes whatever value sits at that path (`"a.name"` used to delete the `name` field of entity `a`). It deletes only when the object at the position where `insertOne` stores that id has the same `id`; a nested object of another entity with that `id` (for example `child` in `{ id: "a", child: { id: "a.child" } }`) is still deleted. How such ids are stored is unchanged.
- `@phenylene/mongodb`: an empty-string id deletes by id (0 when nothing matches); a `null` / `undefined` id deletes nothing and returns 0, instead of throwing or deleting by `where`.

See "小さなバグ修正と公開型の厳格化" in the migration guide (`docs/migration.md` in the repository).
