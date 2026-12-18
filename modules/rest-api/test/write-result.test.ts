/**
 * `PhenylRestApi#handleRequestData` marks a failed request with
 * `detail.writeResult` (ADR-0009): "notApplied" for a failure before the
 * execution (and for read-only methods), "unknown" for an unmarked failure
 * of the execution of a write. A VersionDiff publisher failure does not
 * fail the request.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeResultOf } from "@phenyl/utils";
import { PhenylRestApi } from "../src/phenyl-rest-api";

class DriverError extends Error {}

function createApi(
  options: {
    definition?: Record<string, unknown>;
    entityClient?: Record<string, unknown>;
    publishVersionDiff?: (d: unknown) => unknown;
  } = {}
) {
  const entityClient = {
    createSessionClient: () => ({ get: async () => null }),
    push: async () => ({ n: 1, hasEntity: 0, operations: [], versionId: "v2", prevVersionId: "v1" }),
    delete: async () => ({ n: 1 }),
    get: async () => ({ n: 1, entity: { id: "x" }, versionId: "v1" }),
    updateById: async () => ({ n: 1, versionId: "v2", prevVersionId: "v1" }),
    ...options.entityClient,
  };
  return new PhenylRestApi<any>(
    {
      users: {},
      nonUsers: { counter: options.definition ?? {} },
      customQueries: {},
      customCommands: {},
    } as any,
    {
      entityClient: entityClient as any,
      versionDiffPublisher: options.publishVersionDiff
        ? { publishVersionDiff: options.publishVersionDiff }
        : undefined,
    }
  );
}

const push = {
  method: "push",
  payload: { entityName: "counter", id: "x", operations: [{ $inc: { n: 1 } }], versionId: "v1" },
} as const;

async function errorOf(api: PhenylRestApi<any>, reqData: any = push) {
  const res: any = await api.handleRequestData(reqData);
  expect(res.type).toBe("error");
  // Through the wire, as PhenylRestApiClient decodes it.
  return JSON.parse(JSON.stringify(res.payload));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("PhenylRestApi: detail.writeResult", () => {
  it("authorize throwing a TypeError: InternalServer, notApplied", async () => {
    const api = createApi({
      definition: {
        authorize: () => {
          throw new TypeError("cannot read properties of undefined");
        },
      },
    });
    const error = await errorOf(api);
    expect(error.type).toBe("InternalServer");
    expect(writeResultOf(error)).toBe("notApplied");
  });

  it("unauthorized, a validation failure and an unknown entity name: notApplied", async () => {
    expect(
      writeResultOf(await errorOf(createApi({ definition: { authorize: () => false } })))
    ).toBe("notApplied");
    const invalid = await errorOf(
      createApi({
        definition: {
          validate: () => {
            throw new Error("invalid");
          },
        },
      })
    );
    expect(invalid.type).toBe("BadRequest");
    expect(writeResultOf(invalid)).toBe("notApplied");
    const unknownName = await errorOf(createApi(), {
      ...push,
      payload: { ...push.payload, entityName: "nope" },
    });
    expect(unknownName.type).toBe("NotFound");
    expect(writeResultOf(unknownName)).toBe("notApplied");
  });

  it("an unmarked failure of the execution of a write: unknown (a plain Error is not a not-applied BadRequest)", async () => {
    const plain = await errorOf(
      createApi({
        entityClient: {
          push: async () => {
            throw new Error("after the write");
          },
        },
      })
    );
    expect(writeResultOf(plain)).toBe("unknown");
    const driver = await errorOf(
      createApi({
        entityClient: {
          delete: async () => {
            throw new DriverError("connection reset");
          },
        },
      }),
      { method: "delete", payload: { entityName: "counter", id: "x" } }
    );
    expect(driver.type).toBe("InternalServer");
    expect(writeResultOf(driver)).toBe("unknown");
  });

  it("wrapExecution throwing a plain Error after the execution: unknown", async () => {
    const api = createApi({
      definition: {
        wrapExecution: async (reqData: any, session: any, execute: any) => {
          await execute(reqData, session);
          throw new Error("after execution");
        },
      },
    });
    expect(writeResultOf(await errorOf(api))).toBe("unknown");
  });

  it("a mark set by the execution is kept", async () => {
    const api = createApi({
      entityClient: {
        push: async () => {
          const e: any = new DriverError("rolled back");
          e.detail = { writeResult: "notApplied" };
          throw e;
        },
      },
    });
    const error = await errorOf(api);
    expect(error.type).toBe("InternalServer");
    expect(writeResultOf(error)).toBe("notApplied");
  });

  it("a failure of a read-only method: notApplied", async () => {
    const api = createApi({
      entityClient: {
        get: async () => {
          throw new DriverError("connection reset");
        },
      },
    });
    const error = await errorOf(api, {
      method: "get",
      payload: { entityName: "counter", id: "x" },
    });
    expect(writeResultOf(error)).toBe("notApplied");
  });

  it("a non-object throw is sent as a marked error", async () => {
    const api = createApi({
      entityClient: {
        push: async () => {
          throw null;
        },
      },
    });
    expect(writeResultOf(await errorOf(api))).toBe("unknown");
  });
});

describe("PhenylRestApi: a VersionDiff publisher failure", () => {
  const update = {
    method: "updateById",
    payload: { entityName: "counter", id: "x", operation: { $set: { n: 1 } } },
  };

  it("a publisher throwing after the request was applied: the request succeeds (logged)", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const api = createApi({
      publishVersionDiff: () => {
        throw new Error("publisher failed");
      },
    });
    const res: any = await api.handleRequestData(update as any);
    expect(res.type).toBe("updateById");
    expect(log).toHaveBeenCalled();
  });

  it("a publisher returning a rejected promise: the request succeeds, no unhandled rejection", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const api = createApi({
      publishVersionDiff: () => Promise.reject(new Error("publisher failed")),
    });
    const res: any = await api.handleRequestData(update as any);
    expect(res.type).toBe("updateById");
    await new Promise((r) => setTimeout(r, 0));
    expect(log).toHaveBeenCalled();
  });
});
