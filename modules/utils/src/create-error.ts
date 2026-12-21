import {
  ErrorDetail,
  ErrorLocation,
  LocalError,
  LocalErrorType,
  PhenylError,
  PhenylErrorType,
  ServerError,
  ServerErrorType,
} from "@phenylene/interfaces";

/**
 * The Error instance that createError() decorates in place.
 * Every PhenylError property is optional until createError() has set it.
 */
type PhenylErrorInstance = Error & {
  ok?: 0;
  at?: ErrorLocation;
  type?: PhenylErrorType;
  detail?: unknown;
  toJSON?: () => PhenylError;
};

/**
 * What createError() reads from its argument: an Error, a PhenylError
 * (or its JSON) or an ErrorDetail.
 */
type ErrorSource = {
  message: string;
  stack?: string;
  at?: ErrorLocation;
  type?: PhenylErrorType;
  detail?: unknown;
};

const toJSONs = {
  server: function toServerErrorJSON(
    this: PhenylErrorInstance & { type: ServerErrorType }
  ): ServerError {
    return {
      ok: 0,
      at: "server",
      type: this.type,
      message: this.message,
      stack: this.stack,
      detail: this.detail,
    };
  },

  local: function toLocalErrorJSON(
    this: PhenylErrorInstance & { type: LocalErrorType }
  ): LocalError {
    return {
      ok: 0,
      at: "local",
      type: this.type,
      message: this.message,
      stack: this.stack,
      detail: this.detail,
    };
  },
};

const guessErrorTypes = {
  server: function guessServerErrorType(error: Error): ServerErrorType {
    if (error.constructor === Error) {
      return "BadRequest";
    }

    return "InternalServer";
  },
  local: function guessLocalErrorType(error: Error): LocalErrorType {
    if (error.constructor === Error) {
      return "InvalidData";
    }

    return "CodeProblem";
  },
  /**
   * Create a PhenylError.
   * Phenyl error is instanceof Error.
   * Phenyl error implements interface of PhenylError.
   */
};

export function createError<D extends Object = Object>(
  error: Error | PhenylError<D> | string | ErrorDetail<D>,
  _type?: PhenylErrorType | null,
  defaultLocation?: ErrorLocation
): PhenylError<D> & Error;
// The implementation signature is not part of the declaration output.
export function createError(
  error: ErrorSource | string,
  _type?: PhenylErrorType | null,
  defaultLocation: ErrorLocation = "local"
): PhenylErrorInstance {
  if (typeof error === "string") {
    return createError(new Error(error), _type, defaultLocation);
  }

  const e: PhenylErrorInstance =
    error instanceof Error ? error : new Error(error.message);

  if (error.stack) e.stack = error.stack;

  e.ok = 0;

  e.at = error.at || defaultLocation;

  e.type = error.type || _type || guessErrorTypes[e.at](e);

  if (e.toJSON == null) {
    Object.defineProperty(e, "toJSON", {
      value: toJSONs[e.at],
    });
  }

  if (error.detail) e.detail = error.detail;

  return e;
}

/**
 * Create a ServerError (Error in Node.js).
 */
export function createServerError<D extends Object = Object>(
  error: Error | ServerError<D> | string,
  _type?: ServerErrorType
): ServerError<D> & Error {
  // createError() keeps `error.at` when the argument already has one, so a
  // LocalError passed here stays local; the return type assumes it does not.
  return createError<D>(error, _type, "server") as ServerError<D> & Error;
}

/**
 * Create a LocalError (Error in browser, React Native, etc...).
 */
export function createLocalError<D extends Object = Object>(
  error: Error | LocalError<D> | string,
  _type?: LocalErrorType
): LocalError<D> & Error {
  // createError() keeps `error.at` when the argument already has one, so a
  // ServerError passed here stays a server error; the return type assumes it
  // does not.
  return createError<D>(error, _type, "local") as LocalError<D> & Error;
}
