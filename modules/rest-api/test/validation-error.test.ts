/**
 * The error response of a request whose `validate` throws (D7): BadRequest
 * (unless the thrown error has a type of its own), with the message
 * "Validation Failed. <the thrown error's message>".
 */
import { describe, expect, it } from "vitest";
import { createServerError } from "@phenyl/utils";
import { PhenylRestApi } from "../src/phenyl-rest-api";

function createApi(validate: () => Promise<void>) {
  return new PhenylRestApi<any>({ nonUsers: { diary: { validate } } } as any, {
    entityClient: {
      createSessionClient: () => ({ get: async () => null }),
      insertOne: async () => ({ n: 1, versionId: "v1" }),
    } as any,
  });
}

const insertOne = {
  method: "insertOne",
  payload: { entityName: "diary", value: { id: "d1" } },
} as const;

async function errorOf(api: PhenylRestApi<any>) {
  const res: any = await api.handleRequestData(insertOne as any);
  expect(res.type).toBe("error");
  // Through the wire, as PhenylRestApiClient decodes it.
  return JSON.parse(JSON.stringify(res.payload));
}

describe("validation error", () => {
  it("carries the message of the thrown Error", async () => {
    const api = createApi(async () => {
      throw new Error("title is required");
    });
    const error = await errorOf(api);
    expect(error.type).toBe("BadRequest");
    expect(error.message).toBe("Validation Failed. title is required");
    expect(error.detail).toEqual({ writeResult: "notApplied" });
  });

  it("does not compound the prefix when the same instance is thrown again", async () => {
    const shared = new Error("title is required");
    const api = createApi(async () => {
      throw shared;
    });
    expect((await errorOf(api)).message).toBe(
      "Validation Failed. title is required"
    );
    expect((await errorOf(api)).message).toBe(
      "Validation Failed. title is required"
    );
    // The thrown error itself is left as it is.
    expect(shared.message).toBe("title is required");
  });

  it("keeps the type and the detail of a ServerError", async () => {
    const api = createApi(async () => {
      throw createServerError({
        message: "read only",
        type: "Forbidden",
        detail: { field: "title" },
      } as any);
    });
    const error = await errorOf(api);
    expect(error.type).toBe("Forbidden");
    expect(error.message).toBe("Validation Failed. read only");
    expect(error.detail).toEqual({ field: "title", writeResult: "notApplied" });
  });

  it("answers BadRequest for a thrown string", async () => {
    const api = createApi(async () => {
      throw "title is required";
    });
    const error = await errorOf(api);
    expect(error.type).toBe("BadRequest");
    expect(error.message).toBe("Validation Failed. title is required");
    expect(error.detail).toEqual({ writeResult: "notApplied" });
  });
});
