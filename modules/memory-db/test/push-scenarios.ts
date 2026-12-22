/**
 * What an ordinary push promises (ADR-0022), on a DbClient with transactions
 * and on one without (the degraded mode). Run by memory-db (`push.test.ts`)
 * and, imported by path, by `modules/mongodb/test/push.test.ts`.
 *
 * Faults are injected between the entity client and the DbClient, at every
 * update that a push sends, whichever they are, so that the scenarios do not
 * depend on how `push` works.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  PhenylEntityClient,
  PhenylEntityClientOptions,
} from "@phenylene/central-state";
import {
  DbClient,
  GeneralDbClient,
  PushCommandResult,
} from "@phenylene/interfaces";
import { writeResultOf } from "@phenylene/utils";
import { update as sp2Update } from "sp2";
import { LegacyEntityClient } from "./legacy-push.js";

export type Doc = {
  id: string;
  n: number;
  log: string[];
  text: string;
  [field: string]: any;
};
export type PushMap = { doc: Doc };

export type PushDb = {
  dbClient: DbClient<PushMap>;
  /** Whether several operations are one write. */
  isAtomic: boolean;
  /**
   * Whether a write waits for a transaction that has written the entity (on
   * MongoDB): it must not be awaited inside of it.
   */
  writesWait?: boolean;
  /** What the end of a server's process does to its open transactions. */
  afterCrash?: () => Promise<void>;
  close?: () => Promise<void> | void;
};

type Entity = Doc & {
  _PhenylMeta: {
    versions: { id: string; op: string; opId?: string }[];
    locked?: Record<string, any>;
  };
};
type Write = {
  /** 1 for the first update sent. */
  index: number;
  inTransaction: boolean;
  command: any;
  call: () => Promise<any>;
};
type Fault = (write: Write) => Promise<any>;
type Client = PhenylEntityClient<PushMap>;
type Create = (
  fault?: Fault,
  options?: PhenylEntityClientOptions<PushMap> & { lockExpiryMsec?: number }
) => Client;

const ID = "d1";
const doc = { entityName: "doc" as const, id: ID };

export const sleep = (msec: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, msec);
  });
const never = () => new Promise<never>(() => {});

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

/** `db` with every update, also in a transaction, sent through `fault`. */
export function withFaults(
  db: DbClient<PushMap>,
  fault: Fault
): DbClient<PushMap> {
  let index = 0;
  const wrap = (target: GeneralDbClient, inTransaction: boolean) =>
    new Proxy(target, {
      get(_, name) {
        const value = Reflect.get(target, name);
        if (typeof value !== "function") return value;
        const call = value.bind(target);
        if (
          ["updateById", "updateAndGet", "replaceOne"].includes(name as string)
        ) {
          return (command: any) =>
            fault({
              index: ++index,
              inTransaction,
              command,
              call: () => call(command),
            });
        }
        if (name === "attemptTransaction") {
          return (fn: (tx: GeneralDbClient) => Promise<unknown>) =>
            call((tx: GeneralDbClient) => fn(wrap(tx, true)));
        }
        return call;
      },
    });
  return wrap(db as unknown as GeneralDbClient, false) as DbClient<PushMap>;
}

/** Makes the lock of the entity older. */
async function ageLock(db: DbClient<PushMap>, msec: number) {
  const { locked } = ((await db.get(doc)) as Entity)._PhenylMeta;
  const { timestamp, renewedAt } = locked!;
  const older = (time: any) => new Date(new Date(time).getTime() - msec);
  await db.updateById({
    ...doc,
    operation: {
      $set: {
        "_PhenylMeta.locked.timestamp": older(timestamp).toISOString(),
        ...(renewedAt !== undefined && {
          "_PhenylMeta.locked.renewedAt": older(renewedAt),
        }),
      },
    },
  });
}

/** The DbClient as one that has no transactions. */
export function withoutTransactions(db: DbClient<PushMap>): DbClient<PushMap> {
  return new Proxy(db, {
    get(target, name) {
      if (name === "attemptTransaction") return undefined;
      const value = Reflect.get(target, name);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** An operation that leaves `token` in the entity, once per application. */
const op = (token: string): any => ({
  $inc: { n: 1 },
  $push: { log: token },
});
/** Refused by every database: `text` is not an array. */
const invalid: any = { $push: { text: 1 } };

const settle = <R>(promise: Promise<R>) =>
  promise.then(
    (value) => ({ value, error: undefined }),
    (error: any) => ({ value: undefined, error })
  );

export function describePushScenarios(
  name: string,
  setup: () => Promise<PushDb>
) {
  describe(`push scenarios (${name})`, () => {
    let db: PushDb;
    let direct: Client;
    let base: string;

    /** `lockExpiryMsec`: shorter than the option allows. */
    const create: Create = (fault, { lockExpiryMsec, ...options } = {}) => {
      const client = new PhenylEntityClient<PushMap>(
        fault === undefined ? db.dbClient : withFaults(db.dbClient, fault),
        { validatePushCommand: () => {}, ...options }
      );
      if (lockExpiryMsec !== undefined) {
        Object.assign(client, { pushLockExpiryMsec: lockExpiryMsec });
      }
      return client;
    };
    const stored = async () => (await db.dbClient.get(doc)) as Entity;
    const count = (entity: Entity, token: string) =>
      entity.log.filter((t) => t === token).length;
    const command = (tokens: string[], versionId: string | null = base) => ({
      ...doc,
      versionId,
      operations: tokens.map(op),
      operationIds: tokens,
    });
    const other = (operation: any = { $set: { other: "acknowledged" } }) =>
      direct.updateById({ ...doc, operation });
    const reset = async () => {
      await db.dbClient.delete({ entityName: "doc", where: {} });
      const { versionId } = await direct.insertAndGet({
        entityName: "doc",
        value: { id: ID, n: 0, log: [], text: "t" },
      });
      base = versionId;
    };
    /** The entity of a client that had it at `base`, after its push and a pull. */
    const clientAfter = async (
      result: PushCommandResult<Doc>,
      operations: any[]
    ) => {
      const initial = { id: ID, n: 0, log: [], text: "t" };
      const pushed = result.hasEntity
        ? result.entity
        : sp2Update(initial, ...(result.operations as any[]), ...operations);
      const pulled: any = await direct.pull({
        ...doc,
        versionId: result.versionId,
      });
      return pulled.pulled
        ? sp2Update(pushed as Doc, ...pulled.operations)
        : pulled.entity;
    };
    const server = async () => (await direct.get(doc)).entity;

    beforeAll(async () => {
      db = await setup();
      direct = create();
      // memory-db knows an entity name only once there is an entity.
      await direct.insertOne({
        entityName: "doc",
        value: { n: 0, log: [], text: "t" },
      });
    });
    afterAll(async () => {
      await db.dbClient.delete({ entityName: "doc", where: {} });
      await db.close?.();
    });
    beforeEach(reset);

    /** Awaits `write` unless it would wait for the push itself. */
    const meanwhile = async (
      { inTransaction, index }: Write,
      write: () => Promise<unknown>,
      started: Promise<unknown>[]
    ) => {
      const writing = write();
      started.push(writing);
      if (!(db.writesWait && inTransaction && index > 1)) await writing;
    };

    describe("an acknowledged write is never erased", () => {
      it("updateById during a refused push", async () => {
        // Between any two writes of the push, whatever they are.
        for (let at = 1; at <= 4; at++) {
          await reset();
          const started: Promise<unknown>[] = [];
          const client = create(
            async (write) => {
              if (write.index === at) await meanwhile(write, other, started);
              return write.call();
            },
            {
              validatePushCommand: () => {
                throw new Error("refused");
              },
            }
          );
          const { error } = await settle(client.push(command(["a"])));
          expect(error.message).toBe("refused");
          expect(writeResultOf(error)).toBe("notApplied");
          await Promise.all(started);
          const entity = await stored();
          expect(entity.other).toBe(
            started.length > 0 ? "acknowledged" : undefined
          );
          expect(entity._PhenylMeta.versions).toHaveLength(1 + started.length);
        }
      });

      it("a refused push writes nothing", async () => {
        let writes = 0;
        const client = create(
          (write) => {
            writes++;
            return write.call();
          },
          {
            validatePushCommand: () => {
              throw new Error("refused");
            },
          }
        );
        await settle(client.push(command(["a", "b"])));
        expect(writes).toBe(0);
      });

      it("updateById during a push whose last operation fails: kept, and the push undone", async () => {
        for (let at = 1; at <= 6; at++) {
          await reset();
          const started: Promise<unknown>[] = [];
          const client = create(async (write) => {
            if (write.index === at) await meanwhile(write, other, started);
            return write.call();
          });
          const { error } = await settle(
            client.push({
              ...command(["a", "b"]),
              operations: [op("a"), invalid],
            })
          );
          expect(writeResultOf(error)).toBe("notApplied");
          await Promise.all(started);
          const entity = await stored();
          expect(entity).toMatchObject({ n: 0, log: [], text: "t" });
          expect(entity.other).toBe(
            started.length > 0 ? "acknowledged" : undefined
          );
          expect(entity._PhenylMeta.versions).toHaveLength(1 + started.length);
          expect(entity._PhenylMeta.locked).toBeUndefined();
        }
      });

      it("a push of one operation: applied, its answer lost, and another push acknowledged", async () => {
        const started: Promise<unknown>[] = [];
        const client = create(async ({ command: { operation }, call }) => {
          const result = await call();
          if (started.length === 0 && operation?.$push?.log !== undefined) {
            started.push(direct.push(command(["other"])));
            await started[0];
            throw new Error("the read-back failed");
          }
          return result;
        });
        const { value, error } = await settle(client.push(command(["a"])));
        expect(started).toHaveLength(1);
        const entity = await stored();
        expect(entity.log).toEqual(["a", "other"]);
        expect(entity.n).toBe(2);
        // What is stored tells that it was applied.
        expect(error).toBeUndefined();
        expect(await clientAfter(value!, [op("a")])).toEqual(await server());
      });

      it.each([
        ["1 operation", ["a"]],
        ["3 operations", ["a", "b", "c"]],
      ])(
        "%s, the answer of any one write lost: nothing stays locked, and the result is true",
        async (_, tokens) => {
          for (let at = 1; at <= 5; at++) {
            await reset();
            const client = create(async ({ index, call }) => {
              const result = await call();
              if (index === at) throw new Error("answer lost");
              return result;
            });
            const { error } = await settle(client.push(command(tokens)));
            const entity = await stored();
            expect(entity._PhenylMeta.locked).toBeUndefined();
            const applied = tokens.filter((t) => count(entity, t) === 1);
            expect(entity.log).toEqual(applied);
            if (error === undefined) expect(applied).toEqual(tokens);
            else if (writeResultOf(error) === "notApplied") {
              expect(applied).toEqual([]);
            }
            // Nothing keeps the next push out.
            await direct.push(command(tokens));
            expect((await stored()).log).toEqual(tokens);
          }
        }
      );

      it("every write failing after the first: not locked for good, never reported as not applied if it was", async () => {
        const client = create(({ index, call }) =>
          index === 1 ? call() : Promise.reject(new Error("connection lost"))
        );
        const { error } = await settle(client.push(command(["a", "b"])));
        const entity = await stored();
        if (db.isAtomic) {
          expect(writeResultOf(error)).toBe("notApplied");
          expect(entity.log).toEqual([]);
          expect(entity._PhenylMeta.locked).toBeUndefined();
        } else {
          expect(writeResultOf(error)).toBe("unknown");
          expect(error).toMatchObject({ type: "InternalServer", at: "server" });
          expect(entity.log).toEqual(["a"]);
          // The next one removes the lock once it has expired.
          await sleep(20);
          const next = create(undefined, { lockExpiryMsec: 10 });
          await next.push(command(["a", "b"]));
          expect((await stored()).log).toEqual(["a", "b"]);
        }
      });
    });

    describe("clients do not diverge", () => {
      it.each([
        ["1 operation", ["a"]],
        ["3 operations", ["a", "b", "c"]],
      ])("updateById during a push of %s", async (_, tokens) => {
        for (const after of [false, true]) {
          for (let at = 1; at <= 5; at++) {
            await reset();
            const started: Promise<unknown>[] = [];
            const client = create(async (write) => {
              const interfere = () =>
                meanwhile(write, () => other(op("other")), started);
              if (write.index !== at) return write.call();
              if (!after) await interfere();
              const result = await write.call();
              if (after) {
                await meanwhile(
                  // The transaction has written now.
                  { ...write, index: write.index + 1 },
                  () => other(op("other")),
                  started
                );
              }
              return result;
            });
            const result = await client.push(command(tokens));
            await Promise.all(started);
            const entity = await server();
            expect(entity.n).toBe(tokens.length + started.length);
            expect(entity.log).toHaveLength(entity.n);
            expect(await clientAfter(result, tokens.map(op))).toEqual(entity);
          }
        }
      });
    });

    describe("a server that stops in the middle of a push", () => {
      for (const tokens of [["a"], ["a", "b", "c"]]) {
        for (let at = 1; at <= tokens.length; at++) {
          for (const when of ["before", "after"]) {
            it(`${tokens.length} operation(s), ${when} write ${at}: a resend applies each exactly once`, async () => {
              const stopped = gate();
              let isStopped = false;
              const client = create(async ({ index, call }) => {
                if (isStopped) return never();
                if (index === at) {
                  isStopped = true;
                  if (when === "after") await call();
                  stopped.open();
                  return never();
                }
                return call();
              });
              void client.push(command(tokens));
              await stopped.opened;
              await db.afterCrash?.();

              const entity = await stored();
              const applied = entity.log.length;
              if (db.isAtomic || applied === 0) {
                expect(entity._PhenylMeta.locked).toBeUndefined();
              }
              if (db.isAtomic) expect([0, tokens.length]).toContain(applied);
              expect(entity.log).toEqual(tokens.slice(0, applied));

              await sleep(20);
              const next = create(undefined, { lockExpiryMsec: 10 });
              const result = await next.push(command(tokens));
              expect(result.duplicateOperationIds).toEqual(
                tokens.slice(0, applied)
              );
              const after = await stored();
              expect(after.log).toEqual(tokens);
              expect(after.n).toBe(tokens.length);
              expect(after._PhenylMeta.locked).toBeUndefined();
            });
          }
        }
      }
    });

    describe("a push that pauses while others push", () => {
      it.each([
        ["goes on", op("b")],
        ["fails", invalid],
      ])(
        "and then %s: the other push is kept whole, a resend completes",
        async (_, second) => {
          for (const at of [1, 2]) {
            await reset();
            const paused = gate();
            const resumed = gate();
            const slow = create(async ({ index, call }) => {
              if (index === at) {
                paused.open();
                await resumed.opened;
              }
              return call();
            });
            const operations = [op("a"), second, op("c")];
            const slowPush = settle(
              slow.push({ ...command(["a", "b", "c"]), operations })
            );
            await paused.opened;
            await sleep(20);
            const pushing = create(undefined, { lockExpiryMsec: 10 }).push(
              command(["X", "Y"])
            );
            if (db.writesWait && at > 1) await sleep(50);
            else await pushing;
            resumed.open();
            const { error } = await slowPush;
            await pushing;

            const entity = await stored();
            const x = entity.log.indexOf("X");
            expect(entity.log.slice(x, x + 2)).toEqual(["X", "Y"]);
            expect(entity._PhenylMeta.locked).toBeUndefined();
            expect(entity.n).toBe(entity.log.length);
            const own = entity.log.filter((t) => t !== "X" && t !== "Y");
            if (!db.isAtomic && at > 1) {
              expect(writeResultOf(error)).toBe("unknown");
            }
            if (error === undefined) expect(own).toEqual(["a", "b", "c"]);
            else if (writeResultOf(error) === "notApplied") {
              expect(own).toEqual([]);
            } else {
              // Only without transactions: it stopped at its next write.
              expect(db.isAtomic).toBe(false);
              expect(own).toEqual(["a"]);
            }
            if (second !== invalid) {
              await direct.push(command(["a", "b", "c"]));
              const completed = await stored();
              for (const token of ["a", "b", "c", "X", "Y"]) {
                expect(count(completed, token)).toBe(1);
              }
            }
          }
        }
      );
    });

    describe("unchanged", () => {
      it("one version per operation, the intermediate prevVersionId (D12), no _PhenylMeta in results", async () => {
        const result = await direct.push(command(["a", "b", "c"]));
        const { versions } = (await stored())._PhenylMeta;
        expect(versions.map((v) => v.opId)).toEqual([undefined, "a", "b", "c"]);
        expect(versions.slice(1).map((v) => JSON.parse(v.op))).toEqual(
          ["a", "b", "c"].map(op)
        );
        expect(result).toEqual({
          n: 1,
          hasEntity: 0,
          operations: [],
          prevVersionId: versions[2].id,
          versionId: versions[3].id,
          appliedOperationIds: ["a", "b", "c"],
          duplicateOperationIds: [],
        });
        const resent = await direct.push(command(["a", "b", "c", "d"]));
        expect(resent).toMatchObject({
          hasEntity: 1,
          entity: { log: ["a", "b", "c", "d"] },
          appliedOperationIds: ["d"],
        });
        expect((resent as any).entity).not.toHaveProperty("_PhenylMeta");
      });

      it("a base before others' versions gets their operations", async () => {
        await other();
        const result = await direct.push(command(["a", "b"]));
        expect(result).toMatchObject({
          hasEntity: 0,
          operations: [{ $set: { other: "acknowledged" } }],
        });
      });

      it("an operation that the database refuses: its error, not applied, nothing changed", async () => {
        const before = await stored();
        for (const operations of [[invalid], [op("a"), op("b"), invalid]]) {
          const { error } = await settle(
            direct.push({ ...doc, versionId: base, operations })
          );
          expect(error).toBeInstanceOf(Error);
          expect(error.message).not.toMatch(
            /may have been applied|acquire lock/
          );
          expect(writeResultOf(error)).toBe("notApplied");
          expect(await stored()).toEqual(before);
        }
      });

      it("a missing entity: NotFound, not applied", async () => {
        const { error } = await settle(
          direct.push({ ...command(["a", "b"]), id: "missing" })
        );
        expect(error).toMatchObject({ type: "NotFound", at: "server" });
        expect(writeResultOf(error)).toBe("notApplied");
      });

      it("around the limit of 100 versions, and with more operations than that", async () => {
        for (let i = 2; i <= 98; i++) await other({ $set: { other: i } });
        const tokens = ["a", "b", "c", "d", "e"];
        let { versionId } = await direct.get(doc);
        for (const token of tokens) {
          const result = await direct.push(command([token], versionId));
          expect(result).toMatchObject({ hasEntity: 0, operations: [] });
          versionId = result.versionId;
        }
        const many = Array.from({ length: 120 }, (_, i) => `m${i}`);
        const result = await direct.push(command(many, versionId));
        expect(result).toMatchObject({ hasEntity: 0, operations: [] });
        const entity = await stored();
        expect(entity.log).toEqual([...tokens, ...many]);
        expect(entity._PhenylMeta.versions).toHaveLength(100);
        expect(entity._PhenylMeta.versions.at(-1)!.id).toBe(result.versionId);
      });

      it("an entity without versions", async () => {
        for (const tokens of [["a"], ["a", "b"]]) {
          await db.dbClient.delete({ entityName: "doc", where: {} });
          await db.dbClient.insertOne({
            entityName: "doc",
            value: { id: ID, n: 0, log: [], text: "t" },
          });
          const before = await stored();
          const failing = await settle(
            direct.push({
              ...doc,
              versionId: null,
              operations: [op("x"), invalid],
            })
          );
          expect(writeResultOf(failing.error)).toBe("notApplied");
          expect(await stored()).toEqual(before);
          const result = await direct.push(command(tokens, null));
          expect(result).toMatchObject({ entity: { log: tokens } });
          expect((await stored())._PhenylMeta.versions).toHaveLength(
            tokens.length
          );
        }
      });
    });

    describe("a server of 4.x on the same database", () => {
      it("a new push waits for the lock of an old one, which is never taken from it", async () => {
        const paused = gate();
        const resumed = gate();
        const old = new LegacyEntityClient<PushMap>(
          withFaults(db.dbClient, async ({ index, call }) => {
            if (index === 3) {
              paused.open();
              await resumed.opened;
            }
            return call();
          }),
          { validatePushCommand: () => {} }
        );
        const oldPush = old.push(command(["a", "b"]));
        await paused.opened;
        await sleep(20);
        const newPush = create(undefined, { lockExpiryMsec: 1 }).push(
          command(["X", "Y"])
        );
        await sleep(100);
        resumed.open();
        await Promise.all([oldPush, newPush]);
        expect((await stored()).log).toEqual(["a", "b", "X", "Y"]);
      });

      it("old and new servers pushing at the same time lose nothing", async () => {
        const clients = [
          direct,
          new LegacyEntityClient<PushMap>(db.dbClient, {
            validatePushCommand: () => {},
          }),
        ];
        const acknowledged: string[] = [];
        await Promise.all(
          clients.map(async (client, c) => {
            for (let i = 0; i < 8; i++) {
              const tokens = Array.from(
                { length: 1 + (i % 3) },
                (_, j) => `${c}.${i}.${j}`
              );
              const { error } = await settle(client.push(command(tokens)));
              if (error === undefined) acknowledged.push(...tokens);
              else expect(error.message).toMatch(/acquire lock/);
            }
          })
        );
        const entity = await stored();
        expect([...entity.log].sort()).toEqual([...acknowledged].sort());
        expect(acknowledged.length).toBeGreaterThan(0);
        expect(entity.n).toBe(entity.log.length);
        expect(entity._PhenylMeta.locked).toBeUndefined();
      });

      it("a lock taken between the read of a push and its write: nothing is written until it is released", async () => {
        for (const tokens of [["a"], ["a", "b"]]) {
          await reset();
          const lockedAt = { timestamp: new Date().toISOString(), ops: [] };
          const client = create(async ({ index, call }) => {
            if (index === 1) {
              await db.dbClient.updateById({
                ...doc,
                operation: { $set: { "_PhenylMeta.locked": lockedAt } },
              });
            }
            return call();
          });
          const pushing = client.push(command(tokens));
          await sleep(100);
          const { log, _PhenylMeta } = await stored();
          expect(log).toEqual([]);
          expect(_PhenylMeta.locked).toEqual(lockedAt);
          await db.dbClient.updateById({
            ...doc,
            operation: { $unset: { "_PhenylMeta.locked": "" } },
          });
          await pushing;
          expect((await stored()).log).toEqual(tokens);
        }
      });

      it("releasePushLocks: old locks, and says which are not old yet; the resend then completes the push", async () => {
        const stopped = gate();
        const old = new LegacyEntityClient<PushMap>(
          withFaults(db.dbClient, ({ index, call }) => {
            if (index < 3) return call();
            stopped.open();
            return never();
          }),
          { validatePushCommand: () => {} }
        );
        void old.push(command(["a", "b"]));
        await stopped.opened;
        expect((await stored())._PhenylMeta.locked).toBeDefined();
        const early = await direct.releasePushLocks({ entityName: "doc" });
        expect(early).toEqual({
          released: [],
          skipped: [{ id: ID, retryAfterMsec: expect.any(Number) }],
        });
        const [{ retryAfterMsec }] = early.skipped;
        expect(retryAfterMsec).toBeGreaterThan(50_000);
        expect(retryAfterMsec).toBeLessThanOrEqual(60_000);
        expect((await stored())._PhenylMeta.locked).toBeDefined();

        await ageLock(db.dbClient, 60_000);
        expect(await direct.releasePushLocks({ entityName: "doc" })).toEqual({
          released: [ID],
          skipped: [],
        });
        const entity = await stored();
        expect(entity._PhenylMeta.locked).toBeUndefined();
        expect(entity.log).toEqual(["a"]);
        await direct.push(command(["b"]));
        expect((await stored()).log).toEqual(["a", "b"]);
      });
    });

    it("random writes with crashes, lost answers and pauses (seeded): nothing acknowledged is lost, no client diverges", async () => {
      const seed = Number(process.env.PHENYL_STRESS_SEED ?? 1);
      const rounds = Number(process.env.PHENYL_STRESS_ROUNDS ?? 6);
      await stress({ create, server, stored, direct, base, db, seed, rounds });
    }, 60_000);

    if (name.includes("without transactions")) {
      describeDegradedMode({
        create,
        stored,
        command,
        reset,
        server,
        direct: () => direct,
        db: () => db,
      });
    }
  });
}

/** mulberry32 */
function randomFrom(seed: number) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Clients that push and update one entity at the same time. The faults are
 * drawn from `seed`; how the writes interleave is up to the database.
 */
async function stress({
  create,
  server,
  stored,
  direct,
  base,
  db,
  seed,
  rounds,
}: {
  create: Create;
  server: () => Promise<Doc>;
  stored: () => Promise<Entity>;
  direct: Client;
  base: string;
  db: PushDb;
  seed: number;
  rounds: number;
}) {
  const acknowledged: string[][] = [];
  const refused: string[][] = [];
  const unknown: string[][] = [];

  const run = async (c: number) => {
    const random = randomFrom(seed * 1000 + c);
    let entity: any = { id: ID, n: 0, log: [], text: "t" };
    let versionId: string = base;
    const options = { lockExpiryMsec: 30 };
    for (let i = 0; i < rounds; i++) {
      const tokens = Array.from(
        { length: 1 + Math.floor(random() * 3) },
        (_, j) => `${c}.${i}.${j}`
      );
      if (random() < 0.2) {
        await direct.updateById({ ...doc, operation: op(tokens[0]) });
        acknowledged.push([tokens[0]]);
        continue;
      }
      // One fault at most, at one of the writes of the push.
      const kind = random();
      const at = 1 + Math.floor(random() * tokens.length);
      const after = random() < 0.5;
      const crashed = gate();
      let isCrashed = false;
      const client = create(async ({ index, call }) => {
        if (isCrashed) return never();
        if (index !== at || kind > 0.5) return call();
        // A crash in a transaction would keep others out for too long here.
        if (kind < 0.1 && !(db.writesWait && tokens.length > 1)) {
          isCrashed = true;
          // Whatever became of the write, the server is no longer there.
          if (after) await call().catch(() => {});
          crashed.open();
          return never();
        }
        if (kind < 0.3) {
          if (after) await call();
          throw new Error("connection lost");
        }
        await sleep(60);
        return call();
      }, options);
      const command = {
        ...doc,
        versionId,
        operations: tokens.map(op),
        operationIds: tokens,
      };
      let outcome = await Promise.race([
        settle(client.push(command)),
        crashed.opened.then(() => undefined),
      ]);
      // As a client does whose server tells that it knows operation ids.
      for (let resend = 0; resend < 5; resend++) {
        if (outcome?.value !== undefined) break;
        outcome = await settle(create(undefined, options).push(command));
      }
      if (outcome?.value !== undefined) {
        acknowledged.push(tokens);
        const result = outcome.value;
        entity = result.hasEntity
          ? result.entity
          : sp2Update(
              entity,
              ...(result.operations as any[]),
              ...tokens.map(op)
            );
        versionId = result.versionId;
      } else if (writeResultOf(outcome?.error) === "notApplied") {
        refused.push(tokens);
      } else unknown.push(tokens);
    }
    return async () => {
      const pulled: any = await direct.pull({ ...doc, versionId });
      return pulled.pulled
        ? sp2Update(entity, ...pulled.operations)
        : pulled.entity;
    };
  };

  const clients = await Promise.all([0, 1, 2, 3, 4].map(run));
  // The writes that were paused have ended.
  await sleep(100);
  // Removes a lock that is left, if any.
  await create(undefined, { lockExpiryMsec: 30 }).push({
    ...doc,
    versionId: null,
    operations: [{ $set: { end: true } }],
  });

  const entity = await stored();
  const times = (token: string) => entity.log.filter((t) => t === token).length;
  expect(acknowledged.flat().filter((t) => times(t) !== 1)).toEqual([]);
  expect(entity.log.filter((t) => times(t) !== 1)).toEqual([]);
  expect(entity.n).toBe(entity.log.length);
  expect(entity._PhenylMeta.locked).toBeUndefined();
  if (db.isAtomic) {
    for (const tokens of [...unknown, ...refused]) {
      expect([0, tokens.length]).toContain(
        tokens.filter((t) => times(t) > 0).length
      );
    }
  }
  const final = await server();
  for (const pull of clients) expect(await pull()).toEqual(final);
  expect(acknowledged.length).toBeGreaterThan(rounds);
}

/** Without transactions: what remains, and what does not. */
function describeDegradedMode({
  create,
  stored,
  command,
  reset,
  server,
  direct,
  db,
}: {
  create: Create;
  stored: () => Promise<Entity>;
  command: (tokens: string[], versionId?: string | null) => any;
  reset: () => Promise<void>;
  server: () => Promise<Doc>;
  direct: () => Client;
  db: () => PushDb;
}) {
  describe("the degraded mode", () => {
    const failing = () => ({
      ...command(["a", "b", "c"]),
      operations: [op("a"), op("b"), invalid],
    });

    it("limit: a failing push whose fields others wrote meanwhile cannot be undone: unknown, and what was applied stays", async () => {
      const client = create(async ({ index, call }) => {
        if (index === 2) {
          await direct().updateById({ ...doc, operation: op("other") });
        }
        return call();
      });
      const { error } = await settle(client.push(failing()));
      expect(writeResultOf(error)).toBe("unknown");
      const entity = await stored();
      expect(entity.log).toEqual(["a", "other", "b"]);
      expect(entity.n).toBe(3);
      expect(entity._PhenylMeta.locked).toBeUndefined();
      // A resend skips them, and its rest fails again.
      const resent = await settle(direct().push(failing()));
      expect(writeResultOf(resent.error)).toBe("notApplied");
      expect((await stored()).log).toEqual(["a", "other", "b"]);
    });

    it("limit: other clients see the operations of a push one by one", async () => {
      const seen: number[] = [];
      const client = create(async ({ call }) => {
        const result = await call();
        seen.push((await server()).n);
        return result;
      });
      await client.push(command(["a", "b", "c"]));
      expect(seen).toEqual([1, 2, 3]);
    });

    it("whoever pulled between the operations of an undone push gets the whole entity again", async () => {
      const pulled: { entity: Doc; versionId: string }[] = [];
      const client = create(async ({ index, call }) => {
        if (index === 2) {
          await direct().updateById({
            ...doc,
            operation: { $set: { other: 1 } },
          });
        }
        const result = await call().finally(async () => {
          const { entity, versionId } = await direct().get(doc);
          pulled.push({ entity, versionId: versionId! });
        });
        return result;
      });
      const { error } = await settle(client.push(failing()));
      expect(writeResultOf(error)).toBe("notApplied");
      const final = await server();
      expect(final).toMatchObject({ n: 0, log: [], other: 1 });
      expect(pulled.length).toBeGreaterThan(2);
      for (const { entity, versionId } of pulled) {
        const result: any = await direct().pull({ ...doc, versionId });
        expect(
          result.pulled
            ? sp2Update(entity, ...result.operations)
            : result.entity
        ).toEqual(final);
      }
    });

    it("writes that bypass versions are not undone either", async () => {
      const writes: [any, string][] = [
        [{ $set: { raw: "kept" } }, "notApplied"],
        [{ $push: { log: "raw" } }, "unknown"],
      ];
      for (const [operation, expected] of writes) {
        // Before each write of the push: the last one is the undoing itself.
        for (let at = 1; at <= 6; at++) {
          await reset();
          let written = false;
          const client = create(async ({ index, call }) => {
            if (index === at) {
              written = true;
              await db().dbClient.updateById({ ...doc, operation });
            }
            return call();
          });
          const { error } = await settle(client.push(failing()));
          const entity = await stored();
          if (written) {
            if (operation.$set) expect(entity.raw).toBe("kept");
            else expect(entity.log).toContain("raw");
          }
          if (writeResultOf(error) === "notApplied") {
            expect(entity.log.filter((t) => t !== "raw")).toEqual([]);
          } else expect(expected).toBe("unknown");
          expect(entity._PhenylMeta.locked).toBeUndefined();
        }
      }
    });

    it.each([
      // The writes: the 2nd and 3rd operation.
      { then: "goes on", fails: false, contended: false, writes: 2 },
      // The 3rd one possibly twice, and the undoing.
      { then: "fails", fails: true, contended: false, writes: 3 },
      // The 2nd one twice, and the release instead of the undoing.
      {
        then: "fails and cannot be undone",
        fails: true,
        contended: true,
        writes: 4,
      },
    ])(
      "paused before any of its writes, its lock taken by a push that is still running, and then $then: it erases nothing, leaves that lock, and is unknown",
      async ({ fails, contended, writes }) => {
        let reached = 0;
        for (let at = 2; at <= 7; at++) {
          await reset();
          const paused = gate();
          const resumed = gate();
          const slow = create(async ({ index, call }) => {
            if (contended && index === 2) {
              await direct().updateById({ ...doc, operation: op("other") });
            }
            if (index === at) {
              paused.open();
              await resumed.opened;
            }
            return call();
          });
          const slowPush = settle(
            slow.push({
              ...command(["a", "b", "c"]),
              operations: [op("a"), op("b"), fails ? invalid : op("c")],
            })
          );
          const ended = await Promise.race([
            paused.opened.then(() => false),
            slowPush.then(() => true),
          ]);
          if (ended) break;
          reached++;
          const own = (await stored()).log;

          const taken = gate();
          const finish = gate();
          await sleep(20);
          const other = create(
            async ({ command: { operation }, call }) => {
              if (JSON.stringify(operation.$push?.log)?.includes("Y")) {
                taken.open();
                await finish.opened;
              }
              return call();
            },
            { lockExpiryMsec: 10 }
          );
          const otherPush = other.push(command(["X", "Y"]));
          await taken.opened;
          const lock = (await stored())._PhenylMeta.locked!;

          resumed.open();
          const { error } = await slowPush;
          expect(writeResultOf(error)).toBe("unknown");
          const between = await stored();
          expect(between.log).toEqual([...own, "X"]);
          expect(between._PhenylMeta.locked).toEqual(lock);

          finish.open();
          await otherPush;
          const after = await stored();
          expect(after.log).toEqual([...own, "X", "Y"]);
          expect(after.n).toBe(after.log.length);
          expect(after._PhenylMeta.locked).toBeUndefined();
        }
        expect(reached).toBeGreaterThanOrEqual(writes);
      }
    );

    it("paused before any of its writes, its lock released and one of a 4.x server taken, which has written nothing yet: it writes nothing and leaves that lock", async () => {
      const legacy = { timestamp: "2026-01-01T00:00:00.000Z", ops: [] };
      let reached = 0;
      for (let at = 2; at <= 7; at++) {
        await reset();
        const client = create(async ({ index, call }) => {
          if (index === at) {
            reached++;
            await db().dbClient.updateById({
              ...doc,
              operation: { $set: { "_PhenylMeta.locked": legacy } },
            });
          }
          return call();
        });
        const { error } = await settle(client.push(failing()));
        if (reached < at - 1) break;
        expect(writeResultOf(error)).toBe("unknown");
        const entity = await stored();
        // The second operation is the write 2.
        expect(entity.log).toEqual(at === 2 ? ["a"] : ["a", "b"]);
        expect(entity._PhenylMeta.locked).toEqual(legacy);
      }
      // The operations and the undoing.
      expect(reached).toBeGreaterThanOrEqual(3);
    });

    it("a push that writes while another one is about to take its lock keeps it", async () => {
      const paused = gate();
      const resumed = gate();
      const renewed = gate();
      const finish = gate();
      const live = create(async ({ index, call }) => {
        if (index === 2) {
          paused.open();
          await resumed.opened;
        }
        if (index === 3) {
          renewed.open();
          await finish.opened;
        }
        return call();
      });
      const livePush = live.push(command(["a", "b", "c"]));
      await paused.opened;
      await sleep(20);
      let releases = 0;
      const other = create(
        async ({ command: { operation }, call }) => {
          const isRelease =
            operation.$push === undefined &&
            operation.$unset?.["_PhenylMeta.locked"] !== undefined;
          if (isRelease && ++releases === 1) {
            // It has found the lock too old. The push writes just now.
            resumed.open();
            await renewed.opened;
            await call().finally(async () => {
              const { _PhenylMeta, log } = await stored();
              expect(log).toEqual(["a", "b"]);
              expect(_PhenylMeta.locked).toBeDefined();
              finish.open();
            });
          }
          return call();
        },
        { lockExpiryMsec: 10 }
      );
      const [result] = await Promise.all([
        settle(livePush),
        other.push(command(["X"])),
      ]);
      expect(releases).toBeGreaterThan(0);
      expect(result.error).toBeUndefined();
      expect((await stored()).log).toEqual(["a", "b", "c", "X"]);
    });

    it("a lock is taken only from a push that has written nothing for the time given", async () => {
      const stop = gate();
      const client = create(({ index, call }) => {
        if (index < 2) return call();
        stop.open();
        return never();
      });
      void client.push(command(["a", "b"]));
      await stop.opened;
      const lock = (await stored())._PhenylMeta.locked!;
      expect(lock).toMatchObject({
        id: expect.any(String),
        timestamp: expect.any(String),
        ops: [JSON.stringify(op("a")), JSON.stringify(op("b"))],
      });
      const { error } = await settle(direct().push(command(["X"])));
      expect(error.message).toMatch(/Cannot acquire lock/);
      expect(writeResultOf(error)).toBe("notApplied");
      expect((await stored())._PhenylMeta.locked!.id).toBe(lock.id);
      // Nor by hand: whatever the clock of its server said, it may go on.
      const lockedLongAgo = { "_PhenylMeta.locked.timestamp": "1999-01-01" };
      await db().dbClient.updateById({
        ...doc,
        operation: { $set: lockedLongAgo },
      });
      const early = await direct().releasePushLocks({ entityName: "doc" });
      expect(early).toEqual({
        released: [],
        skipped: [{ id: ID, retryAfterMsec: expect.any(Number) }],
      });
      expect(early.skipped[0].retryAfterMsec).toBeGreaterThan(40_000);
      await ageLock(db().dbClient, 60_000);
      expect(await direct().releasePushLocks({ entityName: "doc" })).toEqual({
        released: [ID],
        skipped: [],
      });
      await direct().push(command(["X"]));
      expect((await stored()).log).toEqual(["a", "X"]);
    }, 15_000);

    it("the time is the database's: the clocks of the servers do not matter", async () => {
      const stop = gate();
      const client = create(({ index, call }) => {
        if (index < 2) return call();
        stop.open();
        return never();
      });
      void client.push(command(["a", "b"]));
      await stop.opened;
      for (const timestamp of [
        "1999-01-01T00:00:00Z",
        "2999-01-01T00:00:00Z",
      ]) {
        await db().dbClient.updateById({
          ...doc,
          operation: { $set: { "_PhenylMeta.locked.timestamp": timestamp } },
        });
        const early = create(undefined, { lockExpiryMsec: 3_600_000 });
        // It gives up at the first look at the lock.
        await Promise.race([settle(early.push(command(["X"]))), sleep(50)]);
        expect((await stored())._PhenylMeta.locked).toBeDefined();
      }
      await create(undefined, { lockExpiryMsec: 1 }).push(command(["Y"]));
      expect((await stored()).log).toContain("Y");
    }, 15_000);

    it("limit: a resend after more than 100 versions of others is refused, not applied twice", async () => {
      const stop = gate();
      const client = create(({ index, call }) => {
        if (index < 2) return call();
        stop.open();
        return never();
      });
      const interrupted = command(["a", "b"]);
      void client.push(interrupted);
      await stop.opened;
      for (let i = 0; i < 100; i++) {
        await direct().updateById({ ...doc, operation: { $set: { i } } });
      }
      await sleep(20);
      const next = create(undefined, { lockExpiryMsec: 10 });
      const { error } = await settle(next.push(interrupted));
      expect(error).toMatchObject({ type: "BadRequest" });
      expect(writeResultOf(error)).toBe("unknown");
      expect((await stored()).log).toEqual(["a"]);
    });
  });
}
