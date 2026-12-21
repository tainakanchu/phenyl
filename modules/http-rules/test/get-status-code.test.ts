import { describe, it, expect } from "vitest";
import { GeneralResponseData } from "@phenylene/interfaces";
import getStatusCode from "../src/get-status-code";
import encodeResponse from "../src/encode-response";

// Every insert method creates entities and answers 201 Created (D35: before
// Phase 5, insertOne / insertMulti answered 200). encodeResponse is what
// ServerLogic returns, so this is also the status of createPhenylMiddleware,
// @phenylene/http-server and @phenylene/lambda-adapter.
describe("getStatusCode", () => {
  const created: GeneralResponseData[] = [
    { type: "insertOne", payload: { n: 1, versionId: "v1" } },
    { type: "insertMulti", payload: { n: 1, versionsById: { a: "v1" } } },
    {
      type: "insertAndGet",
      payload: { n: 1, entity: { id: "a" }, versionId: "v1" },
    },
    {
      type: "insertAndGetMulti",
      payload: { n: 1, entities: [{ id: "a" }], versionsById: { a: "v1" } },
    },
  ] as GeneralResponseData[];
  for (const resData of created) {
    it(`answers 201 to ${resData.type}`, () => {
      expect(getStatusCode(resData)).toBe(201);
      expect(encodeResponse(resData).statusCode).toBe(201);
    });
  }

  const ok: GeneralResponseData[] = [
    { type: "get", payload: { entity: { id: "a" } } },
    {
      type: "updateById",
      payload: { n: 1, prevVersionId: "v1", versionId: "v2" },
    },
    { type: "delete", payload: { n: 1 } },
    { type: "logout", payload: { ok: 1 } },
  ] as GeneralResponseData[];
  for (const resData of ok) {
    it(`answers 200 to ${resData.type}`, () => {
      expect(getStatusCode(resData)).toBe(200);
    });
  }

  it("answers the status of the error type", () => {
    const status = (type: string) =>
      getStatusCode({
        type: "error",
        payload: { type, message: "m", at: "server" },
      } as GeneralResponseData);
    expect(status("BadRequest")).toBe(400);
    expect(status("Unauthorized")).toBe(401);
    expect(status("Forbidden")).toBe(403);
    expect(status("NotFound")).toBe(404);
    expect(status("InternalServer")).toBe(500);
  });
});
