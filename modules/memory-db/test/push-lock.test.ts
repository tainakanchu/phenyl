/**
 * The lock of `PhenylEntityClient#push` over the memory db: a push to an
 * entity that does not exist rejects at once with NotFound (no backoff), and
 * only a lock held by another push is waited for (with backoff, and no wait
 * after the last trial).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEntityClient } from "../src/create-entity-client";

type M = { user: { id: string; name: string } };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
});

const flush = async (times = 20) => {
  for (let i = 0; i < times; i++) {
    await new Promise((r) => setImmediate(r));
  }
};

describe("PhenylMemoryDbClient#updateAndGet with a filter", () => {
  it("throws NotFound for a missing entity, and a non-NotFound error when the filter does not match", async () => {
    const client = createEntityClient<M>();
    const { entity } = await client.insertAndGet({
      entityName: "user",
      value: { name: "a" },
    });
    const filter = { name: { $eq: "b" } };
    await expect(
      client.dbClient.updateAndGet({
        entityName: "user",
        id: "missing",
        operation: { $set: { name: "c" } },
        filter,
      })
    ).rejects.toMatchObject({ type: "NotFound", at: "server" });
    const mismatch: any = await client.dbClient
      .updateAndGet({
        entityName: "user",
        id: entity.id,
        operation: { $set: { name: "c" } },
        filter,
      })
      .catch((e) => e);
    expect(mismatch).toBeInstanceOf(Error);
    expect(mismatch.at).toBe("server");
    expect(mismatch.type).not.toBe("NotFound");
  });
});

describe("PhenylEntityClient#push lock", () => {
  it("a push to a nonexistent id rejects with NotFound without any backoff", async () => {
    const client = createEntityClient<M>();
    const push = client.push({
      entityName: "user",
      id: "missing",
      operations: [{ $set: { name: "x" } }],
      versionId: null,
    } as any);
    const settled = push.then(
      () => "resolved",
      (e) => e
    );
    await flush();
    expect(vi.getTimerCount()).toBe(0);
    expect(await settled).toMatchObject({ type: "NotFound", at: "server" });
  });

  it("a locked entity is retried with backoff (5 trials, 4 waits), then the push fails", async () => {
    const client = createEntityClient<M>({ validatePushCommand: () => true });
    const { entity, versionId } = await client.insertAndGet({
      entityName: "user",
      value: { name: "a" },
    });
    // Another push holds the lock.
    await client.dbClient.updateById({
      entityName: "user",
      id: entity.id,
      operation: { $set: { "_PhenylMeta.locked": { timestamp: "t" } } },
    });
    const updateAndGet = vi.spyOn(client.dbClient, "updateAndGet");
    const push = client.push({
      entityName: "user",
      id: entity.id,
      operations: [{ $set: { name: "x" } }],
      versionId,
    });
    const settled = push.then(
      () => "resolved",
      (e) => e
    );
    let waits = 0;
    for (;;) {
      await flush();
      if (vi.getTimerCount() === 0) break;
      waits++;
      vi.runOnlyPendingTimers();
    }
    expect(waits).toBe(4);
    expect(updateAndGet).toHaveBeenCalledTimes(5);
    expect((await settled).message).toMatch(/Cannot acquire lock/);
  });

  it("a lock released during the backoff is acquired by the next trial", async () => {
    const client = createEntityClient<M>({ validatePushCommand: () => true });
    const { entity, versionId } = await client.insertAndGet({
      entityName: "user",
      value: { name: "a" },
    });
    await client.dbClient.updateById({
      entityName: "user",
      id: entity.id,
      operation: { $set: { "_PhenylMeta.locked": { timestamp: "t" } } },
    });
    const push = client.push({
      entityName: "user",
      id: entity.id,
      operations: [{ $set: { name: "x" } }],
      versionId,
    });
    await flush();
    expect(vi.getTimerCount()).toBe(1);
    await client.dbClient.updateById({
      entityName: "user",
      id: entity.id,
      operation: { $unset: { "_PhenylMeta.locked": "" } },
    });
    vi.runOnlyPendingTimers();
    await push;
    expect(
      (await client.get({ entityName: "user", id: entity.id })).entity.name
    ).toBe("x");
  });
});

describe("PhenylEntityClient#push lock with a DbClient that reports a filter mismatch as NotFound", () => {
  // Older @phenylene/memory-db / @phenylene/mongodb (and third-party DbClients)
  // throw NotFound when the entity exists but does not match the lock
  // filter. Such a mismatch is contention, not a missing entity.
  const withNotFoundOnMismatch = (
    client: ReturnType<typeof createEntityClient<M>>
  ) => {
    const db = client.dbClient;
    const original = db.updateAndGet.bind(db);
    db.updateAndGet = (async (command: any) => {
      try {
        return await original(command);
      } catch (e: any) {
        if (e != null && e.type !== "NotFound" && command.filter != null) {
          const notFound: any = new Error("not found (filter mismatch)");
          notFound.type = "NotFound";
          notFound.at = "server";
          throw notFound;
        }
        throw e;
      }
    }) as any;
  };

  it("two concurrent pushes are both applied (the second one waits for the lock)", async () => {
    vi.useRealTimers();
    const client = createEntityClient<
      M & { counter: { id: string; n: number } }
    >({
      validatePushCommand: () => true,
    });
    withNotFoundOnMismatch(client as any);
    const { entity, versionId } = await client.insertAndGet({
      entityName: "counter",
      value: { n: 0 },
    });
    const push = () =>
      client.push({
        entityName: "counter",
        id: entity.id,
        operations: [{ $inc: { n: 1 } }, { $set: { touched: true } } as any],
        versionId,
      });
    await Promise.all([push(), push()]);
    expect(
      (await client.get({ entityName: "counter", id: entity.id })).entity.n
    ).toBe(2);
  });

  it("a push to a nonexistent id still rejects with NotFound without any backoff", async () => {
    const client = createEntityClient<M>();
    withNotFoundOnMismatch(client);
    const settled = client
      .push({
        entityName: "user",
        id: "missing",
        operations: [{ $set: { name: "x" } }],
        versionId: null,
      } as any)
      .then(
        () => "resolved",
        (e) => e
      );
    await flush();
    expect(vi.getTimerCount()).toBe(0);
    expect(await settled).toMatchObject({ type: "NotFound", at: "server" });
  });
});

describe("PhenylEntityClient#push errors after the operations may have been written", () => {
  // The client takes InternalServer as "the result of the push is unknown"
  // (ADR-0009), and any other server error as "not applied".
  const setup = async () => {
    vi.useRealTimers();
    const client = createEntityClient<M>({ validatePushCommand: () => true });
    const { entity, versionId } = await client.insertAndGet({
      entityName: "user",
      value: { name: "a" },
    });
    return { client, id: entity.id, versionId };
  };

  it("a failure of the end-transaction update (operations written) is InternalServer", async () => {
    const { client, id, versionId } = await setup();
    const db = client.dbClient;
    const original = db.updateAndGet.bind(db);
    db.updateAndGet = (async (command: any) => {
      if (command.filter == null)
        throw new Error("plain error after the write");
      return original(command);
    }) as any;
    const error: any = await client
      .push({
        entityName: "user",
        id,
        operations: [{ $set: { name: "x" } }, { $set: { name: "y" } }],
        versionId,
      })
      .catch((e) => e);
    expect(error).toMatchObject({ type: "InternalServer", at: "server" });
    expect(error.message).toMatch(/plain error after the write/);
  });

  it("a failed rollback is InternalServer", async () => {
    const { client, id, versionId } = await setup();
    const db = client.dbClient;
    db.updateById = (async () => {
      throw new Error("write failed");
    }) as any;
    db.replaceOne = (async () => {
      throw new Error("rollback failed");
    }) as any;
    const error: any = await client
      .push({
        entityName: "user",
        id,
        operations: [{ $set: { name: "x" } }, { $set: { name: "y" } }],
        versionId,
      })
      .catch((e) => e);
    expect(error).toMatchObject({ type: "InternalServer", at: "server" });
  });

  it("a failure rolled back keeps its own type (not applied)", async () => {
    const { client, id, versionId } = await setup();
    const db = client.dbClient;
    const updateById = db.updateById.bind(db);
    let calls = 0;
    db.updateById = (async (command: any) => {
      if (calls++ === 0) throw new Error("write failed");
      return updateById(command);
    }) as any;
    const error: any = await client
      .push({
        entityName: "user",
        id,
        operations: [{ $set: { name: "x" } }, { $set: { name: "y" } }],
        versionId,
      })
      .catch((e) => e);
    expect(error.message).toBe("write failed");
    expect(error.type).not.toBe("InternalServer");
  });
});

describe("PhenylEntityClient#push / #delete: detail.writeResult", () => {
  const setup = async () => {
    vi.useRealTimers();
    const client = createEntityClient<M>({ validatePushCommand: () => true });
    const { entity, versionId } = await client.insertAndGet({
      entityName: "user",
      value: { name: "a" },
    });
    return { client, id: entity.id, versionId };
  };
  class DriverError extends Error {}

  it("ending the transaction failed: unknown", async () => {
    const { client, id, versionId } = await setup();
    const db = client.dbClient;
    const original = db.updateAndGet.bind(db);
    db.updateAndGet = (async (command: any) => {
      if (command.filter == null) throw new Error("after the write");
      return original(command);
    }) as any;
    const error: any = await client
      .push({
        entityName: "user",
        id,
        operations: [{ $set: { name: "x" } }, { $set: { name: "y" } }],
        versionId,
      })
      .catch((e) => e);
    expect(error.detail).toEqual({ writeResult: "unknown" });
  });

  it("the rollback failed: unknown", async () => {
    const { client, id, versionId } = await setup();
    const db = client.dbClient;
    db.updateById = (async () => {
      throw new Error("write failed");
    }) as any;
    db.replaceOne = (async () => {
      throw new Error("rollback failed");
    }) as any;
    const error: any = await client
      .push({
        entityName: "user",
        id,
        operations: [{ $set: { name: "x" } }, { $set: { name: "y" } }],
        versionId,
      })
      .catch((e) => e);
    expect(error.detail).toEqual({ writeResult: "unknown" });
  });

  it("a single-op push whose write throws a driver-class error and is rolled back: notApplied", async () => {
    const { client, id, versionId } = await setup();
    const db = client.dbClient;
    const original = db.updateAndGet.bind(db);
    let thrown = false;
    db.updateAndGet = (async (command: any) => {
      // The write of the operation only (the rollback may use updateAndGet).
      if (command.filter == null && !thrown) {
        thrown = true;
        throw new DriverError("connection reset");
      }
      return original(command);
    }) as any;
    const error: any = await client
      .push({
        entityName: "user",
        id,
        operations: [{ $set: { name: "x" } }],
        versionId,
      })
      .catch((e) => e);
    expect(error).toBeInstanceOf(DriverError);
    expect(error.detail).toEqual({ writeResult: "notApplied" });
    db.updateAndGet = original;
    const after = await client.get({ entityName: "user", id });
    expect(after.versionId).toBe(versionId);
  });

  it("a push to a nonexistent id: notApplied", async () => {
    vi.useRealTimers();
    const client = createEntityClient<M>();
    const error: any = await client
      .push({
        entityName: "user",
        id: "missing",
        operations: [{ $set: { name: "x" } }],
        versionId: null,
      } as any)
      .catch((e) => e);
    expect(error).toMatchObject({ type: "NotFound" });
    expect(error.detail).toMatchObject({ writeResult: "notApplied" });
  });

  it("a lock that cannot be acquired: notApplied", async () => {
    const { client, id, versionId } = await setup();
    const db = client.dbClient;
    db.updateAndGet = (async () => {
      throw new Error("locked");
    }) as any;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const settled = client
      .push({
        entityName: "user",
        id,
        operations: [{ $set: { name: "x" } }],
        versionId,
      })
      .catch((e) => e);
    for (let i = 0; i < 10; i++) {
      await flush();
      vi.runAllTimers();
    }
    const error: any = await settled;
    expect(error.message).toMatch(/Cannot acquire lock/);
    expect(error.detail).toEqual({ writeResult: "notApplied" });
  });

  it("a delete whose DbClient call throws: unknown; NotFound: notApplied", async () => {
    const { client, id } = await setup();
    const db = client.dbClient;
    const original = db.delete.bind(db);
    db.delete = (async () => {
      throw new DriverError("connection reset");
    }) as any;
    const error: any = await client
      .delete({ entityName: "user", id })
      .catch((e) => e);
    expect(error).toBeInstanceOf(DriverError);
    expect(error.detail).toEqual({ writeResult: "unknown" });
    db.delete = (async () => {
      const e: any = new Error("not found");
      e.type = "NotFound";
      throw e;
    }) as any;
    const missing: any = await client
      .delete({ entityName: "user", id })
      .catch((e) => e);
    db.delete = original;
    expect(missing).toMatchObject({ type: "NotFound" });
    expect(missing.detail).toMatchObject({ writeResult: "notApplied" });
  });
});
