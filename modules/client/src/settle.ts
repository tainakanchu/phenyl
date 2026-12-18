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
