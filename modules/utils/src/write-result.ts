/**
 * What the server knows about the writes of a request that failed, sent in
 * the error's `detail.writeResult` (ADR-0009):
 *
 * - `"notApplied"`: nothing the request writes was written (the failure
 *   came before any write, or every write was rolled back).
 * - `"unknown"`: some writes may have landed (a failure after or during
 *   the writes, a failed rollback).
 *
 * An error without the mark (an older server, or one that does not know)
 * tells nothing beyond its `type`.
 */
export type WriteResult = "unknown" | "notApplied";

import { createServerError } from "./create-error.js";

/**
 * The thrown Error kept on a payload by `markedServerErrorJSON`.
 *
 * The key keeps the former package name `@phenyl/utils` as it is (the
 * package is now `@phenylene/utils`); it is a registry key, not a module
 * specifier. It was added in 5.0.0 (no 4.x release has it), and the
 * CommonJS and ES module copies of this package must use the same key so
 * that one copy finds the error that the other kept.
 */
const ORIGINAL_ERROR = Symbol.for("@phenyl/utils/markedServerErrorJSON/error");

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value == null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * The mark of `error` (`detail.writeResult`), if it has one.
 */
export function writeResultOf(error: unknown): WriteResult | undefined {
  if (error == null || typeof error !== "object") return undefined;
  const { detail } = error as { detail?: unknown };
  if (!isPlainObject(detail)) return undefined;
  const { writeResult } = detail;
  return writeResult === "unknown" || writeResult === "notApplied"
    ? writeResult
    : undefined;
}

/**
 * Marks `error` with `writeResult` (`detail.writeResult`), merged into its
 * `detail`, and returns it. The type and the message are not changed, so
 * that a client unaware of the mark reads the error as before. An error
 * already marked `"unknown"` keeps its mark; one marked `"notApplied"` is
 * marked `"unknown"` when asked to (an error instance shared by several
 * failures must never read "not applied" for a failure after a write). A
 * thrown value that is not an object (e.g. a string, or `null`) is replaced
 * by an Error with its text. An error whose `detail` is not a plain object
 * (it cannot be merged), or that cannot be modified (frozen), is returned
 * unmarked: a server sends the error with `markedServerErrorJSON`, which
 * marks a copy.
 */
export function markWriteResult<E>(
  error: E,
  writeResult: WriteResult
): E | Error {
  if (error == null || typeof error !== "object") {
    return markWriteResult(
      new Error(error == null ? "Request failed" : String(error)),
      writeResult
    );
  }
  const current = writeResultOf(error);
  if (current === "unknown" || current === writeResult) return error;
  const { detail } = error as { detail?: unknown };
  if (detail != null && !isPlainObject(detail)) return error;
  try {
    (error as { detail?: unknown }).detail = { ...(detail ?? {}), writeResult };
  } catch {
    // A frozen error (strict mode): left unmarked.
  }
  return error;
}

/**
 * The error response payload of a server for `error`, marked with
 * `writeResult` (ADR-0009): a plain object in the wire format of a
 * ServerError (`ok`, `at: "server"`, `type`, `message`, `stack`, `detail`),
 * whatever `error` is, so that the mark survives `JSON.stringify`:
 *
 * - the fields of the error's JSON (its own `toJSON` included) are kept,
 *   with `type` and `message` of the error (`createServerError`);
 * - `detail` is the JSON of the error's detail with `writeResult` set
 *   (any mark it had is replaced); a detail that is not an object once
 *   serialized (e.g. an array or a string) is kept as `detail.value`, and
 *   one that cannot be serialized (e.g. circular) is dropped.
 *
 * `error` itself is not marked, so an instance thrown by several requests
 * carries no mark from one of them to another. (`createServerError` still
 * sets `ok`, `at`, `type` and `toJSON` on an Error that has none, as
 * before.) An Error is kept on the payload under a non-enumerable symbol
 * (not sent over JSON) for `errorOfResponsePayload`.
 */
export function markedServerErrorJSON(
  error: unknown,
  writeResult: WriteResult
): Record<string, unknown> & {
  ok: 0;
  at: "server";
  type: string;
  message: string;
  detail: Record<string, unknown> & { writeResult: WriteResult };
} {
  const serverError = createServerError(
    error != null && typeof error === "object"
      ? (error as Error)
      : new Error(error == null ? "Request failed" : String(error))
  ) as Error & { type: string; detail?: unknown };
  const json = toJSONSafely(serverError);
  const fields = isPlainObject(json) ? json : {};
  const detail =
    fields.detail === undefined && !("detail" in fields)
      ? toJSONSafely(serverError.detail)
      : fields.detail;
  const payload = {
    ...fields,
    ok: 0 as const,
    at: "server" as const,
    type: serverError.type,
    message: String(serverError.message),
    ...(typeof fields.stack === "string"
      ? {}
      : typeof serverError.stack === "string"
        ? { stack: serverError.stack }
        : {}),
    detail: {
      ...(isPlainObject(detail)
        ? detail
        : detail === undefined || detail === null
          ? {}
          : { value: detail }),
      writeResult,
    },
  };
  if (serverError === error) {
    Object.defineProperty(payload, ORIGINAL_ERROR, { value: error });
  }
  return payload;
}

/**
 * The error a client throws for the payload of an error response:
 *
 * - a payload made by `markedServerErrorJSON` in this process (a direct
 *   client, e.g. `PhenylRestApiDirectClient`): a copy of the thrown Error,
 *   of the same class (`instanceof` holds) and with its own properties
 *   (e.g. `code`), with the mark of the payload in its `detail` (merged
 *   into it when it is a plain object, else the `detail` of the payload)
 *   and the payload as its JSON. The thrown Error is not changed.
 *   Limits of the copy: `stack` is copied as a value; methods or getters
 *   that touch `#private` fields throw on it; `Error.isError` /
 *   `util.types.isNativeError` are false for it. A host error whose copy
 *   does not read like the original (e.g. `DOMException`, whose state lives
 *   in internal slots) falls back to `createServerError(payload)`.
 * - any other payload (e.g. one decoded from JSON over HTTP):
 *   `createServerError(payload)`.
 */
export function errorOfResponsePayload(payload: unknown): Error {
  const original =
    payload != null && typeof payload === "object"
      ? (payload as { [ORIGINAL_ERROR]?: unknown })[ORIGINAL_ERROR]
      : undefined;
  if (!(original instanceof Error)) {
    return createServerError(payload as Error);
  }
  const marked = payload as ReturnType<typeof markedServerErrorJSON>;
  const copy = Object.create(Object.getPrototypeOf(original)) as Error;
  for (const key of Reflect.ownKeys(original)) {
    const descriptor = Object.getOwnPropertyDescriptor(original, key);
    if (descriptor == null) continue;
    Object.defineProperty(
      copy,
      key,
      "value" in descriptor
        ? { ...descriptor, writable: true, configurable: true }
        : { ...descriptor, configurable: true }
    );
  }
  const { detail } = original as { detail?: unknown };
  Object.assign(copy, {
    ok: 0,
    at: "server",
    type: marked.type,
    detail: isPlainObject(detail)
      ? { ...detail, writeResult: marked.detail.writeResult }
      : marked.detail,
  });
  Object.defineProperty(copy, "toJSON", {
    configurable: true,
    writable: true,
    value: () => ({ ...marked, detail: { ...marked.detail } }),
  });
  // On V8, `stack` is an own accessor of the original whose getter does not
  // work on another object: copy its value as a data property.
  const stack = readSafely(() => original.stack);
  Object.defineProperty(copy, "stack", {
    configurable: true,
    writable: true,
    enumerable: false,
    value: typeof stack === "string" ? stack : undefined,
  });
  // Host objects (e.g. DOMException) keep their state in internal slots, so a
  // copy of their class throws on `message` / `name`. Fall back to a plain
  // server error whenever the copy does not read like the original.
  if (!isUsableCopy(copy, original)) {
    const fallback = createServerError(payload as Error);
    // Keep e.g. "AbortError" / "TimeoutError" for `e.name` checks.
    const name = readSafely(() => original.name);
    if (typeof name === "string") fallback.name = name;
    return fallback;
  }
  return copy;
}

function readSafely<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

function isUsableCopy(copy: Error, original: Error): boolean {
  try {
    return (
      copy.message === original.message &&
      copy.name === original.name &&
      typeof String(copy) === "string"
    );
  } catch {
    return false;
  }
}

/** `value` as `JSON.stringify` sends it, or undefined if it cannot be. */
function toJSONSafely(value: unknown): unknown {
  if (value === undefined) return undefined;
  try {
    const text = JSON.stringify(value);
    return text === undefined ? undefined : JSON.parse(text);
  } catch {
    return undefined;
  }
}
