---
"@phenylene/rest-api": patch
---

**Security fix:** the VersionDiff of an `updateMulti` on a user entity (a definition in `users`) is published without the request's operation. The operation was taken before the definition's `wrapExecution`, so with `StandardUserDefinition` an `updateMulti` that set the password published it in plaintext to every subscriber. Like the VersionDiffs of push and updateById, it now carries no operation: subscribers pull the change (`pullOnNeedsPull`). VersionDiffs of other entities are unchanged.
