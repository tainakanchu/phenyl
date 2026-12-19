import { describe, it, expect } from "vitest";
import {
  GeneralRequestData,
  GeneralRestApiHandler,
  ServerParams,
} from "@phenyl/interfaces";
import { createLambdaHandler, LambdaEvent } from "../src/index";

/**
 * A handler that records the decoded request data and answers with a fixed
 * response. (handleRequestData is generic over the method; a stub cannot
 * satisfy that signature without a cast.)
 */
function createEchoHandler(
  received: GeneralRequestData[]
): ServerParams<any>["restApiHandler"] {
  const handler: GeneralRestApiHandler = {
    async handleRequestData(reqData: GeneralRequestData) {
      received.push(reqData);
      return {
        type: "get",
        payload: { entity: { id: "echo" }, versionId: null },
      };
    },
  };
  return handler as ServerParams<any>["restApiHandler"];
}

function createEvent(overrides: Partial<LambdaEvent>): LambdaEvent {
  return {
    resource: "/{proxy+}",
    path: "/api/diary/find",
    httpMethod: "GET",
    headers: {},
    queryStringParameters: {},
    pathParameters: {},
    requestContext: {
      accountId: "123456789012",
      resourceId: "r1",
      stage: "test",
      requestId: "req-1",
      identity: {},
      resourcePath: "/{proxy+}",
      httpMethod: "GET",
      apiId: "api-1",
    },
    body: "",
    isBase64Encoded: false,
    ...overrides,
  };
}

async function invoke(event: LambdaEvent, received: GeneralRequestData[]) {
  const handler = createLambdaHandler({
    restApiHandler: createEchoHandler(received),
  });
  return new Promise<any>((resolve, reject) => {
    handler(event, {}, (err, result) => (err ? reject(err) : resolve(result)));
  });
}

describe("createLambdaHandler", () => {
  it("decodes the query string parameters of a GET request", async () => {
    const received: GeneralRequestData[] = [];
    const d = JSON.stringify({ entityName: "diary", where: {} });
    const response = await invoke(
      createEvent({
        queryStringParameters: { d, sessionId: "s1" },
      }),
      received
    );
    expect(response.statusCode).toBe(200);
    expect(received).toEqual([
      {
        method: "find",
        payload: { entityName: "diary", where: {} },
        sessionId: "s1",
      },
    ]);
  });

  it("accepts an event without query string parameters", async () => {
    const received: GeneralRequestData[] = [];
    const response = await invoke(
      createEvent({ path: "/api/diary/d1" }),
      received
    );
    expect(response.statusCode).toBe(200);
    expect(received).toEqual([
      { method: "get", payload: { entityName: "diary", id: "d1" } },
    ]);
  });
});
