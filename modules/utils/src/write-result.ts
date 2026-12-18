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
 * that is already marked keeps its mark (the code nearest to the writes
 * knows best). A thrown value that is not an object (e.g. a string, or
 * `null`) is replaced by an Error with its text. An error whose `detail` is
 * not a plain object (it cannot be merged), or that cannot be modified
 * (frozen), is returned unmarked.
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
  if (writeResultOf(error) !== undefined) return error;
  const { detail } = error as { detail?: unknown };
  if (detail != null && !isPlainObject(detail)) return error;
  try {
    (error as { detail?: unknown }).detail = { ...(detail ?? {}), writeResult };
  } catch {
    // A frozen error (strict mode): left unmarked.
  }
  return error;
}
