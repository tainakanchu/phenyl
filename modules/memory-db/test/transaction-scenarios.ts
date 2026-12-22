/**
 * Scenarios of `PhenylEntityClient#transaction` (ADR-0021) run on a DB:
 * memory-db (`transaction.test.ts`) and mongodb
 * (`modules/mongodb/test/transaction.test.ts`, which imports this file).
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import PhenylRestApi from "@phenylene/rest-api";
import {
  BaseEntityClient,
  DbClient,
  EntityClient,
  GeneralDbClient,
  TransactionalEntityClient,
} from "@phenylene/interfaces";
import { createServerError, writeResultOf } from "@phenylene/utils";

type Account = { id: string; n: number; tags?: string[] };
type Order = { id: string; status: string };
export type ScenarioMap = { account: Account; order: Order };
type Client = TransactionalEntityClient<ScenarioMap>;
type Tx = EntityClient<ScenarioMap>;
type Db = DbClient<ScenarioMap>;

export type ScenarioDb = {
  entityClient: Client;
  close?: () => Promise<void> | void;
};

const ENTITY_NAMES = ["account", "order", "_PhenylSession"];
const inc = (n: number) => ({ $inc: { n } });
const boom = new Error("boom");

/** A promise and its resolver. */
function gate(): { opened: Promise<void>; open: () => void } {
  let open = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

const sleep = (msec: number) => new Promise((r) => setTimeout(r, msec));

async function rejection(promise: Promise<unknown>): Promise<any> {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

/**
 * One call per method of `tx`: `run` calls it after `account` "a1" was set to
 * n = 50 in the transaction, and `seen` is what it must have returned
 * (matched partially) or done (read through `tx` afterwards).
 */
type Call<C> = {
  run: (client: C) => Promise<unknown>;
  returns?: unknown;
  /** The ids of the accounts of the transaction afterwards. */
  leaves?: { [id: string]: number };
};

const entityCalls: Record<keyof BaseEntityClient, Call<Tx>[]> = {
  find: [
    {
      run: (c) => c.find({ entityName: "account", where: { n: 50 } }),
      returns: { entities: [{ id: "a1" }] },
    },
  ],
  findOne: [
    {
      run: (c) => c.findOne({ entityName: "account", where: { n: 50 } }),
      returns: { entity: { id: "a1" } },
    },
  ],
  get: [
    {
      run: (c) => c.get({ entityName: "account", id: "a1" }),
      returns: { entity: { n: 50 } },
    },
  ],
  getByIds: [
    {
      run: (c) => c.getByIds({ entityName: "account", ids: ["a1"] }),
      returns: { entities: [{ n: 50 }] },
    },
  ],
  pull: [
    {
      run: (c) => c.pull({ entityName: "account", id: "a1", versionId: null }),
      returns: { entity: { n: 50 } },
    },
  ],
  insertOne: [
    {
      run: (c) =>
        c.insertOne({ entityName: "account", value: { id: "a3", n: 3 } }),
      returns: { n: 1 },
      leaves: { a1: 50, a2: 2, a3: 3 },
    },
  ],
  insertMulti: [
    {
      run: (c) =>
        c.insertMulti({
          entityName: "account",
          values: [
            { id: "a3", n: 3 },
            { id: "a4", n: 4 },
          ],
        }),
      returns: { n: 2 },
      leaves: { a1: 50, a2: 2, a3: 3, a4: 4 },
    },
  ],
  insertAndGet: [
    {
      run: (c) =>
        c.insertAndGet({ entityName: "account", value: { id: "a3", n: 3 } }),
      returns: { entity: { id: "a3", n: 3 } },
      leaves: { a1: 50, a2: 2, a3: 3 },
    },
  ],
  insertAndGetMulti: [
    {
      run: (c) =>
        c.insertAndGetMulti({
          entityName: "account",
          values: [{ id: "a3", n: 3 }],
        }),
      returns: { entities: [{ id: "a3", n: 3 }] },
      leaves: { a1: 50, a2: 2, a3: 3 },
    },
  ],
  updateById: [
    {
      run: (c) =>
        c.updateById({ entityName: "account", id: "a1", operation: inc(1) }),
      returns: { n: 1 },
      leaves: { a1: 51, a2: 2 },
    },
  ],
  updateMulti: [
    {
      run: (c) =>
        c.updateMulti({
          entityName: "account",
          where: { n: 50 },
          operation: inc(1),
        }),
      returns: { n: 1 },
      leaves: { a1: 51, a2: 2 },
    },
  ],
  updateAndGet: [
    {
      run: (c) =>
        c.updateAndGet({ entityName: "account", id: "a1", operation: inc(1) }),
      returns: { entity: { n: 51 } },
      leaves: { a1: 51, a2: 2 },
    },
  ],
  updateAndFetch: [
    {
      run: (c) =>
        c.updateAndFetch({
          entityName: "account",
          where: { n: 50 },
          operation: inc(1),
        }),
      returns: { entities: [{ n: 51 }] },
      leaves: { a1: 51, a2: 2 },
    },
  ],
  push: [
    {
      run: (c) =>
        c.push({
          entityName: "account",
          id: "a1",
          versionId: null,
          operations: [inc(1)],
        }),
      returns: { entity: { n: 51 } },
      leaves: { a1: 51, a2: 2 },
    },
    {
      run: (c) =>
        c.push({
          entityName: "account",
          id: "a1",
          versionId: null,
          operations: [inc(1), inc(2)],
        }),
      returns: { entity: { n: 53 } },
      leaves: { a1: 53, a2: 2 },
    },
  ],
  delete: [
    {
      run: (c) => c.delete({ entityName: "account", id: "a1" }),
      returns: { n: 1 },
      leaves: { a2: 2 },
    },
    {
      run: (c) => c.delete({ entityName: "account", where: { n: 50 } }),
      returns: { n: 1 },
      leaves: { a2: 2 },
    },
  ],
};

const dbCalls: Record<
  Exclude<keyof GeneralDbClient, "attemptTransaction">,
  Call<Db>[]
> = {
  find: [
    {
      run: (c) => c.find({ entityName: "account", where: { n: 50 } }),
      returns: [{ id: "a1" }],
    },
  ],
  findOne: [
    {
      run: (c) => c.findOne({ entityName: "account", where: { n: 50 } }),
      returns: { id: "a1" },
    },
  ],
  get: [
    {
      run: (c) => c.get({ entityName: "account", id: "a1" }),
      returns: { n: 50 },
    },
  ],
  getByIds: [
    {
      run: (c) => c.getByIds({ entityName: "account", ids: ["a1"] }),
      returns: [{ n: 50 }],
    },
  ],
  insertOne: [
    {
      run: (c) =>
        c.insertOne({ entityName: "account", value: { id: "a3", n: 3 } }),
      leaves: { a1: 50, a2: 2, a3: 3 },
    },
  ],
  insertMulti: [
    {
      run: (c) =>
        c.insertMulti({ entityName: "account", values: [{ id: "a3", n: 3 }] }),
      leaves: { a1: 50, a2: 2, a3: 3 },
    },
  ],
  insertAndGet: [
    {
      run: (c) =>
        c.insertAndGet({ entityName: "account", value: { id: "a3", n: 3 } }),
      returns: { id: "a3" },
      leaves: { a1: 50, a2: 2, a3: 3 },
    },
  ],
  insertAndGetMulti: [
    {
      run: (c) =>
        c.insertAndGetMulti({
          entityName: "account",
          values: [{ id: "a3", n: 3 }],
        }),
      returns: [{ id: "a3" }],
      leaves: { a1: 50, a2: 2, a3: 3 },
    },
  ],
  replaceOne: [
    {
      run: (c) =>
        c.replaceOne({
          entityName: "account",
          id: "a1",
          entity: { id: "a1", n: 7 },
        }),
      leaves: { a1: 7, a2: 2 },
    },
  ],
  updateById: [
    {
      run: (c) =>
        c.updateById({ entityName: "account", id: "a1", operation: inc(1) }),
      leaves: { a1: 51, a2: 2 },
    },
    {
      // Written by the transaction only: the check of the unmatched filter
      // must see it too (BadRequest, not NotFound).
      run: async (c) => {
        await c.insertOne({ entityName: "account", value: { id: "a3", n: 3 } });
        const e = await rejection(
          c.updateById({
            entityName: "account",
            id: "a3",
            operation: inc(1),
            filter: { n: 4 },
          })
        );
        return { type: e.type };
      },
      returns: { type: "BadRequest" },
      leaves: { a1: 50, a2: 2, a3: 3 },
    },
  ],
  updateAndGet: [
    {
      run: (c) =>
        c.updateAndGet({ entityName: "account", id: "a1", operation: inc(1) }),
      returns: { n: 51 },
      leaves: { a1: 51, a2: 2 },
    },
  ],
  updateAndFetch: [
    {
      run: (c) =>
        c.updateAndFetch({
          entityName: "account",
          where: { n: 50 },
          operation: inc(1),
        }),
      returns: [{ n: 51 }],
      leaves: { a1: 51, a2: 2 },
    },
  ],
  delete: [
    {
      run: (c) => c.delete({ entityName: "account", id: "a1" }),
      leaves: { a2: 2 },
    },
    {
      run: (c) => c.delete({ entityName: "account", where: { n: 50 } }),
      leaves: { a2: 2 },
    },
  ],
};

export function describeTransactionScenarios(
  dbName: string,
  setup: () => Promise<ScenarioDb>
) {
  describe(`transaction (${dbName})`, () => {
    let db: ScenarioDb;
    let client: Client;

    /** Everything stored, with the meta info, as seen from outside. */
    const stored = async () => {
      const all: { [entityName: string]: unknown[] } = {};
      for (const entityName of ENTITY_NAMES) {
        const entities = await (client.getDbClient() as GeneralDbClient).find({
          entityName,
          where: {},
        });
        all[entityName] = [...entities].sort((a, b) =>
          a.id < b.id ? -1 : a.id > b.id ? 1 : 0
        );
      }
      return structuredClone(all);
    };
    const n = async (id: string) =>
      (await client.get({ entityName: "account", id })).entity.n;
    const lock = (id: string, locked: boolean) =>
      client.getDbClient().updateById({
        entityName: "account",
        id,
        operation: locked
          ? { $set: { "_PhenylMeta.locked": { timestamp: "t" } } }
          : { $unset: { "_PhenylMeta.locked": "" } },
      });

    const clear = async () => {
      for (const entityName of ENTITY_NAMES) {
        await (client.getDbClient() as GeneralDbClient).delete({
          entityName,
          where: {},
        });
      }
    };

    beforeAll(async () => {
      db = await setup();
      client = db.entityClient;
    });
    afterAll(async () => {
      await clear();
      await db.close?.();
    });
    beforeEach(async () => {
      await clear();
      await client.insertMulti({
        entityName: "account",
        values: [
          { id: "a1", n: 1 },
          { id: "a2", n: 2 },
        ],
      });
      await client.insertOne({
        entityName: "order",
        value: { id: "o1", status: "new" },
      });
    });

    /** Writes of every kind over two entity names. */
    const writeAll = async (tx: Tx) => {
      await tx.insertOne({
        entityName: "order",
        value: { id: "o2", status: "new" },
      });
      await tx.updateById({
        entityName: "order",
        id: "o1",
        operation: { $set: { status: "paid" } },
      });
      await tx.push({
        entityName: "account",
        id: "a1",
        versionId: null,
        operations: [inc(10), inc(100)],
      });
      await tx.delete({ entityName: "account", id: "a2" });
    };

    it("commits every write, and resolves with the result of the callback", async () => {
      const result = await client.transaction(async (tx) => {
        await writeAll(tx);
        return "done";
      });
      expect(result).toBe("done");
      expect(await stored()).toMatchObject({
        order: [
          { id: "o1", status: "paid" },
          { id: "o2", status: "new" },
        ],
        account: [{ id: "a1", n: 111 }],
      });
    });

    it("undoes every write when the callback throws, and rejects with that error, marked notApplied", async () => {
      const before = await stored();
      const error = new Error("app error");
      const e = await rejection(
        client.transaction(async (tx) => {
          await writeAll(tx);
          throw error;
        })
      );
      expect(e).toBe(error);
      expect(writeResultOf(e)).toBe("notApplied");
      expect(await stored()).toEqual(before);
    });

    it("isolates: reads its own writes, and shows nothing outside before the end", async () => {
      const before = await stored();
      const written = gate();
      const checked = gate();
      const running = client.transaction(async (tx) => {
        await writeAll(tx);
        const { entity } = await tx.get({ entityName: "account", id: "a1" });
        expect(entity.n).toBe(111);
        const { entities } = await tx.find({ entityName: "order", where: {} });
        expect(entities).toHaveLength(2);
        written.open();
        await checked.opened;
      });
      await written.opened;
      expect(await stored()).toEqual(before);
      checked.open();
      await running;
      expect(await n("a1")).toBe(111);
    });

    it("reads one snapshot, whatever is written meanwhile", async () => {
      const read = gate();
      const changed = gate();
      const running = client.transaction(async (tx) => {
        const first = await tx.get({ entityName: "account", id: "a1" });
        read.open();
        await changed.opened;
        const second = await tx.get({ entityName: "account", id: "a1" });
        return [first.entity.n, second.entity.n];
      });
      await read.opened;
      await client.updateById({
        entityName: "account",
        id: "a1",
        operation: inc(5),
      });
      changed.open();
      expect(await running).toEqual([1, 1]);
      expect(await n("a1")).toBe(6);
    });

    describe("every method takes part", () => {
      const check = async <C>(call: Call<C>, clientOf: (tx: Tx) => C) => {
        const before = await stored();
        let returned: unknown;
        let left: unknown;
        const e = await rejection(
          client.transaction(async (tx) => {
            await tx.updateById({
              entityName: "account",
              id: "a1",
              operation: { $set: { n: 50 } },
            });
            returned = await call.run(clientOf(tx));
            const { entities } = await tx.find({
              entityName: "account",
              where: {},
            });
            left = Object.fromEntries(entities.map((a) => [a.id, a.n]));
            throw boom;
          })
        );
        expect(e).toBe(boom);
        if (call.returns !== undefined) {
          expect(returned).toMatchObject(call.returns as object);
        }
        expect(left).toEqual(call.leaves ?? { a1: 50, a2: 2 });
        expect(await stored()).toEqual(before);
      };

      for (const [name, calls] of Object.entries(entityCalls)) {
        it.each(calls)(`tx.${name} (%#)`, (call) => check(call, (tx) => tx));
      }
      for (const [name, calls] of Object.entries(dbCalls)) {
        it.each(calls)(`tx.getDbClient().${name} (%#)`, (call) =>
          check(call, (tx) => tx.getDbClient())
        );
      }

      it("tx.createSessionClient()", async () => {
        const before = await stored();
        const session = (id: string, expiredAt: number) => ({
          id,
          expiredAt: new Date(expiredAt).toISOString(),
          entityName: "user",
          userId: "u1",
        });
        const later = Date.now() + 100_000;
        const e = await rejection(
          client.transaction(async (tx) => {
            const sessions = tx.createSessionClient();
            await sessions.create(session("s1", later));
            await sessions.set(session("s2", later));
            await sessions.set(session("expired", 0));
            expect(await sessions.get("s1")).toMatchObject({ userId: "u1" });
            // Deletes it, and waits for that: the next call is not refused.
            expect(await sessions.get("expired")).toBe(undefined);
            expect(await sessions.delete("s2")).toBe(true);
            const left = await (tx.getDbClient() as GeneralDbClient).find({
              entityName: "_PhenylSession",
              where: {},
            });
            expect(left.map((s) => s.id)).toEqual(["s1"]);
            throw boom;
          })
        );
        expect(e).toBe(boom);
        expect(await stored()).toEqual(before);
      });
    });

    describe("conflicts and retries", () => {
      /** Reads n, then writes n + 1: loses an update unless it is retried. */
      const readThenWrite = async (tx: Tx, between?: () => Promise<void>) => {
        const { entity } = await tx.get({ entityName: "account", id: "a1" });
        await between?.();
        await tx.updateById({
          entityName: "account",
          id: "a1",
          operation: { $set: { n: entity.n + 1 } },
        });
      };

      it("two concurrent transactions on one entity: both are applied, one of them after a retry", async () => {
        let reads = 0;
        let runs = 0;
        const bothRead = gate();
        const run = () =>
          client.transaction(async (tx) => {
            runs++;
            await readThenWrite(tx, async () => {
              if (++reads === 2) bothRead.open();
              await bothRead.opened;
            });
            await tx.insertOne({
              entityName: "order",
              value: { id: `run${runs}`, status: "new" },
            });
          });
        await Promise.all([run(), run()]);
        expect(await n("a1")).toBe(3);
        expect(runs).toBeGreaterThanOrEqual(3);
        // Nothing is left of the attempt that was undone.
        const { entities } = await client.find({
          entityName: "order",
          where: {},
        });
        expect(entities).toHaveLength(3);
      });

      it.each([
        ["swallowed", async (_e: unknown) => {}],
        [
          "wrapped",
          async (e: unknown) => {
            throw new Error("cannot save", { cause: e });
          },
        ],
      ])(
        "a conflict whose error the callback has %s is still retried",
        async (_, handle) => {
          let runs = 0;
          await client.transaction(async (tx) => {
            runs++;
            const { entity } = await tx.get({
              entityName: "account",
              id: "a1",
            });
            if (runs === 1) await outside();
            await tx
              .updateById({
                entityName: "account",
                id: "a1",
                operation: { $set: { n: entity.n + 1 } },
              })
              .catch(handle);
          });
          expect(runs).toBe(2);
          expect(await n("a1")).toBe(12);
        }
      );

      // An ordinary write of a1, made outside the callback's async context.
      let requestWrite: () => void;
      let writeDone: Promise<unknown>;
      beforeEach(() => {
        const requested = gate();
        requestWrite = requested.open;
        writeDone = requested.opened.then(() =>
          client.updateById({
            entityName: "account",
            id: "a1",
            operation: inc(10),
          })
        );
      });
      const outside = async () => {
        requestWrite();
        await writeDone;
      };

      it("gives up after maxRetryTimeMsec (0: a single attempt)", async () => {
        let runs = 0;
        const e = await rejection(
          client.transaction(
            async (tx) => {
              runs++;
              await readThenWrite(tx, outside);
            },
            { maxRetryTimeMsec: 0 }
          )
        );
        expect(runs).toBe(1);
        expect(e).toMatchObject({ type: "InternalServer", at: "server" });
        expect(e.message).toMatch(/Gave up after 1 attempt/);
        expect(e.cause).toBeInstanceOf(Error);
        expect(writeResultOf(e)).toBe("notApplied");
        expect(await n("a1")).toBe(11);
      });

      it("refuses an invalid maxRetryTimeMsec before the callback", async () => {
        for (const maxRetryTimeMsec of [-1, NaN, Infinity]) {
          const e = await rejection(
            client.transaction(() => expect.fail("called"), {
              maxRetryTimeMsec,
            })
          );
          expect(e).toBeInstanceOf(RangeError);
        }
      });
    });

    describe("push", () => {
      const read = (id: string) =>
        client.getDbClient().get({ entityName: "account", id }) as Promise<any>;
      const command = {
        entityName: "account" as const,
        operations: [inc(1), inc(2)],
        operationIds: ["op1", "op2"],
      };

      it("gives the versions and the result of an ordinary push, and leaves no lock", async () => {
        const versionOf = async (id: string) =>
          (await client.get({ entityName: "account", id })).versionId;
        const [v1, v2] = [await versionOf("a1"), await versionOf("a2")];
        const ordinary = await client.push({
          ...command,
          id: "a1",
          versionId: v1,
        });
        const inTransaction = await client.transaction((tx) =>
          tx.push({ ...command, id: "a2", versionId: v2 })
        );
        const withoutVersions = (r: any) => ({
          ...r,
          versionId: "",
          prevVersionId: "",
        });
        expect(withoutVersions(inTransaction)).toEqual(
          withoutVersions(ordinary)
        );
        const [a1, a2] = [await read("a1"), await read("a2")];
        expect(inTransaction.versionId).toBe(a2._PhenylMeta.versions[2].id);
        expect(inTransaction.prevVersionId).toBe(a2._PhenylMeta.versions[1].id);
        const opsOf = (a: any) =>
          a._PhenylMeta.versions.map(({ op, opId }: any) => ({ op, opId }));
        expect(opsOf(a2).slice(1)).toEqual(opsOf(a1).slice(1));
        expect(a2._PhenylMeta).not.toHaveProperty("locked");
      });

      it("deduplicates by operation id, also against an earlier transaction, but not an undone one", async () => {
        const push = (tx: Tx) =>
          tx.push({ ...command, id: "a1", versionId: null });
        await rejection(
          client.transaction(async (tx) => {
            await push(tx);
            throw boom;
          })
        );
        const first = await client.transaction(push);
        expect(first).toMatchObject({ appliedOperationIds: ["op1", "op2"] });
        const again = await client.transaction(push);
        expect(again).toMatchObject({
          appliedOperationIds: [],
          duplicateOperationIds: ["op1", "op2"],
          entity: { n: 4 },
        });
        expect(await n("a1")).toBe(4);
      });

      it("a concurrent ordinary push of the same operations is applied once", async () => {
        const read = gate();
        const pushed = gate();
        const running = client.transaction(async (tx) => {
          await tx.get({ entityName: "account", id: "a1" });
          read.open();
          await pushed.opened;
          return tx.push({ ...command, id: "a1", versionId: null });
        });
        await read.opened;
        await client.push({ ...command, id: "a1", versionId: null });
        pushed.open();
        await running;
        expect(await n("a1")).toBe(4);
      });

      it("never commits half a push, even when the callback catches its error", async () => {
        const before = await stored();
        const e = await rejection(
          client.transaction(async (tx) => {
            await tx
              .push({
                entityName: "account",
                id: "a1",
                versionId: null,
                // n is a number: the second operation is invalid.
                operations: [inc(1), { $push: { n: "x" } }],
              })
              .catch(() => {});
          })
        );
        expect(writeResultOf(e)).toBe("notApplied");
        expect(await stored()).toEqual(before);
      });

      it("a refused push writes nothing, and may be caught", async () => {
        await client.transaction(async (tx) => {
          const missing = await rejection(
            tx.push({ ...command, id: "none", versionId: null })
          );
          expect(missing.type).toBe("NotFound");
          const malformed = await rejection(
            tx.push({
              ...command,
              id: "a1",
              versionId: null,
              operationIds: ["1"],
            })
          );
          expect(malformed.type).toBe("BadRequest");
          await tx.updateById({
            entityName: "account",
            id: "a2",
            operation: inc(1),
          });
        });
        expect(await n("a1")).toBe(1);
        expect(await n("a2")).toBe(3);
      });

      const writesOfLocked: [string, (tx: Tx) => Promise<unknown>][] = [
        [
          "push",
          (tx) =>
            tx.push({
              entityName: "account",
              id: "a1",
              versionId: null,
              operations: [inc(1)],
            }),
        ],
        [
          "updateById",
          (tx) =>
            tx.updateById({
              entityName: "account",
              id: "a1",
              operation: inc(1),
            }),
        ],
        [
          "updateMulti",
          (tx) =>
            tx.updateMulti({
              entityName: "account",
              where: { id: "a1" },
              operation: inc(1),
            }),
        ],
        [
          "delete by id",
          (tx) => tx.delete({ entityName: "account", id: "a1" }),
        ],
        [
          "delete by where",
          (tx) => tx.delete({ entityName: "account", where: { n: 1 } }),
        ],
      ];
      it.each(writesOfLocked)(
        "%s waits (by retrying) for the lock of an ordinary push",
        async (name, write) => {
          await lock("a1", true);
          let runs = 0;
          const running = client.transaction(async (tx) => {
            runs++;
            // Even when the callback swallows it.
            await write(tx).catch(() => {});
          });
          await sleep(60);
          await lock("a1", false);
          await running;
          expect(runs).toBeGreaterThan(1);
          const { entities } = await client.find({
            entityName: "account",
            where: { id: "a1" },
          });
          expect(entities).toEqual(
            name.startsWith("delete") ? [] : [{ id: "a1", n: 2 }]
          );
        }
      );

      describe("reads of an ordinary push that is half done", () => {
        /** a1 as an ordinary push of several operations leaves it midway. */
        const halfDone = (operation: object) =>
          client.getDbClient().updateById({
            entityName: "account",
            id: "a1",
            operation: operation as any,
          });
        const start = () =>
          halfDone({
            $set: { n: 99, "_PhenylMeta.locked": { timestamp: "t" } },
          });
        const rollBack = () =>
          halfDone({ $set: { n: 1 }, $unset: { "_PhenylMeta.locked": "" } });

        const byId = { entityName: "account" as const, id: "a1" };
        const where = { id: "a1" };
        const reads: [string, (tx: Tx) => Promise<number>][] = [
          ["get", async (tx) => (await tx.get(byId)).entity.n],
          [
            "getByIds",
            async (tx) =>
              (await tx.getByIds({ entityName: "account", ids: ["a1"] }))
                .entities[0].n,
          ],
          [
            "find",
            async (tx) =>
              (await tx.find({ entityName: "account", where })).entities[0].n,
          ],
          [
            "findOne",
            async (tx) =>
              (await tx.findOne({ entityName: "account", where })).entity.n,
          ],
          [
            "pull",
            async (tx) =>
              ((await tx.pull({ ...byId, versionId: null })) as any).entity.n,
          ],
        ];

        it.each(reads)(
          "%s never gives a value that is then rolled back",
          async (_, read) => {
            await start();
            let runs = 0;
            const running = client.transaction(async (tx) => {
              runs++;
              // Even when the callback swallows the refusal.
              const value = await read(tx).catch(() => -1);
              await tx.updateById({
                entityName: "account",
                id: "a2",
                operation: { $set: { n: value } },
              });
            });
            await sleep(60);
            await rollBack();
            await running;
            expect(runs).toBeGreaterThan(1);
            expect(await n("a2")).toBe(1);
          }
        );

        it("known limit: a filter that the half-done state does not match misses the entity", async () => {
          await start();
          const { entities } = await client.transaction((tx) =>
            tx.find({ entityName: "account", where: { n: 1 } })
          );
          expect(entities).toEqual([]);
        });
      });

      it("gives up when the lock is not released", async () => {
        await lock("a1", true);
        const before = await stored();
        const e = await rejection(
          client.transaction(
            async (tx) => {
              await writeAll(tx);
            },
            { maxRetryTimeMsec: 50 }
          )
        );
        expect(e.message).toMatch(/locked by a push/);
        expect(writeResultOf(e)).toBe("notApplied");
        expect(await stored()).toEqual(before);
      });
    });

    describe("errors and misuse", () => {
      const update = (tx: Tx, id = "a1") =>
        tx.updateById({ entityName: "account", id, operation: inc(1) });

      it("NotFound may be caught: the transaction goes on", async () => {
        await client.transaction(async (tx) => {
          const e = await rejection(update(tx, "none"));
          expect(e.type).toBe("NotFound");
          expect(
            await tx.delete({ entityName: "account", id: "none" })
          ).toEqual({ n: 0 });
          await tx.insertOne({
            entityName: "account",
            value: { id: "none", n: 0 },
          });
        });
        expect(await n("none")).toBe(0);
      });

      it.each([
        ["Promise.all", (p: Promise<unknown>[]) => Promise.all(p)],
        [
          "Promise.allSettled",
          (p: Promise<unknown>[]) => Promise.allSettled(p),
        ],
      ])("refuses parallel operations (%s)", async (_, all) => {
        const before = await stored();
        const e = await rejection(
          client.transaction(async (tx) => {
            await all([update(tx, "a1"), update(tx, "a2")]);
          })
        );
        expect(e.message).toMatch(/while another operation was running/);
        expect(writeResultOf(e)).toBe("notApplied");
        expect(await stored()).toEqual(before);
      });

      it("undoes everything when a call was not awaited", async () => {
        const before = await stored();
        const e = await rejection(
          client.transaction(async (tx) => {
            await update(tx, "a2");
            void tx.push({
              entityName: "account",
              id: "a1",
              versionId: null,
              operations: [inc(1), inc(1)],
            });
          })
        );
        expect(e.message).toMatch(/Await every call/);
        expect(await stored()).toEqual(before);
      });

      it("refuses tx after the end", async () => {
        let leaked: Tx | undefined;
        await client.transaction(async (tx) => {
          leaked = tx;
        });
        const dbClient = leaked!.getDbClient();
        const before = await stored();
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        for (const call of [
          () => update(leaked!),
          () =>
            dbClient.updateById({
              entityName: "account",
              id: "a1",
              operation: inc(1),
            }),
          () => leaked!.createSessionClient().get("s1"),
        ]) {
          expect((await rejection(call())).message).toMatch(/had ended/);
        }
        // Reported even when the call was not awaited.
        expect(log).toHaveBeenCalledTimes(3);
        log.mockRestore();
        expect(await stored()).toEqual(before);
      });

      describe("the outer client inside the callback", () => {
        const outerCalls: ((tx: Tx) => Promise<unknown>)[] = [
          () => client.get({ entityName: "account", id: "a1" }),
          () => client.find({ entityName: "account", where: {} }),
          () => client.findOne({ entityName: "account", where: {} }),
          () => client.getByIds({ entityName: "account", ids: ["a1"] }),
          () =>
            client.pull({ entityName: "account", id: "a1", versionId: null }),
          () => client.insertOne({ entityName: "account", value: { n: 1 } }),
          () => client.insertMulti({ entityName: "account", values: [] }),
          () => update(client),
          () =>
            client.updateMulti({
              entityName: "account",
              where: {},
              operation: inc(1),
            }),
          () =>
            client.push({
              entityName: "account",
              id: "a1",
              versionId: null,
              operations: [],
            }),
          () => client.delete({ entityName: "account", id: "a1" }),
          () => client.transaction(async () => {}),
          (tx) => (tx as Client).transaction(async () => {}),
        ];

        it.each(outerCalls.map((call, i) => [i, call] as const))(
          "is refused, and the transaction fails even if the error is swallowed (%i)",
          async (_, call) => {
            const before = await stored();
            let refusal: any;
            const e = await rejection(
              client.transaction(async (tx) => {
                await update(tx, "a2");
                refusal = await rejection(call(tx));
              })
            );
            expect(refusal.message).toMatch(/outer entity client|nested/);
            expect(e).toBe(refusal);
            expect(writeResultOf(e)).toBe("notApplied");
            expect(await stored()).toEqual(before);
          }
        );

        it("is not refused once the transaction has ended", async () => {
          let later: Promise<unknown> | undefined;
          const ended = gate();
          await client.transaction(async () => {
            later = ended.opened.then(() =>
              client.get({ entityName: "account", id: "a1" })
            );
          });
          ended.open();
          expect(await later).toMatchObject({ entity: { n: 1 } });
        });

        /** A queue shared by requests, whose loop the first job starts. */
        const createQueue = (start: (loop: () => void) => void) => {
          const jobs: (() => Promise<void>)[] = [];
          let looping = false;
          const loop = async () => {
            looping = true;
            for (let job = jobs.shift(); job; job = jobs.shift()) await job();
            looping = false;
          };
          return <R>(run: () => Promise<R>) =>
            new Promise<R>((resolve, reject) => {
              jobs.push(() => run().then(resolve, reject));
              if (!looping) start(() => void loop());
            });
        };

        /** Another request's write, by a loop that the callback started. */
        const writeByQueue = async (start: (loop: () => void) => void) => {
          const enqueue = createQueue(start);
          const started = gate();
          const queued = gate();
          const written = gate();
          const transaction = client.transaction(async (tx) => {
            const own = enqueue(() => queued.opened);
            started.open();
            await update(tx);
            await own;
            await written.opened;
          });
          await started.opened;
          const other = enqueue(() =>
            client.insertOne({
              entityName: "order",
              value: { id: "o2", status: "new" },
            })
          );
          queued.open();
          const results = Promise.allSettled([transaction, other]);
          await other.catch(() => {});
          written.open();
          return results;
        };

        it("known false positive: shared code started in the callback is refused; the error tells how to avoid it", async () => {
          const [transaction, other] = await writeByQueue((loop) => loop());
          for (const result of [transaction, other]) {
            expect(result).toMatchObject({
              status: "rejected",
              reason: {
                message: expect.stringMatching(/a queue.*outsideTransaction/),
              },
            });
          }
          expect(await n("a1")).toBe(1);
        });

        it("outsideTransaction: a shared queue is not refused", async () => {
          const results = await writeByQueue((loop) =>
            client.outsideTransaction(loop)
          );
          expect(results.map((r) => r.status)).toEqual([
            "fulfilled",
            "fulfilled",
          ]);
          expect(await n("a1")).toBe(2);
        });

        it("outsideTransaction: a cached initialization works, is not undone, and does not open the rest", async () => {
          let cached: Promise<unknown> | undefined;
          const init = () =>
            (cached ??= client.outsideTransaction(async () => {
              await Promise.resolve();
              return client.insertAndGet({
                entityName: "order",
                value: { id: "init", status: "new" },
              });
            }));
          const e = await rejection(
            client.transaction(async (tx) => {
              expect(await init()).toMatchObject({ entity: { id: "init" } });
              await update(tx);
              throw boom;
            })
          );
          expect(e).toBe(boom);
          expect(await init()).toMatchObject({ entity: { id: "init" } });
          expect(await n("a1")).toBe(1);

          const refused = await rejection(
            client.transaction(async () => {
              expect(client.outsideTransaction(() => 1)).toBe(1);
              await update(client);
            })
          );
          expect(refused.message).toMatch(/outer entity client/);
        });
      });

      it("keeps the mark of an error that tells of another write", async () => {
        const error = Object.assign(createServerError("outside"), {
          detail: { writeResult: "unknown" },
        });
        const e = await rejection(
          client.transaction(async () => {
            throw error;
          })
        );
        expect(writeResultOf(e)).toBe("unknown");
      });
    });

    it("a custom command that fails midway leaves nothing behind, and can be run again", async () => {
      let fail = true;
      const published: unknown[] = [];
      const api = new PhenylRestApi(
        {
          customCommands: {
            pay: {
              authorize: async () => true,
              execute: async () => {
                await client.transaction(async (tx) => {
                  // Fails when run on a half-done state.
                  await tx.findOne({
                    entityName: "order",
                    where: { id: "o1", status: "new" },
                  });
                  await tx.updateById({
                    entityName: "order",
                    id: "o1",
                    operation: { $set: { status: "paid" } },
                  });
                  await update(tx);
                  if (fail) throw new Error("no luck");
                  await update(tx, "a2");
                });
                return { ok: 1, result: null } as any;
              },
            },
          },
        } as any,
        {
          entityClient: client,
          versionDiffPublisher: {
            publishVersionDiff: (diff: unknown) => published.push(diff),
          },
        }
      );
      const update = (tx: Tx, id = "a1") =>
        tx.updateById({ entityName: "account", id, operation: inc(1) });
      const run = () =>
        api.handleRequestData({
          method: "runCustomCommand",
          payload: { name: "pay", params: {} },
        } as any) as Promise<any>;

      const before = await stored();
      const failed = await run();
      expect(failed.type).toBe("error");
      expect(failed.payload.message).toBe("no luck");
      // The server cannot tell what else the command has written.
      expect(failed.payload.detail).toEqual({ writeResult: "unknown" });
      expect(await stored()).toEqual(before);

      fail = false;
      expect((await run()).type).toBe("runCustomCommand");
      expect([await n("a1"), await n("a2")]).toEqual([2, 3]);
      expect(published).toEqual([]);
    });
  });
}
