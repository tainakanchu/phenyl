/**
 * Transactions (ADR-0021) on MongoDB: the scenarios shared with
 * @phenylene/memory-db (`modules/memory-db/test/transaction-scenarios.ts`,
 * imported by path; turbo.json lists it in the inputs of this test), and what
 * is particular to MongoDB. The server must be a replica set
 * (`scripts/init-mongodb.sh` starts one).
 */
import { ChildProcess, spawn, spawnSync } from "child_process";
import { once } from "events";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  ClientSession,
  Collection,
  MongoClient,
  MongoError,
  MongoServerError,
} from "mongodb";
import { EntityClient } from "@phenylene/interfaces";
import { writeResultOf } from "@phenylene/utils";
import { MongoDbConnection, connect } from "../src/connection";
import {
  PhenylMongoDbEntityClient,
  createEntityClient,
} from "../src/create-entity-client";
import { PhenylMongoDbClient } from "../src/mongodb-client";

const url = process.env.MONGODB_URL ?? "mongodb://localhost:27017";
const scenarios = path.resolve(
  __dirname,
  "../../memory-db/test/transaction-scenarios.ts"
);

type Item = { id: string; n: number };
type ItemMap = { item: Item };
const item = (id: string, n = 0) => ({
  entityName: "item" as const,
  value: { id, n },
});

describe("transactions", async () => {
  const { describeTransactionScenarios } = await import(
    /* @vite-ignore */ scenarios
  );
  describeTransactionScenarios("mongodb", async () => {
    const conn = await connect(url, "phenyl-transaction-test");
    return {
      entityClient: createEntityClient(conn, {
        validatePushCommand: () => true,
      }),
      close: () => conn.close(),
    };
  });
});

describe("transaction (mongodb only)", () => {
  let conn: MongoDbConnection & { dbClient: MongoClient };
  let client: PhenylMongoDbEntityClient<ItemMap>;

  beforeAll(async () => {
    conn = (await connect(url, "phenyl-transaction-mongodb-test")) as any;
    client = createEntityClient(conn, { validatePushCommand: () => true });
  });
  afterAll(async () => {
    await client.delete({ entityName: "item", where: {} });
    conn.close();
  });
  beforeEach(async () => {
    await client.delete({ entityName: "item", where: {} });
    await client.insertOne(item("i1"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const ids = async () =>
    (await client.find({ entityName: "item", where: {} })).entities
      .map((e) => e.id)
      .sort();

  it("every call to the driver carries the session, whichever path is taken", async () => {
    const calls: { method: string; session: unknown }[] = [];
    // `connect` caches the collection, so these are the calls of the client.
    const coll = conn.collection("item") as Collection<any>;
    const methods = [
      ["find", 1],
      ["countDocuments", 1],
      ["insertOne", 1],
      ["insertMany", 1],
      ["replaceOne", 2],
      ["updateOne", 2],
      ["updateMany", 2],
      ["deleteOne", 1],
      ["deleteMany", 1],
    ] as const;
    for (const [method, optionsIndex] of methods) {
      const original = (coll as any)[method];
      vi.spyOn(coll as any, method).mockImplementation((...args: any[]) => {
        calls.push({ method, session: args[optionsIndex]?.session });
        return original.apply(coll, args);
      });
    }
    let session: ClientSession | undefined;
    const startSession = conn.dbClient.startSession.bind(conn.dbClient);
    vi.spyOn(conn.dbClient, "startSession").mockImplementation((options) => {
      session = startSession(options);
      return session;
    });

    await client.transaction(async (tx) => {
      const db = tx.getDbClient();
      const byId = { entityName: "item" as const, id: "i1" };
      const all = { entityName: "item" as const, where: {} };
      const operation = { $inc: { n: 1 } };
      await tx.find({ ...all, skip: 0, limit: 5, sort: { id: 1 } });
      await tx.findOne(all);
      await tx.get(byId);
      await tx.getByIds({ entityName: "item", ids: ["i1"] });
      await tx.pull({ ...byId, versionId: null });
      await tx.insertOne(item("i2"));
      await tx.insertMulti({ entityName: "item", values: [{ n: 1 }] });
      await tx.updateById({ ...byId, operation });
      await tx.updateMulti({ ...all, operation });
      await tx.push({
        ...byId,
        versionId: null,
        operations: [operation, operation],
      });
      await db.insertOne(item("i3"));
      await db.insertMulti({ entityName: "item", values: [{ n: 1 }] });
      await db.replaceOne({ ...byId, entity: { id: "i1", n: 5 } });
      await db.updateById({ ...byId, operation });
      const filter = { n: -1 };
      for (const id of ["i1", "none"]) {
        for (const update of [db.updateById, db.updateAndGet]) {
          await expect(
            update({ entityName: "item", id, operation, filter })
          ).rejects.toHaveProperty("at", "server");
        }
      }
      await tx.delete(byId);
      await tx.delete({ entityName: "item", where: { n: 1 } });
    });

    expect(session).toBeDefined();
    expect(new Set(calls.map((c) => c.method))).toEqual(
      new Set(methods.map(([method]) => method))
    );
    expect(calls.filter((c) => c.session !== session)).toEqual([]);

    // Without a transaction, no session is passed.
    calls.length = 0;
    await client.insertOne(item("i9"));
    expect(calls.map((c) => c.session)).toEqual([undefined, undefined]);
  });

  it("starts it with snapshot, majority and primary, whatever the connection says", async () => {
    const other = await connect(url, "phenyl-transaction-mongodb-test", {
      readPreference: "secondaryPreferred",
      writeConcern: { w: 1 },
    });
    try {
      const startTransaction = vi.spyOn(
        ClientSession.prototype,
        "startTransaction"
      );
      await createEntityClient<ItemMap>(other).transaction((tx) =>
        tx.insertOne(item("i2"))
      );
      expect(startTransaction).toHaveBeenCalledWith(
        expect.objectContaining({
          readConcern: { level: "snapshot" },
          writeConcern: { w: "majority" },
          readPreference: "primary",
        })
      );
    } finally {
      other.close();
    }
    expect(await ids()).toEqual(["i1", "i2"]);
  });

  it("a duplicate key the callback swallowed: rejects with it, without retrying nor committing", async () => {
    let runs = 0;
    const e = await client
      .transaction(async (tx) => {
        runs++;
        await tx.insertOne(item("i2"));
        await tx.insertOne(item("i1")).catch(() => {});
        // MongoDB would answer this with a *transient* NoSuchTransaction.
        await tx.get({ entityName: "item", id: "i1" }).catch(() => {});
      })
      .catch((error) => error);
    expect(e).toBeInstanceOf(MongoServerError);
    expect(e.code).toBe(11000);
    expect(writeResultOf(e)).toBe("notApplied");
    expect(runs).toBe(1);
    expect(await ids()).toEqual(["i1"]);
  });

  it("aborts a failed attempt, and ends every session", async () => {
    const abort = vi.spyOn(ClientSession.prototype, "abortTransaction");
    const end = vi.spyOn(ClientSession.prototype, "endSession");
    await client.transaction((tx) => tx.insertOne(item("i2")));
    expect(abort).not.toHaveBeenCalled();
    expect(end).toHaveBeenCalledTimes(1);

    let session: ClientSession | undefined;
    let endsBeforeAbort: number | undefined;
    abort.mockImplementationOnce(function (this: ClientSession, options) {
      session = this;
      endsBeforeAbort = end.mock.calls.length;
      return this.abortTransaction(options);
    });
    await expect(
      client.transaction(async (tx) => {
        await tx.insertOne(item("i3"));
        throw new Error("boom");
      })
    ).rejects.toThrow("boom");
    expect(session).toBeDefined();
    // Aborted before the session ends, not only as a side effect of it.
    expect(endsBeforeAbort).toBe(1);
    expect(end).toHaveBeenCalledTimes(2);
    expect(session!.hasEnded).toBe(true);
    // The id is free at once: no open transaction holds it.
    await client.insertOne(item("i3"));
  });

  describe("a commit of unknown result", () => {
    /** Replaces the results of the next commits (undefined: the real one). */
    const failCommits = (...errors: (Error | undefined)[]) => {
      const original = ClientSession.prototype.commitTransaction;
      return vi
        .spyOn(ClientSession.prototype, "commitTransaction")
        .mockImplementation(async function (this: ClientSession) {
          const error = errors.shift();
          await original.call(this);
          if (error !== undefined) throw error;
        });
    };
    const unknownResult = (code?: number) => {
      const e = new MongoServerError({ message: "no answer", code });
      e.addErrorLabel("UnknownTransactionCommitResult");
      return e;
    };

    it("is sent again, without running the callback again", async () => {
      const commit = failCommits(unknownResult(), unknownResult());
      const fn = vi.fn((tx: EntityClient<ItemMap>) => tx.insertOne(item("i2")));
      await client.transaction(fn);
      expect(fn).toHaveBeenCalledTimes(1);
      expect(commit).toHaveBeenCalledTimes(3);
      expect(await ids()).toEqual(["i1", "i2"]);
    });

    it("is marked unknown when it stays so, and the callback is not run again", async () => {
      const error = unknownResult(50); // MaxTimeMSExpired: not sent again
      failCommits(error);
      const fn = vi.fn((tx: EntityClient<ItemMap>) => tx.insertOne(item("i2")));
      const e = await client.transaction(fn).catch((err) => err);
      expect(e).toBe(error);
      expect(writeResultOf(e)).toBe("unknown");
      expect(fn).toHaveBeenCalledTimes(1);
      expect(await ids()).toEqual(["i1", "i2"]);
    });

    it("is sent again for 30 s, not longer", async () => {
      const now = Date.now.bind(Date);
      let offset = 0;
      vi.spyOn(Date, "now").mockImplementation(() => now() + offset);
      const original = ClientSession.prototype.commitTransaction;
      const offsets = [0, 29_000, 31_000, 60_000];
      const commit = vi
        .spyOn(ClientSession.prototype, "commitTransaction")
        .mockImplementation(async function (this: ClientSession) {
          await original.call(this);
          offset = offsets[commit.mock.calls.length - 1];
          throw unknownResult();
        });
      const e = await client
        .transaction((tx) => tx.insertOne(item("i2")))
        .catch((error) => error);
      expect(commit).toHaveBeenCalledTimes(3);
      expect(writeResultOf(e)).toBe("unknown");
    });

    it("an aborted commit runs the callback again", async () => {
      const aborted = new MongoError("aborted");
      aborted.addErrorLabel("TransientTransactionError");
      vi.spyOn(
        ClientSession.prototype,
        "commitTransaction"
      ).mockImplementationOnce(async function (this: ClientSession) {
        await this.abortTransaction();
        throw aborted;
      });
      const fn = vi.fn((tx: EntityClient<ItemMap>) => tx.insertOne(item("i2")));
      await client.transaction(fn);
      expect(fn).toHaveBeenCalledTimes(2);
      expect(await ids()).toEqual(["i1", "i2"]);
    });
  });

  it("a connection without a MongoClient is refused before the callback", async () => {
    const custom: MongoDbConnection = {
      collection: (name) => conn.collection(name),
      close: () => {},
    };
    const fn = vi.fn(async () => {});
    const e = await createEntityClient(custom)
      .transaction(fn)
      .catch((error) => error);
    expect(e.message).toMatch(/does not support transactions/);
    expect(writeResultOf(e)).toBe("notApplied");
    expect(fn).not.toHaveBeenCalled();
  });

  it("watch() of a DbClient bound to a transaction is refused", async () => {
    const dbClient = new PhenylMongoDbClient<ItemMap>(conn);
    const outcome = await dbClient.attemptTransaction(async (tx) => {
      (tx as typeof dbClient).watch("item");
    });
    expect(outcome).toMatchObject({
      status: "aborted",
      retryable: false,
      error: { message: expect.stringMatching(/watch/) },
    });
  });
});

// Needs mongod itself, which an external MongoDB (MONGODB_URL) may not come
// with.
const hasMongod = spawnSync("mongod", ["--version"]).status === 0;

describe.skipIf(!hasMongod)("a standalone MongoDB", () => {
  const port = 27518;
  let dir: string | undefined;
  let mongod: ChildProcess | undefined;
  let conn: MongoDbConnection | undefined;

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "phenyl-standalone-"));
    mongod = spawn(
      "mongod",
      ["--dbpath", dir, "--port", String(port), "--bind_ip", "127.0.0.1"],
      { stdio: "ignore" }
    );
    // Waits for the server (serverSelectionTimeoutMS: 30 s by default).
    conn = await connect(`mongodb://127.0.0.1:${port}`, "test");
  }, 40_000);
  afterAll(async () => {
    conn?.close();
    if (mongod !== undefined && mongod.exitCode === null) {
      const exited = once(mongod, "exit");
      mongod.kill();
      await exited;
    }
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }, 40_000);

  it("refuses a transaction before the callback, and says why; the rest works as before", async () => {
    const client = createEntityClient<ItemMap>(conn!, {
      validatePushCommand: () => true,
    });
    const fn = vi.fn(async () => {});
    const e = await client.transaction(fn).catch((error) => error);
    expect(e).toMatchObject({ type: "InternalServer", at: "server" });
    expect(e.message).toMatch(/need a replica set/);
    expect(writeResultOf(e)).toBe("notApplied");
    expect(fn).not.toHaveBeenCalled();

    const { entity } = await client.insertAndGet(item("i1"));
    const pushed = await client.push({
      entityName: "item",
      id: entity.id,
      versionId: null,
      operations: [{ $inc: { n: 1 } }, { $inc: { n: 1 } }],
    });
    expect(pushed).toMatchObject({ entity: { n: 2 } });
  });
});
