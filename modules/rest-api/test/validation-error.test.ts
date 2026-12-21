/**
 * The error response of a request whose `validate` throws (D7): BadRequest
 * (unless the thrown error has a type of its own), with the message
 * "Validation Failed. <the thrown error's message>".
 */
import { describe, expect, it } from "vitest";
import { createServerError } from "@phenylene/utils";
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
    expect(Object.keys(shared)).toEqual([]);
    expect(Object.prototype.hasOwnProperty.call(shared, "toJSON")).toBe(false);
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

  it("uses String(message) for a non-string message", async () => {
    const api = createApi(async () => {
      throw { message: 42 };
    });
    const error = await errorOf(api);
    expect(error.type).toBe("BadRequest");
    expect(error.message).toBe("Validation Failed. 42");
  });

  // Like an error thrown from authorize or execute, the direct client throws
  // an error of the thrown class with its own properties (migration.md,
  // "payload of an error response" row).
  class ValidationError extends Error {
    code = "E_TITLE";
    constructor(message: string) {
      super(message);
      this.name = "ValidationError";
    }
  }

  it("keeps the class and the own properties of the thrown error (direct client)", async () => {
    const thrown = new ValidationError("title is required");
    const api = createApi(async () => {
      throw thrown;
    });
    const client = api.createDirectClient();
    const error: any = await client
      .insertOne({ entityName: "diary", value: { id: "d1" } } as any)
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(error).toBeInstanceOf(ValidationError);
    expect(error.message).toBe("Validation Failed. title is required");
    expect(error.code).toBe("E_TITLE");
    expect(error.type).toBe("BadRequest");
    expect(error.detail).toEqual({ writeResult: "notApplied" });
    // The thrown error is left as it is.
    expect(thrown.message).toBe("title is required");
    expect(Object.keys(thrown).sort()).toEqual(["code", "name"]);
  });

  it("keeps the fields of the thrown error's own toJSON (over the wire)", async () => {
    class DetailedError extends Error {
      fields = ["title"];
      toJSON() {
        return { message: this.message, fields: this.fields, kind: "detailed" };
      }
    }
    const api = createApi(async () => {
      throw new DetailedError("title is required");
    });
    const error = await errorOf(api);
    expect(error.type).toBe("BadRequest");
    expect(error.message).toBe("Validation Failed. title is required");
    expect(error.fields).toEqual(["title"]);
    expect(error.kind).toBe("detailed");
    expect(error.detail).toEqual({ writeResult: "notApplied" });
  });

  it("keeps a type of its own on a thrown error class", async () => {
    class TypedError extends Error {
      type = "Forbidden";
    }
    const api = createApi(async () => {
      throw new TypedError("read only");
    });
    const error = await errorOf(api);
    expect(error.type).toBe("Forbidden");
    expect(error.message).toBe("Validation Failed. read only");
    expect(typeof error.stack).toBe("string");
    expect(error.stack).toContain("read only");
  });

  it("copies the own properties of the thrown error onto the answered error", async () => {
    class SpreadError extends Error {
      code = "E_TITLE";
      toJSON() {
        return { ...this, message: this.message };
      }
    }
    const api = createApi(async () => {
      throw new SpreadError("title is required");
    });
    const error = await errorOf(api);
    expect(error.code).toBe("E_TITLE");
    expect(error.message).toBe("Validation Failed. title is required");
    const direct: any = await api
      .createDirectClient()
      .insertOne({ entityName: "diary", value: { id: "d1" } } as any)
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(Object.keys(direct)).toContain("code");
  });
  it("keeps the type of a frozen ServerError (writable copies of its own properties)", async () => {
    const frozen = Object.freeze(
      createServerError("not yours", "Forbidden")
    ) as Error;
    const api = createApi(async () => {
      throw frozen;
    });
    const error = await errorOf(api);
    expect(error.type).toBe("Forbidden");
    expect(error.message).toBe("Validation Failed. not yours");
    expect(error.detail).toMatchObject({ writeResult: "notApplied" });
  });

  it("an Error class with a getter-only detail still gives the validation error", async () => {
    class GetterError extends Error {
      get detail() {
        return { reason: "getter" };
      }
    }
    const api = createApi(async () => {
      throw new GetterError("bad field");
    });
    const error = await errorOf(api);
    expect(error.type).toBe("BadRequest");
    expect(error.message).toBe("Validation Failed. bad field");
    expect(error.detail).toMatchObject({ writeResult: "notApplied" });
  });
});
