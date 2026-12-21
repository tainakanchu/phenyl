---
"@phenylene/http-rules": major
"@phenylene/express": major
"@phenylene/http-server": major
"@phenylene/lambda-adapter": major
---

**Breaking (wire protocol):** a request whose query string has a non-string value is rejected with **400 `BadRequest`**, with the usual error body (`{type: "error", payload: {ok: 0, at: "server", type: "BadRequest", message, stack}}`, no `writeResult`), and nothing is executed.

- A repeated key (`?sessionId=a&sessionId=b`, `?d=...&d=...`, any other key) is rejected by the Express middlewares, `@phenylene/http-server` and `@phenylene/lambda-adapter`. Before, a repeated `d` failed with 500, a repeated unknown key was ignored, and `@phenylene/lambda-adapter` silently used the last value.
- A bracketed key that Express's query parser turns into an object or array (`?d[x]=1`) is rejected by the Express middlewares, even when it is not repeated and even when Phenyl does not read it (`?x[]=1` or `?filter[a]=1`, which used to be ignored with 200). `@phenylene/http-server` and API Gateway do not nest such keys: `"d[x]"` stays an unknown string key and is ignored as before.
- `ServerLogic#handleRequest` checks the query before dispatching, so non-API paths (`customRequestHandler`) get the same 400.

`PhenylHttpClient` sends only the single key `d`, so it is not affected.

API changes:

- `@phenylene/http-rules`: new `toQueryStringParams(qsParams: unknown): QueryStringParams | undefined` (throws a BadRequest `ServerError`) and type `UncheckedHttpRequest` (`EncodedHttpRequest` with `qsParams: unknown`). `ServerLogic#handleRequest` takes an `UncheckedHttpRequest` (an `EncodedHttpRequest` still fits), so `Parameters<ServerLogic["handleRequest"]>[0]` is no longer assignable to `EncodedHttpRequest`: a possible compile break. It no longer modifies the request it receives (it used to overwrite the `path` of an API request); `customRequestHandler` receives a shallow copy.
- `@phenylene/lambda-adapter`: `LambdaEvent.queryStringParameters` is `QueryStringParams | null` (a possible compile break for code that reads it without a null check), and `multiValueQueryStringParameters` is declared; a key takes its values from it when it has some there, otherwise from `queryStringParameters`. The adapter reads payload format 1.0 events (REST APIs, or HTTP APIs with `payloadFormatVersion` 1.0); format 2.0 has no `httpMethod` / `path` and joins repeated values with commas.

See "クエリ文字列の非文字列値の拒否" in the migration guide (`docs/migration.md` in the repository).
