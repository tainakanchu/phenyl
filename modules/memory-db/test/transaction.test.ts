/**
 * Transactions (ADR-0021): the scenarios shared with @phenylene/mongodb, what
 * is particular to memory-db, and a DbClient without transactions.
 */
import { describe, expect, it, vi } from "vitest";
import { PhenylEntityClient } from "@phenylene/central-state";
import { DbClient } from "@phenylene/interfaces";
import { writeResultOf } from "@phenylene/utils";
import { createEntityClient } from "../src";
import { PhenylMemoryDbClient } from "../src/phenyl-memory-db-client";
import {
  ScenarioMap,
  describeTransactionScenarios,
} from "./transaction-scenarios";

describeTransactionScenarios("memory-db", async () => ({
  entityClient: createEntityClient<ScenarioMap>({
    // memory-db refuses to search an entity name it has never stored.
    entityState: {
      pool: { account: {}, order: {}, _PhenylSession: {} },
    } as any,
    validatePushCommand: () => true,
  }),
}));

describe("transaction (memory-db only)", () => {
  const account = (id: string, n: number) => ({
    entityName: "account" as const,
    value: { id, n },
  });

  it("keeps what others wrote to other entities meanwhile", async () => {
    const client = createEntityClient<ScenarioMap>();
    await client.insertOne(account("a1", 1));
    await client.insertOne(account("a2", 2));
    let runs = 0;
    let started = () => {};
    let resume = () => {};
    const hasStarted = new Promise<void>((r) => (started = r));
    const canResume = new Promise<void>((r) => (resume = r));
    const running = client.transaction(async (tx) => {
      runs++;
      await tx.insertOne(account("a3", 3));
      started();
      await canResume;
      await tx.delete({ entityName: "account", id: "a1" });
    });
    await hasStarted;
    await client.insertOne(account("a4", 4));
    await client.delete({ entityName: "account", id: "a2" });
    await client.insertOne({
      entityName: "order",
      value: { id: "o1", status: "new" },
    });
    resume();
    await running;
    expect(runs).toBe(1);
    const { pool } = client.entityState;
    expect(Object.keys(pool.account).sort()).toEqual(["a3", "a4"]);
    expect(Object.keys(pool.order)).toEqual(["o1"]);
  });

  it("validatePushCommand is called on the entity client, in a transaction or not", async () => {
    const receivers: unknown[] = [];
    const client = createEntityClient<ScenarioMap>({
      validatePushCommand(this: unknown) {
        receivers.push(this);
      },
    });
    await client.insertOne(account("a1", 1));
    const command = {
      entityName: "account" as const,
      id: "a1",
      versionId: null,
      operations: [{ $inc: { n: 1 } }],
    };
    await client.push(command);
    await client.transaction((tx) => tx.push(command));
    expect(receivers).toHaveLength(2);
    expect(receivers.every((receiver) => receiver === client)).toBe(true);
  });

  it.each([undefined, 3_000])(
    "no attempt starts after maxRetryTimeMsec (%s; default 10 s)",
    async (maxRetryTimeMsec) => {
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(0.5);
      try {
        const client = createEntityClient<ScenarioMap>();
        await client.insertOne(account("a1", 1));
        await client.dbClient.updateById({
          entityName: "account",
          id: "a1",
          operation: { $set: { "_PhenylMeta.locked": { timestamp: "t" } } },
        });
        const startedAt = Date.now();
        const attempts: number[] = [];
        const result = client
          .transaction(
            async (tx) => {
              attempts.push(Date.now() - startedAt);
              await tx.get({ entityName: "account", id: "a1" });
            },
            { maxRetryTimeMsec }
          )
          .catch((e) => e);
        await vi.advanceTimersByTimeAsync(60_000);
        expect((await result).message).toMatch(/Gave up/);
        const limit = maxRetryTimeMsec ?? 10_000;
        const last = attempts[attempts.length - 1];
        expect(last).toBeLessThan(limit);
        // The longest back-off is 500 ms.
        expect(last).toBeGreaterThanOrEqual(limit - 500);
      } finally {
        vi.useRealTimers();
        vi.restoreAllMocks();
      }
    }
  );

  it("known limit: an entity client on another DbClient object is not refused inside the callback, and is not part of the transaction", async () => {
    const client = createEntityClient<ScenarioMap>();
    const other = createEntityClient<ScenarioMap>();
    await client
      .transaction(async (tx) => {
        await tx.insertOne(account("a1", 1));
        await other.insertOne(account("a1", 1));
        throw new Error("boom");
      })
      .catch(() => {});
    expect(client.entityState.pool.account).toBeUndefined();
    expect(Object.keys(other.entityState.pool.account)).toEqual(["a1"]);
  });

  it("leaves the state as it is (same reference) when nothing was written", async () => {
    const client = createEntityClient<ScenarioMap>();
    await client.insertOne(account("a1", 1));
    const { entityState } = client;
    await client.transaction((tx) =>
      tx.get({ entityName: "account", id: "a1" })
    );
    expect(client.entityState).toBe(entityState);
  });
});

describe("transaction on a DbClient without transactions", () => {
  it("is refused before the callback; the rest works as before", async () => {
    const memory = new PhenylMemoryDbClient<ScenarioMap>();
    // As a DbClient written before `attemptTransaction` existed.
    const older = new Proxy(memory, {
      get: (target, key) =>
        key === "attemptTransaction" ? undefined : Reflect.get(target, key),
    }) as DbClient<ScenarioMap>;
    const client = new PhenylEntityClient<ScenarioMap>(older);
    await client.insertOne({
      entityName: "account",
      value: { id: "a1", n: 1 },
    });
    const fn = vi.fn(async () => {});
    const e = await client.transaction(fn).catch((error) => error);
    expect(e.message).toMatch(/does not support transactions/);
    expect(writeResultOf(e)).toBe("notApplied");
    expect(fn).not.toHaveBeenCalled();
    expect(
      (await client.get({ entityName: "account", id: "a1" })).entity.n
    ).toBe(1);
  });

  it("an unknown commit is marked unknown, also when the DbClient rejects instead of telling", async () => {
    const lost = new Error("connection lost");
    for (const attemptTransaction of [
      async (fn: (tx: DbClient<ScenarioMap>) => Promise<unknown>) => {
        await fn(new PhenylMemoryDbClient());
        return { status: "unknown", error: lost };
      },
      async (fn: (tx: DbClient<ScenarioMap>) => Promise<unknown>) => {
        await fn(new PhenylMemoryDbClient());
        throw lost;
      },
    ]) {
      const dbClient = Object.assign(new PhenylMemoryDbClient<ScenarioMap>(), {
        attemptTransaction: attemptTransaction as any,
      });
      const client = new PhenylEntityClient<ScenarioMap>(dbClient);
      const e = await client.transaction(async () => {}).catch((err) => err);
      expect(e).toBe(lost);
      expect(writeResultOf(e)).toBe("unknown");
      delete (lost as { detail?: unknown }).detail;
    }
  });
});
