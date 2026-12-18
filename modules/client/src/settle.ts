import { createError } from "@phenyl/utils";

/**
 * Maximum number of pulls after a successful push (the follow-up pull of a
 * stale push response, and the catch-up of a discarded push response). A pull
 * whose response is stale (the versionId moved meanwhile, e.g. by a
 * VersionDiff) is retried from the then-current versionId, up to this many
 * attempts in total.
 */
export const MAX_STALE_PUSH_PULL_ATTEMPTS = 3;

export type Settled<T> = { ok: true; result: T } | { ok: false; error: any };

/**
 * The error recorded (with the push tag) when the pull that follows a
 * *successful* push fails or cannot catch up. The shape stays
 * `{ type, at, message }` and `type` / `at` are those of the pull error (a
 * network failure still reads as `NetworkFailed`), but the message says that
 * the push itself succeeded, so that an application does not re-commit it.
 */
export const FOLLOW_UP_PULL_ERROR_PREFIX =
  "Push succeeded, but the follow-up pull failed: ";

/**
 * The error recorded (with the push tag) when the server applied a push but
 * the write of its result threw and whether it landed cannot be observed:
 * the network request tag was already gone (the application replaced the
 * LocalState, e.g. `phenyl/replace`). `type` / `at` are those of the writer
 * exception; the message continues with its message. Either the result was
 * written (the commits are gone) or it was not (the commits are kept, and
 * their operation ids are known to be confirmed: the next push drops them
 * and pulls). In both cases the push itself succeeded: an application must
 * not re-commit on this error (that would apply the operations twice).
 */
export const PUSH_RESULT_WRITE_UNKNOWN_ERROR_PREFIX =
  "Push succeeded, but whether its result was written to the LocalState is unknown: ";

/**
 * A request (or a callback) may reject / throw `null` or `undefined`, which
 * `createError` cannot handle. Replaced by an Error so that the failure is
 * recorded like any other.
 */
export function toError(e: any): any {
  return e ?? new Error("Request failed without an error");
}

export function followUpPullError(e: any): Error {
  const err = createError(toError(e));
  return createError({
    type: err.type,
    at: err.at,
    message: `${FOLLOW_UP_PULL_ERROR_PREFIX}${err.message}. A pull is required to catch up.`,
  } as any);
}

export function pushResultWriteUnknownError(e: any): Error {
  const err = createError(toError(e));
  return createError({
    type: err.type,
    at: err.at,
    message: `${PUSH_RESULT_WRITE_UNKNOWN_ERROR_PREFIX}${err.message}`,
  } as any);
}

/**
 * Awaits `fn()`, catching both rejections and synchronous throws. A missing
 * rejection reason is replaced by an Error (see `toError`).
 */
export async function settle<T>(fn: () => Promise<T>): Promise<Settled<T>> {
  try {
    return { ok: true, result: await fn() };
  } catch (error) {
    return { ok: false, error: toError(error) };
  }
}

/** Synchronous counterpart of `settle`. */
export function settleSync<T>(fn: () => T): Settled<T> {
  try {
    return { ok: true, result: fn() };
  } catch (error) {
    return { ok: false, error: toError(error) };
  }
}
