---
"@phenylene/standards": patch
---

**Security fix:** `StandardUserDefinition` could store a plaintext password, or return or publish it.

- A nested `passwordPropName` (a DocumentPath such as `"auth.password"`) is encrypted in place. Before, `encryptPasswordInRequestData` read the password at the path but wrote the hash to a new flat key named after the path, so the plaintext password stayed at the path, login failed and responses returned the hash. Escaped names (`"auth\\.password"`) and array indices are handled the same way.
- Update operations are encrypted when an operand key is the password path (`$set: {"auth.password": ...}`, previously stored in plaintext) or a parent of it (`$set: {auth: {password: ...}}`).
- `push` operations are now encrypted before they are applied and recorded in the entity's versions (they were stored in plaintext, even with the default `"password"`). A resent push with `operationIds` is still deduplicated (`encrypt` must be deterministic, as login already requires).
- The password is removed from the `operations` of pull and push results, as from entities.
- An update operation without operators (`{password: "..."}`, which sp2 applies as a `$set` operand) is now encrypted (it was stored in plaintext). A value below another key in such an operation (`{x: {password: "..."}}`, stored at `x.password`) is no longer encrypted: it is not the password.
- Update and push operations that would write the password in another way are rejected with **400 `BadRequest`** and nothing is written: keys that memory-db and MongoDB read differently (`".password"`, `"auth..password"`, positional `$[]`, a dotted name in an `$append` object), `$inc` / `$min` / `$max` / `$mul` / `$bit` / `$currentDate` / `$push` / `$addToSet` on the password or a parent of it, `$append` of a non-object, `$set` below the password, `$pull` / `$pullAll` / `$pop` on an array that is a parent of the password (they shift another element to it), `$rename` from or to the password path (names are no longer encrypted), `$unset` below the password (`"password."`), and, for an indexed path such as `"accounts[0].password"`, names that MongoDB reads as the same index (`"accounts.00.password"`). The rules are in the README. `encryptPasswordInRequestData` throws that error.

Existing records may hold a plaintext password; see "パスワードの暗号化の修正" in the migration guide (`docs/migration.md` in the repository) for how to find and repair them.
