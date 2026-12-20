---
"@phenyl/standards": patch
---

**Security fix:** a nested `passwordPropName` (a DocumentPath such as `"auth.password"`) is now encrypted in place. Before, `encryptPasswordInRequestData` read the password at the path but wrote the hash to a new flat key named after the path (`"auth.password"`), so the plaintext password was stored at the path, login failed and responses returned the hash.

- Inserts replace the value at the path (escaped names such as `"auth\\.password"` and array indices included); no new key is created.
- Update operations are encrypted when an operand key is the password path (`$set: {"auth.password": ...}`, previously stored in plaintext) or a parent of it (`$set: {auth: {password: ...}}`).
- An update operation without operators (`{password: "..."}`, which sp2 applies as a `$set` operand) was stored in plaintext even with the default `"password"`; it is now encrypted.

Other top-level names behave as before. `push` operations are still not encrypted. Existing records written with a nested `passwordPropName` may hold the plaintext at the path and the hash under a flat key; see "入れ子の `passwordPropName` の暗号化" in the migration guide (`docs/migration.md` in the repository) for how to find and repair them.
