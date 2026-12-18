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
    expect((await client.get({ entityName: "user", id: entity.id })).entity.name).toBe("x");
  });
});
