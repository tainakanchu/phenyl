---
"@phenylene/utils": major
---

A request-routing fix and stricter argument types in `@phenylene/utils`:

- **Breaking:** `switchByRequestMethod` calls `notMatch(reqData)` for an unknown method, as its type (`RequestDataHandlers.notMatch`) says, instead of `notMatch(reqData.payload)`. Handlers that read the payload must read `reqData.payload`.
- `assertValid*`, `assertNonEmptyString` and `assertStringOrNull` take `unknown` instead of `any` (any value can still be passed).
