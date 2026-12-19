import { ServerLogic, UncheckedHttpRequest } from "@phenyl/http-rules";

import {
  HttpMethod,
  QueryStringParams,
  ServerParams,
} from "@phenyl/interfaces";

export type LambdaCallback = (err?: Error | null, result?: any) => void;
export type LambdaHandler = (
  event: LambdaEvent,
  context: LambdaContext,
  cb: LambdaCallback
) => any;

export type LambdaEvent = {
  resource: string;
  path: string;
  httpMethod: HttpMethod;
  headers: { [key: string]: string };
  /**
   * The query string (API Gateway REST API, proxy integration): the last
   * value of a repeated key, null when there is no query string.
   */
  queryStringParameters: QueryStringParams | null;
  /** Every value of each key (null when there is no query string). */
  multiValueQueryStringParameters?: { [key: string]: string[] } | null;
  pathParameters: { [key: string]: string };
  requestContext: {
    accountId: string;
    resourceId: string;
    stage: string;
    requestId: string;
    identity: Object;
    resourcePath: string;
    httpMethod: HttpMethod;
    apiId: string;
  };
  body: string;
  isBase64Encoded: boolean;
};

export type LambdaContext = Object;

/**
 * This adapter runs the following three steps.
 * 1. Prepare EncodedHttpRequest.
 * 2. Invoke ServerLogic.
 * 3. Return EncodedHttpResponse using callback.
 */
export const createLambdaHandler = (
  params: ServerParams<any>
): LambdaHandler => {
  return async (
    event: LambdaEvent,
    context: LambdaContext,
    cb: LambdaCallback
  ): Promise<void> => {
    /**
     * Universal server logic.
     * Offers the flow: EncodedHttpRequest => EncodedHttpResponse
     */
    const logic = new ServerLogic(params);

    const encodedHttpRequest: UncheckedHttpRequest = {
      method: event.httpMethod,
      path: event.path,
      body: event.body,
      headers: event.headers,
      qsParams: getQueryStringParams(event),
    };
    const encodedHttpResponse = await logic.handleRequest(encodedHttpRequest);

    cb(null, encodedHttpResponse);
  };
};

/**
 * @private
 * The query string params of the event, as ServerLogic expects them
 * unchecked. queryStringParameters holds only the last value of a repeated
 * key, so the values come from multiValueQueryStringParameters when present:
 * a repeated key stays an array, which ServerLogic rejects (400 BadRequest)
 * like the other adapters do.
 */
function getQueryStringParams(event: LambdaEvent): unknown {
  const multi = event.multiValueQueryStringParameters;
  if (multi == null) {
    return event.queryStringParameters;
  }
  return Object.fromEntries(
    Object.entries(multi).map(([key, values]) => [
      key,
      values.length === 1 ? values[0] : values,
    ])
  );
}
