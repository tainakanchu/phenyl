/**
 * `PhenylRestApi#handleRequestData` marks a failed request with
 * `detail.writeResult` (ADR-0009): "notApplied" for a failure before the
 * execution (and for read-only methods), "unknown" for an unmarked failure
 * of the execution of a write. A VersionDiff publisher failure does not
 * fail the request.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createServerError, writeResultOf } from "@phenylene/utils";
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
    push: async () => ({
      n: 1,
      hasEntity: 0,
      operations: [],
      versionId: "v2",
      prevVersionId: "v1",
    }),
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
  payload: {
    entityName: "counter",
    id: "x",
    operations: [{ $inc: { n: 1 } }],
    versionId: "v1",
  },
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
      writeResultOf(
        await errorOf(createApi({ definition: { authorize: () => false } }))
      )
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

describe("PhenylRestApi: the verdict of wrapExecution", () => {
  const forbidden = () => createServerError("Forbidden.", "Forbidden");

  it("throwing before the execution is invoked: notApplied", async () => {
    const push = vi.fn(async () => ({ n: 1 }));
    const api = createApi({
      entityClient: { push },
      definition: {
        wrapExecution: async () => {
          throw forbidden();
        },
      },
    });
    const error = await errorOf(api);
    expect(error.type).toBe("Forbidden");
    expect(writeResultOf(error)).toBe("notApplied");
    expect(push).not.toHaveBeenCalled();
    const del = await errorOf(api, {
      method: "delete",
      payload: { entityName: "counter", id: "x" },
    });
    expect(writeResultOf(del)).toBe("notApplied");
  });

  it("returning an error response before the execution is invoked: notApplied", async () => {
    const api = createApi({
      definition: {
        wrapExecution: async () => ({
          type: "error",
          payload: createServerError("Busy.", "InternalServer"),
        }),
      },
    });
    const error = await errorOf(api);
    expect(error.type).toBe("InternalServer");
    expect(writeResultOf(error)).toBe("notApplied");
  });

  it("an error response returned after the execution: unknown", async () => {
    const api = createApi({
      definition: {
        wrapExecution: async (reqData: any, session: any, execute: any) => {
          await execute(reqData, session);
          return {
            type: "error",
            payload: createServerError("After.", "Forbidden"),
          };
        },
      },
    });
    expect(writeResultOf(await errorOf(api))).toBe("unknown");
  });

  it("rethrowing a new Error around a notApplied failure of the execution: notApplied", async () => {
    const api = createApi({
      entityClient: {
        push: async () => {
          const e: any = new DriverError("rolled back");
          e.detail = { writeResult: "notApplied" };
          throw e;
        },
      },
      definition: {
        wrapExecution: async (reqData: any, session: any, execute: any) => {
          try {
            return await execute(reqData, session);
          } catch (e: any) {
            throw new Error(`wrapped: ${e.message}`);
          }
        },
      },
    });
    const error = await errorOf(api);
    expect(error.type).toBe("BadRequest");
    expect(writeResultOf(error)).toBe("notApplied");
  });

  it("a notApplied error thrown after a successful execution: unknown (overrides the mark)", async () => {
    const api = createApi({
      definition: {
        wrapExecution: async (reqData: any, session: any, execute: any) => {
          await execute(reqData, session);
          const e: any = forbidden();
          e.detail = { writeResult: "notApplied" };
          throw e;
        },
      },
    });
    expect(writeResultOf(await errorOf(api))).toBe("unknown");
  });

  it("throwing while the execution is still running: answered once it has settled, unknown", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let written = false;
    const api = createApi({
      entityClient: {
        push: async () => {
          await gate;
          written = true;
          return {
            n: 1,
            hasEntity: 0,
            operations: [],
            versionId: "v2",
            prevVersionId: "v1",
          };
        },
      },
      definition: {
        wrapExecution: async (reqData: any, session: any, execute: any) => {
          void execute(reqData, session);
          throw createServerError("Timed out.", "InternalServer");
        },
      },
    });
    let answered = false;
    const res = api.handleRequestData(push as any).then((r) => {
      answered = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(answered).toBe(false);
    release();
    const error = JSON.parse(JSON.stringify(((await res) as any).payload));
    expect(written).toBe(true);
    expect(writeResultOf(error)).toBe("unknown");
  });

  it("an execution invoked after the answer is refused (notApplied), nothing is written", async () => {
    const push = vi.fn(async () => ({ n: 1 }));
    let late: Promise<unknown> | undefined;
    const api = createApi({
      entityClient: { push },
      definition: {
        wrapExecution: async (reqData: any, session: any, execute: any) => {
          late = new Promise((r) => setTimeout(r, 5)).then(() =>
            execute(reqData, session)
          );
          throw forbidden();
        },
      },
    });
    expect(writeResultOf(await errorOf(api))).toBe("notApplied");
    const lateError = await late!.then(
      () => undefined,
      (e) => e
    );
    expect(writeResultOf(lateError)).toBe("notApplied");
    expect(push).not.toHaveBeenCalled();
  });

  it("a success answered before a deferred execution: the execution still runs", async () => {
    let executed: Promise<unknown> | undefined;
    const pushFn = vi.fn(async () => ({
      n: 1,
      hasEntity: 0,
      operations: [],
      versionId: "v2",
      prevVersionId: "v1",
    }));
    const api = createApi({
      entityClient: { push: pushFn },
      definition: {
        wrapExecution: async (reqData: any, session: any, execute: any) => {
          executed = new Promise((r) => setTimeout(r, 5)).then(() =>
            execute(reqData, session)
          );
          return {
            type: "push",
            payload: { n: 1, hasEntity: 0, operations: [], versionId: null },
          };
        },
      },
    });
    const res: any = await api.handleRequestData(push as any);
    expect(res.type).toBe("push");
    await executed;
    expect(pushFn).toHaveBeenCalledTimes(1);
  });

  it("a stale notApplied mark on an error of another write method: unknown", async () => {
    const stale: any = new DriverError("stale");
    stale.detail = { writeResult: "notApplied" };
    const api = createApi({
      entityClient: {
        updateById: async () => {
          throw stale;
        },
      },
    });
    const error = await errorOf(api, {
      method: "updateById",
      payload: {
        entityName: "counter",
        id: "x",
        operation: { $set: { n: 1 } },
      },
    });
    expect(writeResultOf(error)).toBe("unknown");
  });

  it("a shared error instance: each request is marked by its own verdict", async () => {
    const shared = new DriverError("shared");
    let calls = 0;
    const api = createApi({
      definition: {
        authorize: () => {
          if (calls++ === 0) throw shared;
          return true;
        },
        wrapExecution: async (reqData: any, session: any, execute: any) => {
          await execute(reqData, session);
          throw shared;
        },
      },
    });
    expect(writeResultOf(await errorOf(api))).toBe("notApplied");
    expect(writeResultOf(await errorOf(api))).toBe("unknown");
    expect((shared as any).detail).toBeUndefined();
  });
});

describe("PhenylRestApi: a wrapExecution timing out over a hanging execution", () => {
  const never = () => new Promise<never>(() => {});
  const timeoutWrapper = {
    wrapExecution: (reqData: any, session: any, execute: any) =>
      Promise.race([
        execute(reqData, session),
        new Promise((_, reject) =>
          setTimeout(
            () => reject(createServerError("Timed out.", "InternalServer")),
            5
          )
        ),
      ]),
  };
  const within = (p: Promise<unknown>, ms: number) =>
    Promise.race([
      p.then(() => "answered"),
      new Promise((r) => setTimeout(() => r("hanging"), ms)),
    ]);

  it("a read is answered when the wrapper times out (notApplied)", async () => {
    const api = createApi({
      entityClient: { get: never },
      definition: timeoutWrapper,
    });
    const res = api.handleRequestData({
      method: "get",
      payload: { entityName: "counter", id: "x" },
    } as any);
    expect(await within(res, 100)).toBe("answered");
    const error = JSON.parse(JSON.stringify(((await res) as any).payload));
    expect(error.message).toBe("Timed out.");
    expect(writeResultOf(error)).toBe("notApplied");
  });

  it("a write other than push / delete is answered when the wrapper times out (unknown)", async () => {
    const api = createApi({
      entityClient: { updateById: never },
      definition: timeoutWrapper,
    });
    const res = api.handleRequestData({
      method: "updateById",
      payload: {
        entityName: "counter",
        id: "x",
        operation: { $set: { n: 1 } },
      },
    } as any);
    expect(await within(res, 100)).toBe("answered");
    const error = JSON.parse(JSON.stringify(((await res) as any).payload));
    expect(writeResultOf(error)).toBe("unknown");
  });

  it("a push waits for its execution (documented: the timeout cannot hasten the answer)", async () => {
    const api = createApi({
      entityClient: { push: never },
      definition: timeoutWrapper,
    });
    const res = api.handleRequestData(push as any);
    expect(await within(res, 50)).toBe("hanging");
  });
});

describe("PhenylRestApi: the method of each invocation", () => {
  it("a push wrapper delegating to updateById, which throws a stale notApplied mark: unknown", async () => {
    let written = false;
    const stale: any = new DriverError("stale");
    stale.detail = { writeResult: "notApplied" };
    const api = createApi({
      entityClient: {
        updateById: async () => {
          written = true;
          throw stale;
        },
      },
      definition: {
        wrapExecution: async (reqData: any, session: any, execute: any) =>
          execute(
            {
              method: "updateById",
              payload: {
                entityName: "counter",
                id: "x",
                operation: { $inc: { n: 1 } },
              },
            },
            session
          ),
      },
    });
    const error = await errorOf(api);
    expect(written).toBe(true);
    expect(writeResultOf(error)).toBe("unknown");
  });
});

describe("PhenylRestApi: a refused late invocation not awaited by the wrapper", () => {
  it("does not surface as an unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      let invoked!: Promise<void>;
      const api = createApi({
        definition: {
          wrapExecution: async (reqData: any, session: any, execute: any) => {
            invoked = new Promise<void>((r) =>
              setTimeout(() => {
                void execute(reqData, session);
                r();
              }, 5)
            );
            throw createServerError("Forbidden.", "Forbidden");
          },
        },
      });
      expect(writeResultOf(await errorOf(api))).toBe("notApplied");
      await invoked;
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("PhenylRestApi: the direct client throws a marked copy of the error", () => {
  class AppError extends Error {
    code = "E_APP";
  }
  const appErrorApi = () =>
    createApi({
      entityClient: {
        push: async () => {
          throw new AppError("app failure");
        },
      },
    });

  it("keeps the class and own properties, with the mark; the original is not marked", async () => {
    const thrown = new AppError("app failure");
    const api = createApi({
      entityClient: {
        push: async () => {
          throw thrown;
        },
      },
    });
    const caught: any = await api
      .createDirectClient()
      .push(push.payload as any)
      .then(
        () => undefined,
        (e) => e
      );
    expect(caught).toBeInstanceOf(AppError);
    expect(caught).not.toBe(thrown);
    expect(caught.code).toBe("E_APP");
    expect(caught.message).toBe("app failure");
    expect(caught.type).toBe("InternalServer");
    expect(writeResultOf(caught)).toBe("unknown");
    expect(writeResultOf(JSON.parse(JSON.stringify(caught)))).toBe("unknown");
    expect((thrown as any).detail).toBeUndefined();
  });

  it("the payload stays a plain object; over JSON (HTTP) the client throws a plain Error, as before", async () => {
    const api = appErrorApi();
    const res: any = await api.handleRequestData(push as any);
    expect(Object.getPrototypeOf(res.payload)).toBe(Object.prototype);
    expect(Object.keys(res.payload).sort()).toEqual([
      "at",
      "detail",
      "message",
      "ok",
      "stack",
      "type",
    ]);
    const overJSON = new (Object.getPrototypeOf(
      api.createDirectClient()
    ).constructor)({
      handleRequestData: async (reqData: any) =>
        JSON.parse(JSON.stringify(await api.handleRequestData(reqData))),
    });
    const caught: any = await overJSON.push(push.payload).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(caught).not.toBeInstanceOf(AppError);
    expect(Object.getPrototypeOf(caught)).toBe(Error.prototype);
    expect(caught.code).toBeUndefined();
    expect(writeResultOf(caught)).toBe("unknown");
  });
});

describe("PhenylRestApi: the mark survives the wire", () => {
  it("an error with its own toJSON", async () => {
    class CustomError extends Error {
      toJSON() {
        return { message: this.message };
      }
    }
    const api = createApi({
      entityClient: {
        push: async () => {
          throw new CustomError("custom");
        },
      },
    });
    const error = await errorOf(api);
    expect(error.type).toBe("InternalServer");
    expect(writeResultOf(error)).toBe("unknown");
  });

  it("a plain Error with a non-plain detail", async () => {
    const api = createApi({
      entityClient: {
        push: async () => {
          const e: any = new Error("plain");
          e.detail = ["a"];
          throw e;
        },
      },
    });
    const error = await errorOf(api);
    expect(error.type).toBe("BadRequest");
    expect(writeResultOf(error)).toBe("unknown");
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
