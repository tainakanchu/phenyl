import { EncodedHttpRequest, QueryStringParams } from "@phenylene/interfaces";
import { createServerError } from "@phenylene/utils";

/**
 * An EncodedHttpRequest whose query string params are as an HTTP framework
 * parsed them, not checked yet: express (qs) parses a repeated key
 * (`?a=1&a=2`) into an array and a bracketed key (`?a[b]=1`) into an object,
 * Node's querystring parses a repeated key into an array.
 * `ServerLogic#handleRequest()` accepts it and checks the params with
 * `toQueryStringParams()`.
 */
export type UncheckedHttpRequest = Omit<EncodedHttpRequest, "qsParams"> & {
  qsParams?: unknown;
};

/**
 * Check query string params parsed by an HTTP framework and return them as
 * QueryStringParams (`undefined` when there are none).
 *
 * Every value must be a string. Otherwise (a repeated key or a nested key,
 * see UncheckedHttpRequest) a BadRequest ServerError (400) is thrown, so that
 * no adapter silently takes the first or last of several values.
 */
export function toQueryStringParams(
  qsParams: unknown
): QueryStringParams | undefined {
  if (qsParams == null) {
    return undefined;
  }
  if (typeof qsParams !== "object" || Array.isArray(qsParams)) {
    throw createServerError(
      "Invalid query string: the parsed query string is not a key-value object.",
      "BadRequest"
    );
  }
  for (const [name, value] of Object.entries(qsParams)) {
    if (typeof value !== "string") {
      throw createServerError(
        `Invalid query string: the value of ${JSON.stringify(
          name
        )} is not a single string. Repeated keys (?a=1&a=2) and nested keys (?a[b]=1) are not allowed.`,
        "BadRequest"
      );
    }
  }
  return qsParams as QueryStringParams;
}
