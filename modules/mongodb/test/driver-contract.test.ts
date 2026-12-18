/**
 * Characterization tests of what @phenyl/mongodb relies on from the MongoDB
 * Node.js driver and the server (see docs/adr/0013). They pin the behaviour
 * observed with driver 4.17 so that a driver or server upgrade that changes
 * it fails here instead of silently changing Phenyl's semantics.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import * as driver from "mongodb";
import { MongoDbConnection, connect } from "../src/connection";
import { PhenylMongoDbClient } from "../src/mongodb-client";

type M = { contract: { id: string; name: string; n: number; tags: string[] } };

const url = process.env.MONGODB_URL ?? "mongodb://localhost:27017";
const dbName = "phenyl-mongodb-test";
const entityName = "contract";
const HEX_A = "0000000000000000000000aa";
const HEX_B = "0000000000000000000000bb";
const MISSING = "5f00000000000000000000ff";

let conn: MongoDbConnection;
let client: PhenylMongoDbClient<M>;

beforeAll(async () => {
  conn = await connect(url, dbName);
  client = new PhenylMongoDbClient<M>(conn);
  await client.delete({ entityName, where: {} });
});

afterAll(async () => {
  await client.delete({ entityName, where: {} });
  conn.close();
});

const raw = () => conn.collection(entityName);

describe("test environment", () => {
  it("runs against the MongoDB server version of the dev shell", async () => {
    // Set by the flake's dev shells (flake.nix), so that a CI matrix entry
    // cannot silently test a different mongod than it is named after.
    const expected = process.env.PHENYL_EXPECTED_MONGODB_VERSION;
    if (!expected || process.env.MONGODB_URL) return;
    const mongoClient = new driver.MongoClient(url);
    try {
      const info = await mongoClient.db(dbName).admin().buildInfo();
      expect(info.version).toBe(expected);
    } finally {
      await mongoClient.close();
    }
  });

  it("ObjectId values read back are instances of the driver's exported ObjectId", async () => {
    // `instanceof ObjectId` in src/mongodb-client.ts converts _id back to a
    // string only if the deserialized value is of this very class (a second
    // copy of bson would break it).
    const { insertedId } = await raw().insertOne({ name: "oid" });
    const doc = await raw().findOne({ _id: insertedId });
    expect(doc?._id).toBeInstanceOf(ObjectId);
    await raw().deleteOne({ _id: insertedId });
  });
});

describe("ids", () => {
  it("stores a 24-hex lower id as ObjectId and returns it as a string from every read", async () => {
    await client.insertOne({
      entityName,
      value: { id: HEX_A, name: "a", n: 0, tags: [] },
    });
    const many = await client.insertAndGetMulti({
      entityName,
      values: [
        { id: HEX_B, name: "b", n: 0, tags: [] },
        { id: "plain", name: "p", n: 0, tags: [] },
      ],
    });
    expect(many.map((e) => e.id).sort()).toEqual([HEX_B, "plain"]);

    const stored = await raw().findOne({ name: "a" });
    expect(stored?._id).toBeInstanceOf(ObjectId);
    expect((stored?._id as ObjectId).toHexString()).toBe(HEX_A);
    expect((await raw().findOne({ name: "p" }))?._id).toBe("plain");

    expect(await client.get({ entityName, id: HEX_A })).toEqual({
      id: HEX_A,
      name: "a",
      n: 0,
      tags: [],
    });
    const byIds = await client.getByIds({
      entityName,
      ids: [HEX_A, HEX_B, "plain"],
    });
    expect(byIds.map((e) => e.id).sort()).toEqual([HEX_A, HEX_B, "plain"]);
    const found = await client.find({ entityName, where: { id: HEX_B } });
    expect(found).toEqual([{ id: HEX_B, name: "b", n: 0, tags: [] }]);
    const inIds = await client.find({
      entityName,
      where: { id: { $in: [HEX_A, "plain"] } },
    });
    expect(inIds.map((e) => e.id).sort()).toEqual([HEX_A, "plain"]);
    const one = await client.findOne({ entityName, where: { name: "p" } });
    expect(one.id).toBe("plain");
  });

  it("generates an ObjectId when no id is given and returns its hex string", async () => {
    const entity = await client.insertAndGet({
      entityName,
      value: { name: "gen", n: 0, tags: [] },
    });
    expect(entity.id).toMatch(/^[0-9a-f]{24}$/);
    expect((await raw().findOne({ name: "gen" }))?._id).toBeInstanceOf(
      ObjectId
    );
    await client.delete({ entityName, id: entity.id });
  });
});

describe("results and errors", () => {
  it("insertOne returns 1 and insertMulti the number of inserted entities", async () => {
    expect(
      await client.insertOne({
        entityName,
        value: { id: "r1", name: "r", n: 0, tags: [] },
      })
    ).toBe(1);
    expect(
      await client.insertMulti({
        entityName,
        values: [
          { id: "r2", name: "r", n: 0, tags: [] },
          { id: "r3", name: "r", n: 0, tags: [] },
        ],
      })
    ).toBe(2);
  });

  it("a duplicate id rejects with the server's duplicate key error (code 11000)", async () => {
    await expect(
      client.insertOne({
        entityName,
        value: { id: "r1", name: "dup", n: 0, tags: [] },
      })
    ).rejects.toMatchObject({ code: 11000 });
  });

  it("find honours where, sort, skip and limit", async () => {
    // r1..r3 were inserted in ascending order, so only a descending sort
    // that is actually applied yields this order (not the insertion order).
    const result = await client.find({
      entityName,
      where: { name: "r" },
      sort: { name: 1, n: 1, id: -1 },
      skip: 1,
      limit: 2,
    });
    expect(result.map((e) => e.id)).toEqual(["r2", "r1"]);
  });

  it("sort by id sorts by the stored _id (find and findOne)", async () => {
    const found = await client.find({
      entityName,
      where: { name: "r" },
      sort: { id: -1 },
    });
    expect(found.map((e) => e.id)).toEqual(["r3", "r2", "r1"]);
    const one = await client.findOne({
      entityName,
      where: { name: "r" },
      sort: { id: -1 },
    });
    expect(one.id).toBe("r3");
  });

  it("get, getByIds and findOne reject with NotFound when nothing matches", async () => {
    await expect(client.get({ entityName, id: MISSING })).rejects.toMatchObject(
      { type: "NotFound" }
    );
    await expect(
      client.getByIds({ entityName, ids: [MISSING] })
    ).rejects.toMatchObject({ type: "NotFound" });
    await expect(
      client.findOne({ entityName, where: { name: "nobody" } })
    ).rejects.toMatchObject({ type: "NotFound" });
  });

  it("updateById: NotFound for a missing entity, BadRequest when the filter does not match", async () => {
    const operation = { $set: { name: "x" } };
    await expect(
      client.updateById({ entityName, id: MISSING, operation })
    ).rejects.toMatchObject({ type: "NotFound" });
    await expect(
      client.updateById({
        entityName,
        id: MISSING,
        operation,
        filter: { n: { $eq: 1 } },
      })
    ).rejects.toMatchObject({ type: "NotFound" });
    await expect(
      client.updateById({
        entityName,
        id: "r1",
        operation,
        filter: { n: { $eq: 1 } },
      })
    ).rejects.toMatchObject({ type: "BadRequest" });
    // A matching filter updates.
    await client.updateById({
      entityName,
      id: "r1",
      operation: { $inc: { n: 1 } },
      filter: { n: { $eq: 0 } },
    });
    expect((await client.get({ entityName, id: "r1" })).n).toBe(1);
  });

  it("updateAndGet returns the updated entity; a no-op update still counts as matched", async () => {
    const updated = await client.updateAndGet({
      entityName,
      id: "r1",
      operation: { $set: { n: 1 } },
      filter: { n: { $eq: 1 } },
    });
    expect(updated).toMatchObject({ id: "r1", n: 1 });
  });

  it("$push with $each and $slice keeps the newest entries (as the version history does)", async () => {
    for (const tag of ["a", "b", "c"]) {
      await client.updateById({
        entityName,
        id: "r2",
        operation: { $push: { tags: { $each: [tag], $slice: -2 } } } as any,
      });
    }
    expect((await client.get({ entityName, id: "r2" })).tags).toEqual([
      "b",
      "c",
    ]);
  });

  it("updateAndFetch returns the entities matched before the update", async () => {
    const result = await client.updateAndFetch({
      entityName,
      where: { name: "r" },
      operation: { $inc: { n: 10 } },
    });
    expect(result.map((e) => [e.id, e.n]).sort()).toEqual([
      ["r1", 11],
      ["r2", 10],
      ["r3", 10],
    ]);
  });

  it("delete returns the number of deleted entities", async () => {
    expect(await client.delete({ entityName, id: "r3" })).toBe(1);
    expect(await client.delete({ entityName, id: "r3" })).toBe(0);
    expect(await client.delete({ entityName, where: { name: "r" } })).toBe(2);
  });
});

describe("watch", () => {
  it("delivers update events of the collection (change streams need the replica set)", async () => {
    await client.insertOne({
      entityName,
      value: { id: "w", name: "w", n: 0, tags: [] },
    });
    const stream = client.watch(entityName, [
      { $match: { "documentKey._id": "w" } },
    ]);
    try {
      const next = stream.next();
      // The stream starts asynchronously: write until it sees an update.
      let event: any;
      for (let i = 0; i < 50 && !event; i++) {
        await client.updateById({
          entityName,
          id: "w",
          operation: { $inc: { n: 1 } },
        });
        event = await Promise.race([
          next,
          new Promise((resolve) => setTimeout(resolve, 100)),
        ]);
      }
      expect(event).toMatchObject({
        operationType: "update",
        documentKey: { _id: "w" },
      });
      expect(Object.keys(event.updateDescription.updatedFields)).toEqual(["n"]);
    } finally {
      await stream.close();
    }
  });
});
