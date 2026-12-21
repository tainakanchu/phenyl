import {
  createError,
  createServerError,
  markedServerErrorJSON,
  writeResultOf,
} from "@phenylene/utils";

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

/**
 * The message prefix of the errors about a push (or delete) whose result is
 * unknown (ADR-0009): the request timed out (`requestTimeoutMs`) before its
 * response arrived, or failed with an `InternalServer` error (which may
 * follow an applied write), so the server may or may not have applied it;
 * or a push of the entity was refused because such a push has not been
 * resolved yet.
 * `type` is `InvalidData` (not `NetworkFailed`: this is not a send failure
 * to retry). The commits are kept and are not sent again until the late
 * response arrives (or the entity is followed again): an application must
 * not re-commit on this error (that may apply the operations twice).
 */
export const PUSH_RESULT_UNKNOWN_ERROR_PREFIX =
  "The result of the push is unknown: ";

/** `PUSH_RESULT_UNKNOWN_ERROR_PREFIX` for a delete. */
export const DELETE_RESULT_UNKNOWN_ERROR_PREFIX =
  "The result of the delete is unknown: ";

/**
 * The message prefix of the error a pull rejects with (or a follow-up pull
 * fails with) when it timed out (`requestTimeoutMs`). `type` is
 * `NetworkFailed`: a pull changes nothing on the server and may be retried.
 */
export const REQUEST_TIMEOUT_ERROR_PREFIX = "The request timed out: ";

export function requestTimeoutError(method: string, ms: number): Error {
  return createError({
    type: "NetworkFailed",
    at: "local",
    message: `${REQUEST_TIMEOUT_ERROR_PREFIX}no response to the ${method} request within ${ms} ms.`,
  } as any);
}

export function pushTimedOutError(ms: number): Error {
  return createError({
    type: "InvalidData",
    at: "local",
    message: `${PUSH_RESULT_UNKNOWN_ERROR_PREFIX}no response within ${ms} ms; the server may have applied it. The commits are kept and are not pushed again until its response arrives (or resolveUnknown, or the entity is followed again). Do not commit them again.`,
  } as any);
}

/**
 * The error recorded when a push is refused because of an earlier push
 * (`kind: "push"`) or delete (`kind: "delete"`) of the entity whose result
 * is unknown.
 */
export function pushRefusedError(kind: "push" | "delete" = "push"): Error {
  return createError({
    type: "InvalidData",
    at: "local",
    message:
      kind === "push"
        ? `${PUSH_RESULT_UNKNOWN_ERROR_PREFIX}an earlier push of this entity timed out (or failed with an internal server error) and its result is unknown; nothing was sent. Push again once its response has arrived (or resolveUnknown, or follow the entity again).`
        : `${DELETE_RESULT_UNKNOWN_ERROR_PREFIX}an earlier delete of this entity timed out (or failed with an internal server error) and its result is unknown; the push was not sent. Push again once its response has arrived (or resolveUnknown, or follow the entity again).`,
  } as any);
}

/**
 * The error recorded when the late response of a timed-out delete failed
 * without a server answer: the result is still unknown.
 */
export function deleteLateFailureError(e: any): Error {
  const err = createError(toError(e));
  return createError({
    type: "InvalidData",
    at: "local",
    message: `${DELETE_RESULT_UNKNOWN_ERROR_PREFIX}the late response of a timed-out delete failed on the client (${err.message}); the server may have deleted the entity. Pushes of the entity are refused until a pull tells (or resolveUnknown, or the entity is followed again).`,
  } as any);
}

export function deleteTimedOutError(ms: number): Error {
  return createError({
    type: "InvalidData",
    at: "local",
    message: `${DELETE_RESULT_UNKNOWN_ERROR_PREFIX}no response within ${ms} ms; the server may have deleted the entity. It stays followed until the response arrives, and its pushes are refused meanwhile.`,
  } as any);
}

/**
 * The host's timer functions (every supported runtime has them; the
 * package is compiled without DOM / Node typings).
 */
type TimerHandle = unknown;
export const timers = globalThis as unknown as {
  setTimeout(callback: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
};

/** What `raceTimeout` resolves with when the timer fires first. */
export const TIMED_OUT: unique symbol = Symbol("timed out");

/**
 * Resolves with the settled `request`, or with `TIMED_OUT` when it has not
 * settled within `ms` (the request goes on; the caller keeps `request` for
 * its late result). The timer is cleared when the request wins.
 */
export async function raceTimeout<T>(
  request: Promise<Settled<T>>,
  ms: number
): Promise<Settled<T> | typeof TIMED_OUT> {
  let timer: TimerHandle;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = timers.setTimeout(() => resolve(TIMED_OUT), ms);
  });
  try {
    return await Promise.race([request, timeout]);
  } finally {
    timers.clearTimeout(timer);
  }
}

/**
 * Whether `error` (a thrown error or `state.error`) is an error that a
 * server sent: a PhenylError with `at: "server"` and a server error type,
 * as `PhenylRestApiClient` makes from a decoded error response. Errors made
 * on the client (`NetworkFailed`, a `SyntaxError` from a non-JSON body,
 * anything without `at: "server"`) are not: the request may have reached
 * the server and been applied.
 */
export function isServerError(error: unknown): boolean {
  if (error == null || typeof error !== "object") return false;
  const e = error as { at?: unknown; type?: unknown };
  return (
    e.at === "server" &&
    typeof e.type === "string" &&
    SERVER_ERROR_TYPES.has(e.type)
  );
}

/**
 * Whether `error` is a server error that proves the request was not
 * applied (ADR-0009): an error the server sent (`isServerError`) marked
 * `detail.writeResult: "notApplied"`, or an unmarked one of any type but
 * `InternalServer`. An error marked `"unknown"` and an unmarked
 * `InternalServer` error (an older server, which sends it for any
 * unexpected failure, also after an applied write) do not: the push /
 * delete has an unknown result, as after a timeout.
 */
export function isServerRejection(error: unknown): boolean {
  if (!isServerError(error)) return false;
  const mark = writeResultOf(error);
  if (mark !== undefined) return mark === "notApplied";
  return (error as { type: unknown }).type !== "InternalServer";
}

/**
 * Public name of `isServerRejection`: whether `error` (a `failed` outcome's
 * error, or a rejection) is an error the server sent that proves the
 * request was not applied, by its `detail.writeResult` mark ("notApplied")
 * or, unmarked, by its type (anything but `InternalServer`). Its
 * operations may be pushed again.
 *
 * Not for `state.error`: the LocalState keeps `{ type, at, message,
 * actionTag }` only, so the mark is lost there (a marked `InternalServer`
 * reads as unmarked). In `state.error`, a server error recorded for a push
 * / delete always means "not applied" (an unknown result is recorded as a
 * result-unknown error instead: `isPushResultUnknownError` /
 * `isDeleteResultUnknownError`).
 */
export function isNotAppliedError(error: unknown): boolean {
  return isServerRejection(error);
}

/**
 * The error of a push / delete whose unknown result a pull proved not
 * applied (`SyncEngine.verifyAnswered`): a copy of the server error marked
 * `detail.writeResult: "notApplied"` (`isNotAppliedError` is true on it),
 * the original being left as it is. Any other error is returned as it is.
 */
export function provenNotAppliedError<E>(error: E): E {
  if (!isServerError(error)) return error;
  return createServerError(
    markedServerErrorJSON(error, "notApplied") as any
  ) as unknown as E;
}

/**
 * Whether a failed push / delete has an unknown result although the server
 * answered: an error marked `"unknown"`, or an unmarked `InternalServer`
 * error (see `isServerRejection`).
 */
export function isUnknownServerFailure(error: unknown): boolean {
  return isServerError(error) && !isServerRejection(error);
}

function messageOf(e: any): string {
  return createError(toError(e)).message;
}

/**
 * The error recorded when a push fails with a server error that leaves its
 * result unknown (`isUnknownServerFailure`; timely or late) and the pull
 * that verifies it could not tell (see `SyncEngine.verifyAnswered`).
 */
export function pushServerFailureUnknownError(e: any): Error {
  return createError({
    type: "InvalidData",
    at: "local",
    message: `${PUSH_RESULT_UNKNOWN_ERROR_PREFIX}the server failed with an internal error (${messageOf(
      e
    )}); it may have applied the push. The commits are kept and are not pushed again until a pull shows that it was not applied (or resolveUnknown, or the entity is followed again). Do not commit them again.`,
  } as any);
}

/** `pushServerFailureUnknownError` for a delete. */
export function deleteServerFailureUnknownError(e: any): Error {
  return createError({
    type: "InvalidData",
    at: "local",
    message: `${DELETE_RESULT_UNKNOWN_ERROR_PREFIX}the server failed with an internal error (${messageOf(
      e
    )}); it may have deleted the entity. Pushes of the entity are refused until a pull tells (or resolveUnknown, or the entity is followed again).`,
  } as any);
}

const SERVER_ERROR_TYPES = new Set([
  "BadRequest",
  "Unauthorized",
  "Forbidden",
  "NotFound",
  "InternalServer",
]);

function messageStartsWith(error: unknown, prefix: string): boolean {
  if (error == null || typeof error !== "object") return false;
  try {
    const { message } = error as { message?: unknown };
    return typeof message === "string" && message.startsWith(prefix);
  } catch {
    // A `message` getter that throws: not one of these errors.
    return false;
  }
}

/**
 * Whether `error` (e.g. `state.error`) says that the result of a push is
 * unknown (ADR-0009): a push timed out, its late response failed without a
 * server answer, or a push was refused because of such a push. Do not
 * commit the operations again on this error.
 */
export function isPushResultUnknownError(error: unknown): boolean {
  return messageStartsWith(error, PUSH_RESULT_UNKNOWN_ERROR_PREFIX);
}

/**
 * Whether `error` says that the result of a delete is unknown (ADR-0009),
 * or that a push was refused because of such a delete.
 */
export function isDeleteResultUnknownError(error: unknown): boolean {
  return messageStartsWith(error, DELETE_RESULT_UNKNOWN_ERROR_PREFIX);
}

/**
 * Whether `error` is the error of a follow-up pull after a successful push
 * (the push itself succeeded; a pull is needed to catch up).
 */
export function isFollowUpPullError(error: unknown): boolean {
  return messageStartsWith(error, FOLLOW_UP_PULL_ERROR_PREFIX);
}

/**
 * Whether `error` says that a push succeeded but whether its result was
 * written to the LocalState is unknown.
 */
export function isPushResultWriteUnknownError(error: unknown): boolean {
  return messageStartsWith(error, PUSH_RESULT_WRITE_UNKNOWN_ERROR_PREFIX);
}

/**
 * Whether `error` is the error a pull rejected with because it timed out
 * (`requestTimeoutMs`).
 */
export function isRequestTimeoutError(error: unknown): boolean {
  return messageStartsWith(error, REQUEST_TIMEOUT_ERROR_PREFIX);
}

/**
 * The error recorded when a push response is malformed (not a push result):
 * the server answered, but whether it applied the push is unknown. Blocks
 * the entity like an unknown server failure (verified by a pull).
 */
export function pushMalformedResponseError(): Error {
  return createError({
    type: "InvalidData",
    at: "local",
    message: `${PUSH_RESULT_UNKNOWN_ERROR_PREFIX}the push response is malformed; whether the server applied the push is unknown. The commits are kept and are not pushed again until a pull shows that it was not applied (or resolveUnknown, or the entity is followed again). Do not commit them again.`,
  } as any);
}

/**
 * The error recorded when the late response of a timed-out push failed
 * without a server answer (e.g. `NetworkFailed`, or a body that could not
 * be decoded): the result is still unknown.
 */
export function pushLateFailureError(e: any): Error {
  const err = createError(toError(e));
  return createError({
    type: "InvalidData",
    at: "local",
    message: `${PUSH_RESULT_UNKNOWN_ERROR_PREFIX}the late response of a timed-out push failed on the client (${err.message}); the server may have applied it. The commits are kept and are not pushed again (resolveUnknown, or follow the entity again, to push). Do not commit them again.`,
  } as any);
}
