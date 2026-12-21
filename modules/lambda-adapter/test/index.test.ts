import { describe, it, expect } from "vitest";
import {
  GeneralRequestData,
  GeneralRestApiHandler,
  ServerParams,
} from "@phenylene/interfaces";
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
    queryStringParameters: null,
    multiValueQueryStringParameters: null,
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
        multiValueQueryStringParameters: { d: [d], sessionId: ["s1"] },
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

  // API Gateway (REST API) puts the last value of a repeated key in
  // queryStringParameters and every value in multiValueQueryStringParameters.
  it("responds 400 BadRequest to a repeated key", async () => {
    for (const [name, values] of [
      ["sessionId", ["a", "b"]],
      ["d", ['{"where":{}}', '{"where":{"id":"x"}}']],
      ["x", ["1", "1"]],
    ] as const) {
      const received: GeneralRequestData[] = [];
      const response = await invoke(
        createEvent({
          queryStringParameters: { [name]: values[values.length - 1] },
          multiValueQueryStringParameters: { [name]: [...values] },
        }),
        received
      );
      expect(received).toEqual([]);
      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body)).toMatchObject({
        type: "error",
        payload: {
          ok: 0,
          at: "server",
          type: "BadRequest",
          message: expect.stringContaining(`"${name}"`),
        },
      });
    }
  });

  it("uses queryStringParameters when there are no multi-value ones", async () => {
    const received: GeneralRequestData[] = [];
    const response = await invoke(
      createEvent({ queryStringParameters: { sessionId: "s1" } }),
      received
    );
    expect(response.statusCode).toBe(200);
    expect(received[0]).toMatchObject({ sessionId: "s1" });
  });

  it("keeps a bracketed key as a string key (API Gateway does not nest)", async () => {
    const received: GeneralRequestData[] = [];
    const response = await invoke(
      createEvent({
        path: "/api/diary/d1",
        queryStringParameters: { "d[x]": "1" },
        multiValueQueryStringParameters: { "d[x]": ["1"] },
      }),
      received
    );
    expect(response.statusCode).toBe(200);
    expect(received).toEqual([
      { method: "get", payload: { entityName: "diary", id: "d1" } },
    ]);
  });

  // Hand-made events (tests, other event sources) may fill only one of the
  // two maps: a key missing from multiValueQueryStringParameters (or null
  // there) keeps its value from queryStringParameters.
  it("falls back to queryStringParameters for a key absent from the multi-value map", async () => {
    for (const multi of [{}, { other: ["1"] }, { sessionId: null }]) {
      const received: GeneralRequestData[] = [];
      const response = await invoke(
        createEvent({
          queryStringParameters: { sessionId: "s1" },
          multiValueQueryStringParameters: multi as unknown as {
            [key: string]: string[];
          },
        }),
        received
      );
      expect(response.statusCode).toBe(200);
      expect(received[0]).toMatchObject({ sessionId: "s1" });
    }
  });

  it("treats a null value in the multi-value map as absent", async () => {
    const received: GeneralRequestData[] = [];
    const response = await invoke(
      createEvent({
        path: "/api/diary/d1",
        queryStringParameters: null,
        multiValueQueryStringParameters: { x: null } as unknown as {
          [key: string]: string[];
        },
      }),
      received
    );
    expect(response.statusCode).toBe(200);
    expect(received).toEqual([
      { method: "get", payload: { entityName: "diary", id: "d1" } },
    ]);
  });
});
