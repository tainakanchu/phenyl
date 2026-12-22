/**
 * What a push promises (ADR-0022), on a replica set, without transactions, and
 * on a standalone server: the scenarios shared with @phenylene/memory-db
 * (`modules/memory-db/test/push-scenarios.ts`, imported by path; turbo.json
 * lists it in the inputs of this test), and what is particular to MongoDB.
 */
import path from "path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  Collection,
  Decimal128,
  Long,
  MongoClient,
  MongoNetworkError,
  MongoServerError,
} from "mongodb";
import { writeResultOf } from "@phenylene/utils";
import { MongoDbConnection, connect } from "../src/connection";
import {
  PhenylMongoDbEntityClient,
  createEntityClient,
} from "../src/create-entity-client";
import { PhenylMongoDbClient } from "../src/mongodb-client";
import { Standalone, hasMongod, startStandalone } from "./standalone";

const url = process.env.MONGODB_URL ?? "mongodb://localhost:27017";
const scenarios = path.resolve(
  __dirname,
  "../../memory-db/test/push-scenarios.ts"
);

const open = async (to: string, dbName: string) =>
  (await connect(to, dbName)) as MongoDbConnection & { dbClient: MongoClient };

describe("push", async () => {
  const { describePushScenarios, withoutTransactions } = await import(
    /* @vite-ignore */ scenarios
  );

  describePushScenarios("mongodb", async () => {
    const conn = await open(url, "phenyl-push-test");
    return {
      dbClient: new PhenylMongoDbClient(conn),
      isAtomic: true,
      writesWait: true,
      // What the server does by itself, but only after
      // transactionLifetimeLimitSeconds.
      afterCrash: async () => {
        await conn.dbClient.db("admin").command({ killAllSessions: [] });
      },
      close: () => conn.close(),
    };
  });

  describePushScenarios("mongodb without transactions", async () => {
    const conn = await open(url, "phenyl-push-lock-test");
    return {
      dbClient: withoutTransactions(new PhenylMongoDbClient(conn)),
      isAtomic: false,
      close: () => conn.close(),
    };
  });

  describe.skipIf(!hasMongod)("a standalone server", () => {
    let standalone: Standalone;
    beforeAll(async () => {
      standalone = startStandalone(27519);
    });
    afterAll(() => standalone?.stop());

    describePushScenarios(
      "a standalone mongodb, without transactions",
      async () => {
        const conn = await open(standalone.url, "test");
        return {
          dbClient: new PhenylMongoDbClient(conn),
          isAtomic: false,
          close: () => conn.close(),
        };
      }
    );
  });
});

describe("push (mongodb only)", () => {
  type M = { item: { id: string; [field: string]: any } };
  let conn: MongoDbConnection & { dbClient: MongoClient };
  let client: PhenylMongoDbEntityClient<M>;
  const target = { entityName: "item" as const, id: "i1" };

  beforeAll(async () => {
    conn = await open(url, "phenyl-push-mongodb-test");
    client = createEntityClient<M>(conn, { validatePushCommand: () => {} });
  });
  afterAll(async () => {
    await client.delete({ entityName: "item", where: {} });
    conn.close();
  });

  const insert = async (value: object) => {
    await client.delete({ entityName: "item", where: {} });
    await client.insertOne({
      entityName: "item",
      value: { id: "i1", ...value },
    });
  };

  it("the operations are MongoDB's own: numbers that JavaScript does not have stay exact", async () => {
    await insert({
      long: Long.fromString("9007199254740993"),
      decimal: Decimal128.fromString("0.1"),
    });
    await client.push({
      ...target,
      versionId: null,
      operations: [
        { $inc: { long: 2 } },
        { $inc: { decimal: Decimal128.fromString("0.2") as any } },
      ],
    });
    const { entity } = await client.get(target);
    expect(String(entity.long)).toBe("9007199254740995");
    expect(String(entity.decimal)).toBe("0.3");
  });

  it("updateAndGet returns the entity as its own update left it", async () => {
    await insert({ n: 0 });
    const updates = Array.from({ length: 20 }, () =>
      client.updateAndGet({ ...target, operation: { $inc: { n: 1 } } })
    );
    const results = await Promise.all(updates);
    const values = results.map(({ entity }) => entity.n);
    expect(values.sort((a, b) => a - b)).toEqual(
      Array.from({ length: 20 }, (_, i) => i + 1)
    );
    expect(new Set(results.map((r) => r.versionId)).size).toBe(20);
  });

  it("an error that proves that the update was refused is not applied; any other is unknown", async () => {
    await insert({ n: 0, text: "t" });
    const refused = await client
      .push({
        ...target,
        versionId: null,
        operations: [{ $inc: { text: 1 } }],
      })
      .catch((e) => e);
    expect(refused).toBeInstanceOf(MongoServerError);
    expect(writeResultOf(refused)).toBe("notApplied");

    // Without a label: the driver labels them only with retryable writes.
    const codes = [
      // A mongos that lost the answer of the shard, or a time limit.
      6,
      7,
      50,
      89,
      202,
      262,
      9001,
      // A server that shuts down or is no longer the primary.
      91,
      189,
      10107,
      11600,
      11602,
      13435,
      13436,
      // What the driver does not know either.
      99999,
      undefined,
    ];
    for (const error of [
      new MongoNetworkError("connection closed"),
      ...codes.map((code) => new MongoServerError({ message: "lost", code })),
    ]) {
      const spy = vi
        .spyOn(conn.collection("item") as Collection<any>, "findOneAndUpdate")
        .mockRejectedValueOnce(error);
      const e = await client
        .push({
          ...target,
          versionId: null,
          operations: [{ $inc: { n: 1 } }],
        })
        .catch((err) => err);
      spy.mockRestore();
      expect(writeResultOf(e)).toBe("unknown");
      expect(e.cause).toBe(error);
    }
    expect((await client.get(target)).entity.n).toBe(0);
  });
});
