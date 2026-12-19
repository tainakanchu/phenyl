/**
 * What `PhenylEntityClient#push` stores as the operation of a version
 * (`_PhenylMeta.versions[].op`), and so what a later pull / push returns:
 * the pushed operation only, without the release of the push lock
 * (`$unset: {"_PhenylMeta.locked": ""}`, D36).
 */
import { describe, expect, it } from "vitest";
import {
  createEntityClient,
  PhenylMemoryDbEntityClient,
} from "../src/create-entity-client";

type M = { user: { id: string; name: string } };

async function setup() {
  const client = createEntityClient<M>();
  const { entity, versionId } = await client.insertAndGet({
    entityName: "user",
    value: { id: "u1", name: "a" },
  });
  return { client, entity, versionId };
}

function storedOps(client: PhenylMemoryDbEntityClient<M>) {
  const stored = client.entityState.pool.user.u1 as any;
  return stored._PhenylMeta.versions.map((v: { op: string }) => v.op);
}

describe("the operation stored by a push", () => {
  it("is the pushed operation (one operation)", async () => {
    const { client, versionId } = await setup();
    await client.push({
      entityName: "user",
      id: "u1",
      versionId,
      operations: [{ $set: { name: "b" } }],
    });
    expect(storedOps(client)).toEqual(["", '{"$set":{"name":"b"}}']);
    expect((client.entityState.pool.user.u1 as any)._PhenylMeta.locked).toBe(
      undefined
    );
    const pulled = await client.pull({
      entityName: "user",
      id: "u1",
      versionId,
    });
    expect(pulled).toEqual({
      pulled: 1,
      operations: [{ $set: { name: "b" } }],
      versionId: expect.any(String),
    });
  });

  it("is each pushed operation (two operations)", async () => {
    const { client, versionId } = await setup();
    await client.push({
      entityName: "user",
      id: "u1",
      versionId,
      operations: [{ $set: { name: "b" } }, { $set: { name: "c" } }],
    });
    expect(storedOps(client)).toEqual([
      "",
      '{"$set":{"name":"b"}}',
      '{"$set":{"name":"c"}}',
    ]);
  });

  it("is returned without the lock release to a later push", async () => {
    const { client, versionId } = await setup();
    await client.push({
      entityName: "user",
      id: "u1",
      versionId,
      operations: [{ $set: { name: "b" } }],
    });
    // A push from the version before: the result has the operations since.
    const result = await client.push({
      entityName: "user",
      id: "u1",
      versionId,
      operations: [{ $set: { name: "c" } }],
    });
    expect(result.hasEntity).toBe(0);
    expect((result as { operations: unknown }).operations).toEqual([
      { $set: { name: "b" } },
    ]);
  });
});
