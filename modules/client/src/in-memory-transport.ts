import {
  EncodedHttpRequest,
  ErrorResponseData,
  EveryNameOf,
  GeneralRestApiHandler,
  GeneralTypeMap,
  RequestDataWithTypeMapForResponse,
  RequestMethodName,
  ResponseDataWithTypeMap,
} from "@phenylene/interfaces";
import { PhenylRestApiClient } from "@phenylene/utils";
import {
  decodeResponse,
  encodeRequest,
  ServerLogic,
} from "@phenylene/http-rules";
import { timers } from "./settle.js";

export type InMemoryTransportOptions = {
  /**
   * Milliseconds each request waits before it reaches the server, and each
   * response before it reaches the client (e.g. to see `network.requests`
   * in an offline demo). Default 0: no timer at all (the request is still
   * asynchronous).
   */
  latencyMs?: number;
};

/**
 * A `RestApiClient` (and so a `SyncTransport`) that talks to a server-side
 * `PhenylRestApi` (anything with `handleRequestData`) in the same process,
 * over the same encoding as HTTP: a request is encoded as
 * `PhenylHttpClient` encodes it (`encodeRequest` of `@phenylene/http-rules`),
 * copied through `JSON.stringify` / `JSON.parse` (what crosses the wire),
 * handled by the `ServerLogic` the HTTP servers use (decoding, error
 * responses), and the response is decoded from its JSON body as
 * `PhenylHttpClient` does. So operations that do not survive JSON (Date,
 * `undefined`, functions, class instances) arrive at the server as they
 * would over HTTP, server errors reject with the same error objects, and
 * nothing is shared by reference between client and server.
 *
 * Intended for tests and offline demos; it never fails with `NetworkFailed`
 * (there is no network).
 */
export class PhenylInMemoryTransport<
  TM extends GeneralTypeMap = GeneralTypeMap,
> extends PhenylRestApiClient<TM> {
  private readonly logic: ServerLogic;
  private readonly latencyMs: number;

  constructor(
    restApiHandler: GeneralRestApiHandler,
    options: InMemoryTransportOptions = {}
  ) {
    super();
    this.logic = new ServerLogic({ restApiHandler });
    this.latencyMs = options.latencyMs ?? 0;
  }

  /** @override */
  async handleRequestData<
    MN extends RequestMethodName,
    N extends EveryNameOf<TM, MN>,
  >(
    reqData: RequestDataWithTypeMapForResponse<TM, MN, N>
  ): Promise<ResponseDataWithTypeMap<TM, MN, N> | ErrorResponseData> {
    const request = jsonCopy(encodeRequest(reqData)) as EncodedHttpRequest;
    await this.wait();
    const response = await this.logic.handleRequest(request);
    await this.wait();
    const body =
      typeof response.body === "string"
        ? JSON.parse(response.body)
        : jsonCopy(response.body);
    // The response is typed by the request, as in PhenylHttpClient.
    return decodeResponse({ ...response, body }) as
      ResponseDataWithTypeMap<TM, MN, N> | ErrorResponseData;
  }

  private wait(): Promise<void> {
    const ms = this.latencyMs;
    return ms > 0
      ? new Promise((resolve) => timers.setTimeout(resolve, ms))
      : Promise.resolve();
  }
}

/**
 * A transport to a `PhenylRestApi` in the same process, with the HTTP
 * encoding and a JSON round-trip of every request and response (see
 * `PhenylInMemoryTransport`). For tests and offline demos:
 *
 *   const client = createClient<TM>({
 *     transport: createInMemoryTransport<TM>(new PhenylRestApi(...)),
 *   });
 */
export function createInMemoryTransport<
  TM extends GeneralTypeMap = GeneralTypeMap,
>(
  restApiHandler: GeneralRestApiHandler,
  options?: InMemoryTransportOptions
): PhenylInMemoryTransport<TM> {
  return new PhenylInMemoryTransport<TM>(restApiHandler, options);
}

function jsonCopy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}
