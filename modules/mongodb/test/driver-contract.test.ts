/**
 * Characterization tests of what @phenylene/mongodb relies on from the MongoDB
 * Node.js driver and the server (see docs/adr/0013). They pin the behaviour
 * observed with driver 4.17 (the rejected connection options: driver 7.10)
 * so that a driver or server upgrade that changes it fails here instead of
 * silently changing Phenyl's semantics.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import * as driver from "mongodb";
import { MongoDbConnection, connect } from "../src/connection";
import { PhenylMongoDbClient } from "../src/mongodb-client";
import { createPhenylClients } from "../src/create-phenyl-clients";
import PhenylRestApi from "@phenylene/rest-api";
import type { DeleteCommand } from "@phenylene/interfaces";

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

  it("sort by id sorts mixed ids in MongoDB's type order (strings before ObjectIds)", async () => {
    const sorted = await client.find({
      entityName,
      where: {},
      sort: { id: 1 },
    });
    expect(sorted.map((e) => e.id)).toEqual(["plain", HEX_A, HEX_B]);
  });

  it("$ne, $nin and $not match ObjectId-like ids as their stored ObjectId", async () => {
    const ids = async (where: any) =>
      (await client.find({ entityName, where })).map((e) => e.id).sort();
    expect(await ids({ id: { $ne: HEX_A } })).toEqual([HEX_B, "plain"]);
    expect(await ids({ id: { $nin: [HEX_A, "plain"] } })).toEqual([HEX_B]);
    expect(await ids({ id: { $not: { $eq: HEX_A } } })).toEqual([
      HEX_B,
      "plain",
    ]);
    expect(await ids({ id: { $not: { $in: [HEX_B, "plain"] } } })).toEqual([
      HEX_A,
    ]);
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

  it("insertMulti with a duplicate id rejects after inserting the entities before it (ordered insert)", async () => {
    await expect(
      client.insertMulti({
        entityName,
        values: [
          { id: "m1", name: "multi", n: 0, tags: [] },
          { id: "r1", name: "multi", n: 0, tags: [] },
          { id: "m2", name: "multi", n: 0, tags: [] },
        ],
      })
    ).rejects.toMatchObject({ code: 11000 });
    const inserted = await client.find({
      entityName,
      where: { name: "multi" },
    });
    expect(inserted.map((e) => e.id)).toEqual(["m1"]);
    await client.delete({ entityName, where: { name: "multi" } });
  });

  it("over REST, a duplicate id is an InternalServer error with the E11000 message and writeResult unknown", async () => {
    const api = new PhenylRestApi<any>(
      {
        users: {},
        nonUsers: { [entityName]: {} },
        customQueries: {},
        customCommands: {},
      } as any,
      createPhenylClients<any>(conn)
    );
    const res: any = await api.handleRequestData({
      method: "insertOne",
      payload: { entityName, value: { id: "r1", name: "dup", n: 0, tags: [] } },
    } as any);
    expect(res.type).toBe("error");
    // As PhenylRestApiClient decodes it from the wire.
    const payload = JSON.parse(JSON.stringify(res.payload));
    expect(payload).toMatchObject({
      type: "InternalServer",
      detail: { writeResult: "unknown" },
    });
    expect(payload.message).toMatch(/^E11000 duplicate key error/);
  });

  it("find honours where, sort, skip and limit", async () => {
    // Inserted out of order of n, so that only an applied sort yields it.
    await client.insertMulti({
      entityName,
      values: [
        { id: "s2", name: "sorted", n: 2, tags: [] },
        { id: "s0", name: "sorted", n: 0, tags: [] },
        { id: "s1", name: "sorted", n: 1, tags: [] },
      ],
    });
    const result = await client.find({
      entityName,
      where: { name: "sorted" },
      sort: { n: -1 },
      skip: 1,
      limit: 1,
    });
    expect(result.map((e) => e.id)).toEqual(["s1"]);
    await client.delete({ entityName, where: { name: "sorted" } });
  });

  it("sort by a bracket path sorts by the dot path (items[0].n)", async () => {
    await client.insertMulti({
      entityName,
      values: [
        {
          id: "b2",
          name: "bracket",
          n: 0,
          tags: ["y", "b"],
          items: [{ n: 2 }],
        },
        {
          id: "b0",
          name: "bracket",
          n: 0,
          tags: ["x", "c"],
          items: [{ n: 0 }],
        },
        {
          id: "b1",
          name: "bracket",
          n: 0,
          tags: ["z", "a"],
          items: [{ n: 1 }],
        },
      ] as any,
    });
    const byItem = await client.find({
      entityName,
      where: { name: "bracket" },
      sort: { "items[0].n": 1 } as any,
    });
    expect(byItem.map((e) => e.id)).toEqual(["b0", "b1", "b2"]);
    const byTag = await client.find({
      entityName,
      where: { name: "bracket" },
      sort: { "tags[1]": -1 } as any,
    });
    expect(byTag.map((e) => e.id)).toEqual(["b0", "b2", "b1"]);
    await client.delete({ entityName, where: { name: "bracket" } });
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

  it("delete by an empty id is a delete by id, not a TypeError (D41)", async () => {
    expect(await client.delete({ entityName, id: "" })).toBe(0);
    await raw().insertOne({ _id: "" as any, name: "empty", n: 0, tags: [] });
    await raw().insertOne({
      _id: "other" as any,
      name: "empty",
      n: 0,
      tags: [],
    });
    expect(await client.delete({ entityName, id: "" })).toBe(1);
    expect(await raw().countDocuments({ name: "empty" })).toBe(1);
    await client.delete({ entityName, where: { name: "empty" } });
  });

  it("a delete command with neither id nor where deletes nothing (as memory-db, D42)", async () => {
    await raw().insertOne({ _id: "x" as any, name: "neither", n: 0, tags: [] });
    const command = { entityName } as unknown as DeleteCommand<"contract">;
    expect(await client.delete(command)).toBe(0);
    expect(await raw().countDocuments({ name: "neither" })).toBe(1);
    await client.delete({ entityName, where: { name: "neither" } });
  });

  it("a delete command without an id deletes nothing, also with ignoreUndefined", async () => {
    // With ignoreUndefined, { _id: undefined } would be the empty filter
    // and deleteOne would delete an arbitrary document.
    const ignoring = await connect(url, dbName, { ignoreUndefined: true });
    try {
      const ignoringClient = new PhenylMongoDbClient<M>(ignoring);
      await raw().insertOne({ _id: "y" as any, name: "noid", n: 0, tags: [] });
      for (const command of [{ entityName }, { entityName, id: undefined }]) {
        expect(
          await ignoringClient.delete(
            command as unknown as DeleteCommand<"contract">
          )
        ).toBe(0);
      }
      expect(await raw().countDocuments({ name: "noid" })).toBe(1);
      await client.delete({ entityName, where: { name: "noid" } });
    } finally {
      ignoring.close();
    }
  });
});

describe("delete: an id key makes a delete by id (D44)", () => {
  // A delete that names an id never becomes a delete of many, whatever its
  // `where` (a DELETE query string payload is not validated), with or
  // without ignoreUndefined. Same results as memory-db.
  let ignoring: MongoDbConnection;
  beforeAll(async () => {
    ignoring = await connect(url, dbName, { ignoreUndefined: true });
  });
  afterAll(() => ignoring.close());
  const seed = async () => {
    await client.delete({ entityName, where: {} });
    await raw().insertMany([
      { _id: "a", name: "p", n: 0, tags: [] },
      { _id: "b", name: "p", n: 0, tags: [] },
      { _id: "c", name: "p", n: 0, tags: [] },
    ] as any[]);
  };
  const ids = async () =>
    (await raw().find({}).toArray()).map((d) => String(d._id)).sort();

  it("deletes only the entity of the id when where is also given", async () => {
    for (const c of [client, new PhenylMongoDbClient<M>(ignoring)]) {
      for (const where of [{ name: "p" }, null, undefined]) {
        await seed();
        const command = { entityName, id: "a", where };
        expect(
          await c.delete(command as unknown as DeleteCommand<"contract">)
        ).toBe(1);
        expect(await ids()).toEqual(["b", "c"]);
      }
    }
  });

  it("deletes nothing when the id key is null or undefined, even with where", async () => {
    for (const c of [client, new PhenylMongoDbClient<M>(ignoring)]) {
      for (const id of [null, undefined]) {
        await seed();
        const command = { entityName, id, where: { name: "p" } };
        expect(
          await c.delete(command as unknown as DeleteCommand<"contract">)
        ).toBe(0);
        expect(await ids()).toEqual(["a", "b", "c"]);
      }
    }
    await client.delete({ entityName, where: {} });
  });
});

describe("connection options removed from the driver (docs/adr/0013)", () => {
  // connect() rejects (the app fails at startup) instead of ignoring them;
  // JS and `as any` callers get no type error. Pinned for driver 7.10.
  const withQuery = (query: string) =>
    url.includes("?")
      ? `${url}&${query}`
      : /^mongodb(\+srv)?:\/\/[^/]+$/.test(url)
        ? `${url}/?${query}`
        : `${url}?${query}`;

  it.each([
    [{ keepAlive: true }],
    [{ sslValidate: false }],
    [{ sslCA: "/ca.pem" }],
    [{ useNewUrlParser: true }],
    [{ useUnifiedTopology: true }],
  ])(
    "connect() rejects the option %j with MongoParseError",
    async (options) => {
      await expect(connect(url, dbName, options as any)).rejects.toMatchObject({
        name: "MongoParseError",
      });
    }
  );

  it.each([
    ["keepAlive=true", "MongoParseError"],
    ["useUnifiedTopology=true", "MongoParseError"],
    ["retryWrites=1", "MongoParseError"],
    ["w=majority&w=1", "MongoInvalidArgumentError"],
  ])("connect() rejects the URL option %s with %s", async (query, name) => {
    await expect(connect(withQuery(query), dbName)).rejects.toMatchObject({
      name,
    });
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
