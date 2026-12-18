/**
 * `updateAndGet` with a filter tells a missing entity (NotFound) from an
 * entity that does not match the filter (the lock of `push`), so that a push
 * to a missing entity rejects at once with NotFound.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MongoDbConnection, connect } from "../src/connection";
import {
  PhenylMongoDbEntityClient,
  createEntityClient,
} from "../src/create-entity-client";

const url = process.env.MONGODB_URL ?? "mongodb://localhost:27017";
const dbName = "phenyl-mongodb-test";
const MISSING = "5f0000000000000000000000";

describe("push lock (mongodb)", () => {
  let conn: MongoDbConnection;
  let entityClient: PhenylMongoDbEntityClient<{
    lockuser: { id: string; name: string };
  }>;

  beforeAll(async () => {
    conn = await connect(url, dbName);
    entityClient = createEntityClient(conn, {
      validatePushCommand: () => true,
    });
  });

  afterAll(async () => {
    await entityClient.delete({ entityName: "lockuser", where: {} });
    conn.close();
  });

  it("updateAndGet: NotFound for a missing entity, BadRequest when the filter does not match", async () => {
    const { entity } = await entityClient.insertAndGet({
      entityName: "lockuser",
      value: { name: "a" },
    });
    const filter = { name: { $eq: "b" } };
    await expect(
      entityClient.dbClient.updateAndGet({
        entityName: "lockuser",
        id: MISSING,
        operation: { $set: { name: "c" } },
        filter,
      })
    ).rejects.toMatchObject({ type: "NotFound", at: "server" });
    await expect(
      entityClient.dbClient.updateAndGet({
        entityName: "lockuser",
        id: entity.id,
        operation: { $set: { name: "c" } },
        filter,
      })
    ).rejects.toMatchObject({ type: "BadRequest", at: "server" });
  });

  it("a push to a nonexistent id rejects promptly with NotFound", async () => {
    const started = Date.now();
    await expect(
      entityClient.push({
        entityName: "lockuser",
        id: MISSING,
        operations: [{ $set: { name: "x" } }],
        versionId: null,
      } as any)
    ).rejects.toMatchObject({ type: "NotFound" });
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
