import { describe, it, expect } from "vitest";
import {
  EncodedHttpRequest,
  GeneralRequestData,
  GeneralRestApiHandler,
} from "@phenylene/interfaces";
import ServerLogic from "../src/server-logic";

function createServerLogic(received: GeneralRequestData[]) {
  const restApiHandler: GeneralRestApiHandler = {
    async handleRequestData(reqData: GeneralRequestData) {
      received.push(reqData);
      return { type: "find", payload: { entities: [], versionsById: {} } };
    },
  };
  return new ServerLogic({
    restApiHandler,
    customRequestHandler: async (req) => ({
      statusCode: 200,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(req.qsParams ?? null),
    }),
  });
}

/**
 * A request as an adapter passes it: the query string params as the HTTP
 * framework parsed them (arrays for repeated keys, objects for qs's
 * bracketed keys), cast because EncodedHttpRequest allows strings only.
 */
function request(path: string, qsParams: unknown): EncodedHttpRequest {
  return {
    method: "GET",
    path,
    headers: {},
    qsParams: qsParams as EncodedHttpRequest["qsParams"],
  };
}

const d = JSON.stringify({ where: {} });

describe("ServerLogic: query string params", () => {
  for (const [name, qsParams] of [
    ["a repeated key", { d, sessionId: ["a", "b"] }],
    ["a nested key", { d: { where: "1" } }],
  ] as const) {
    for (const path of ["/api/diary/find", "/explorer"]) {
      it(`responds 400 BadRequest to ${name} (${path})`, async () => {
        const received: GeneralRequestData[] = [];
        const response = await createServerLogic(received).handleRequest(
          request(path, qsParams)
        );
        expect(received).toEqual([]);
        expect(response.statusCode).toBe(400);
        const body = JSON.parse(response.body as string);
        expect(body).toMatchObject({
          type: "error",
          payload: { ok: 0, at: "server", type: "BadRequest" },
        });
        expect(Object.keys(body.payload).sort()).toEqual(
          ["at", "message", "ok", "stack", "type"].sort()
        );
      });
    }
  }

  it("passes string values through (API and custom requests)", async () => {
    const received: GeneralRequestData[] = [];
    const logic = createServerLogic(received);
    const api = await logic.handleRequest(
      request("/api/diary/find", { d, sessionId: "s1" })
    );
    expect(api.statusCode).toBe(200);
    expect(received).toEqual([
      {
        method: "find",
        payload: { entityName: "diary", where: {} },
        sessionId: "s1",
      },
    ]);
    const custom = await logic.handleRequest(request("/explorer", { a: "1" }));
    expect(custom.statusCode).toBe(200);
    expect(JSON.parse(custom.body as string)).toEqual({ a: "1" });
  });
});

describe("ServerLogic#handleRequest and the request it is given", () => {
  for (const path of ["/api/diary/find", "/explorer"]) {
    it(`does not modify it (${path})`, async () => {
      const logic = createServerLogic([]);
      logic.modifyPath = (p) => p.replace(/^\/v1/, "");
      const given = request(`/v1${path}`, { d });
      const before = structuredClone(given);
      await logic.handleRequest(given);
      expect(given).toEqual(before);
    });
  }

  it("passes a shallow copy to customRequestHandler", async () => {
    let received: EncodedHttpRequest | undefined;
    const logic = new ServerLogic({
      restApiHandler: createServerLogic([]).restApiHandler,
      customRequestHandler: async (req) => {
        received = req;
        return { statusCode: 200, headers: {}, body: "" };
      },
    });
    const given = request("/explorer", { a: "1" });
    await logic.handleRequest(given);
    expect(received).not.toBe(given);
    expect(received).toEqual(given);
    expect(received!.headers).toBe(given.headers);
  });
});
