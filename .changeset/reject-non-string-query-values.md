---
"@phenyl/http-rules": major
"@phenyl/express": major
"@phenyl/http-server": major
"@phenyl/lambda-adapter": major
---

**Breaking (wire protocol):** a request whose query string has a non-string value is rejected with **400 `BadRequest`**, with the usual error body (`{type: "error", payload: {ok: 0, at: "server", type: "BadRequest", message, stack}}`, no `writeResult`), and nothing is executed.

- A repeated key (`?sessionId=a&sessionId=b`, `?d=...&d=...`, any other key) is rejected by the Express middlewares, `@phenyl/http-server` and `@phenyl/lambda-adapter`. Before, a repeated `d` failed with 500, a repeated unknown key was ignored, and `@phenyl/lambda-adapter` silently used the last value.
- A bracketed key that Express's query parser turns into an object (`?d[x]=1`) is rejected by the Express middlewares. `@phenyl/http-server` and API Gateway do not nest such keys: `"d[x]"` stays an unknown string key and is ignored as before.
- `ServerLogic#handleRequest` checks the query before dispatching, so non-API paths (`customRequestHandler`) get the same 400.

`PhenylHttpClient` sends only the single key `d`, so it is not affected.

API changes:

- `@phenyl/http-rules`: new `toQueryStringParams(qsParams: unknown)` (returns `QueryStringParams`, throws a BadRequest `ServerError`) and type `UncheckedHttpRequest` (`EncodedHttpRequest` with `qsParams: unknown`). `ServerLogic#handleRequest` accepts `EncodedHttpRequest | UncheckedHttpRequest` and no longer modifies the request object it receives.
- `@phenyl/lambda-adapter`: `LambdaEvent.queryStringParameters` is `QueryStringParams | null`, and `multiValueQueryStringParameters` is declared; the values are taken from it when present. The adapter reads payload format 1.0 events (REST APIs, or HTTP APIs with `payloadFormatVersion` 1.0); format 2.0 has no `httpMethod` / `path` and joins repeated values with commas.

See "クエリ文字列の非文字列値の拒否" in the migration guide (`docs/migration.md` in the repository).
