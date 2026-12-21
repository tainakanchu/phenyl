/*eslint-env node*/
import {
  GeneralCustomRequestHandler,
  EncodedHttpRequest,
  EncodedHttpResponse,
  GeneralResponseData,
  PathModifier,
  GeneralRestApiHandler,
  GeneralServerParams,
  GeneralRestApiClient,
} from "@phenylene/interfaces";
import { createDirectClient, createServerError } from "@phenylene/utils";

import decodeRequest from "./decode-request.js";
import encodeResponse from "./encode-response.js";
import { isApiRequest } from "./encode-request.js";
import {
  toQueryStringParams,
  UncheckedHttpRequest,
} from "./query-string-params.js";

/**
 *
 */
export default class ServerLogic {
  /**
   * Instance containing API logic invoked via run().
   * PhenylRestApi instance is expected.
   */
  restApiHandler: GeneralRestApiHandler;

  /**
   * (path: string) => string
   * Real server path to regular path.
   * The argument is path string, start with "/api/".
   * e.g. (path) => path.slice(5)
   */
  modifyPath: PathModifier;

  /**
   * Custom Request Handler.
   * Receive non-API HTTP request and return HTTP response.
   *  (non-API Request: request whose path doesn't start with "/api/")
   * Response can be any type, like HTML/CSS/JavaScript/Image.
   *
   * Intended Use: Web page. Don't use this function as API.
   * Example: Rich API explorer like swagger.
   *
   * The second argument "restApiClient" is a client to access directly to PhenylRestApi (bypass HTTP).
   */
  customRequestHandler: GeneralCustomRequestHandler;

  /**
   * A client for the rest api of the given restApiHandler.
   */
  restApiClient: GeneralRestApiClient;

  constructor(params: GeneralServerParams) {
    this.restApiHandler = params.restApiHandler;
    this.modifyPath = params.modifyPath || ((path) => path);
    this.customRequestHandler = params.customRequestHandler || notFoundHandler;
    this.restApiClient = createDirectClient(this.restApiHandler);
  }

  /**
   * Handle request to get response.
   * If modified path starts with "/api/", it will invoke GeneralRestApiHandler#handleRequestData().
   * Otherwise, it will invoke registered customRequestHandler.
   *
   * The query string params may be passed as the HTTP framework parsed them
   * (an EncodedHttpRequest is an UncheckedHttpRequest too): a non-string
   * value (a repeated or nested key) gets a 400 BadRequest error response,
   * whatever the path.
   *
   * The given request is not modified. customRequestHandler receives a
   * shallow copy of it (with checked qsParams; headers and parsedBody are the
   * same objects). An API request is decoded from such a copy, with the
   * modified path.
   */
  async handleRequest(
    request: UncheckedHttpRequest
  ): Promise<EncodedHttpResponse> {
    let encodedHttpRequest: EncodedHttpRequest;
    try {
      encodedHttpRequest = checkQueryStringParams(request);
    } catch (err) {
      return encodeResponse({
        type: "error",
        payload: createServerError(err as Error),
      });
    }
    const modifiedPath = this.modifyPath(encodedHttpRequest.path) || ""; // Check if modified path start with "/api/"

    return isApiRequest(modifiedPath)
      ? await this.handleApiRequest(
          Object.assign(encodedHttpRequest, {
            path: modifiedPath,
          })
        ) //  "path" is modifiedPath here.
      : await this.handleCustomRequest(encodedHttpRequest); //  "path" is original path here.
  }

  /**
   * @private
   * Invoke GeneralRestApiHandler#handleRequestData().
   */
  async handleApiRequest(encodedHttpRequest: EncodedHttpRequest) {
    let responseData: GeneralResponseData;

    try {
      // 1. Decoding Request
      const requestData = decodeRequest(encodedHttpRequest);

      // 2. Invoking PhenylRestApi
      responseData = await this.restApiHandler.handleRequestData(requestData);
    } catch (err: any) {
      responseData = {
        type: "error",
        payload: createServerError(err),
      };
    }

    // 3. Encoding Response
    return encodeResponse(responseData);
  }

  /**
   * @private
   * Run custom request registered.
   * Note that encodedHttpRequest.path is originalPath ( not equal to the modified path by this.modifyPath()).
   */
  async handleCustomRequest(encodedHttpRequest: EncodedHttpRequest) {
    try {
      const customResponse = await this.customRequestHandler(
        encodedHttpRequest,
        this.restApiClient
      );
      return customResponse;
    } catch (err) {
      // TODO: Show error in development environment.
      const body = "Internal Server Error.";
      return createPlainTextResponse(body, 500);
    }
  }
}

/**
 * @private
 * The request with its query string params checked by toQueryStringParams()
 * (which throws a BadRequest ServerError).
 */
function checkQueryStringParams(
  request: UncheckedHttpRequest
): EncodedHttpRequest {
  const { qsParams, ...rest } = request;
  const checked = toQueryStringParams(qsParams);
  return checked === undefined ? rest : { ...rest, qsParams: checked };
}

/**
 * @private
 * Default value of ServerLogic#handleCustomRequest().
 * Return 404 response.
 */
async function notFoundHandler(
  encodedHttpRequest: EncodedHttpRequest
): Promise<EncodedHttpResponse> {
  const { path } = encodedHttpRequest;
  const body = `Not Found.\nThe requested URL "${path}" is not found on this server.`;
  return createPlainTextResponse(body, 404);
}

/**
 * @private
 * Create plain text response from the body.
 */
function createPlainTextResponse(
  body: string,
  statusCode: number
): EncodedHttpResponse {
  return {
    body,
    statusCode,
    headers: {
      "content-length": Buffer.byteLength(body).toString(),
      "content-type": "text/plain",
    },
  };
}
