/**
 * Server-side deduplication of pushes by operation id (ADR-0012):
 * `PushCommand.operationIds`, the `opId` of each stored version, and the
 * `appliedOperationIds` / `duplicateOperationIds` of the result.
 * The same cases run against mongodb in `modules/mongodb/test/push-dedup.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { writeResultOf } from "@phenylene/utils";
import {
  createEntityClient,
  PhenylMemoryDbEntityClient,
} from "../src/create-entity-client";

type M = { counter: { id: string; n: number; log: string[] } };

async function setup(options: { lenient?: boolean } = {}) {
  const client: PhenylMemoryDbEntityClient<M> = createEntityClient<M>(
    options.lenient ? { validatePushCommand: () => true } : {}
  );
  const { versionId } = await client.insertAndGet({
    entityName: "counter",
    value: { id: "c1", n: 0, log: [] },
  });
  return { client, versionId };
}

function stored(client: PhenylMemoryDbEntityClient<M>) {
  return client.entityState.pool.counter.c1 as any;
}

const inc = (token: string) => ({ $inc: { n: 1 }, $push: { log: token } });

describe("push with operationIds (memory-db)", () => {
  it("a push without operationIds is unchanged: no opId stored, no id fields in the result", async () => {
    const { client, versionId } = await setup();
    const result = await client.push({
      entityName: "counter",
      id: "c1",
      versionId,
      operations: [inc("a")],
    });
    expect(result).not.toHaveProperty("appliedOperationIds");
    expect(result).not.toHaveProperty("duplicateOperationIds");
    expect(result.hasEntity).toBe(0);
    for (const version of stored(client)._PhenylMeta.versions) {
      expect(Object.keys(version).sort()).toEqual(["id", "op"]);
    }
  });

  it("records the opId of each version (one and several operations) and reports the applied ids", async () => {
    const { client, versionId } = await setup();
    const one = await client.push({
      entityName: "counter",
      id: "c1",
      versionId,
      operations: [inc("a")],
      operationIds: ["op-a"],
    });
    expect(one).toMatchObject({
      hasEntity: 0,
      operations: [],
      appliedOperationIds: ["op-a"],
      duplicateOperationIds: [],
    });
    const two = await client.push({
      entityName: "counter",
      id: "c1",
      versionId: one.versionId,
      operations: [inc("b"), inc("c")],
      operationIds: ["op-b", "op-c"],
    });
    expect(two).toMatchObject({
      hasEntity: 0,
      appliedOperationIds: ["op-b", "op-c"],
      duplicateOperationIds: [],
    });
    const versions = stored(client)._PhenylMeta.versions;
    expect(versions.map((v: any) => v.opId)).toEqual([
      undefined,
      "op-a",
      "op-b",
      "op-c",
    ]);
    expect(Object.keys(versions[0]).sort()).toEqual(["id", "op"]);
    expect(stored(client)._PhenylMeta.locked).toBeUndefined();
  });

  it("a resend of an applied push applies nothing and returns the entity (without _PhenylMeta)", async () => {
    const { client, versionId } = await setup();
    const command = {
      entityName: "counter" as const,
      id: "c1",
      versionId,
      operations: [inc("a"), inc("b")],
      operationIds: ["op-a", "op-b"],
    };
    const first = await client.push(command);
    const versionsAfterFirst = stored(client)._PhenylMeta.versions.length;
    const resent = await client.push(command);
    expect(resent).toEqual({
      n: 1,
      hasEntity: 1,
      entity: { id: "c1", n: 2, log: ["a", "b"] },
      versionId: first.versionId,
      prevVersionId: first.prevVersionId,
      appliedOperationIds: [],
      duplicateOperationIds: ["op-a", "op-b"],
    });
    expect(stored(client).n).toBe(2);
    expect(stored(client)._PhenylMeta.versions).toHaveLength(
      versionsAfterFirst
    );
    expect(stored(client)._PhenylMeta.locked).toBeUndefined();
  });

  it("a resend from a later base (the client pulled meanwhile) is deduplicated too", async () => {
    const { client, versionId } = await setup();
    const first = await client.push({
      entityName: "counter",
      id: "c1",
      versionId,
      operations: [inc("a")],
      operationIds: ["op-a"],
    });
    const resent = await client.push({
      entityName: "counter",
      id: "c1",
      versionId: first.versionId,
      operations: [inc("a")],
      operationIds: ["op-a"],
    });
    expect(resent).toMatchObject({
      hasEntity: 1,
      entity: { n: 1, log: ["a"] },
      appliedOperationIds: [],
      duplicateOperationIds: ["op-a"],
    });
  });

  it("a partial prefix: the applied ids are skipped, the new suffix is applied", async () => {
    const { client, versionId } = await setup();
    await client.push({
      entityName: "counter",
      id: "c1",
      versionId,
      operations: [inc("a")],
      operationIds: ["op-a"],
    });
    const result = await client.push({
      entityName: "counter",
      id: "c1",
      versionId,
      operations: [inc("a"), inc("b"), inc("c")],
      operationIds: ["op-a", "op-b", "op-c"],
    });
    expect(result).toMatchObject({
      hasEntity: 1,
      entity: { id: "c1", n: 3, log: ["a", "b", "c"] },
      appliedOperationIds: ["op-b", "op-c"],
      duplicateOperationIds: ["op-a"],
    });
    expect((result as any).entity).not.toHaveProperty("_PhenylMeta");
    expect(stored(client)._PhenylMeta.versions.map((v: any) => v.opId)).toEqual(
      [undefined, "op-a", "op-b", "op-c"]
    );
    // A suffix of one operation (the single-write path) records its id.
    const one = await client.push({
      entityName: "counter",
      id: "c1",
      versionId,
      operations: [inc("a"), inc("d")],
      operationIds: ["op-a", "op-d"],
    });
    expect(one).toMatchObject({
      hasEntity: 1,
      entity: { n: 4 },
      appliedOperationIds: ["op-d"],
      duplicateOperationIds: ["op-a"],
    });
    expect(stored(client)._PhenylMeta.versions.at(-1).opId).toBe("op-d");
    expect(stored(client)._PhenylMeta.locked).toBeUndefined();
  });

  it.each([
    [
      "a duplicate after a new operation",
      ["op-x", "op-a"],
      [inc("x"), inc("a")],
    ],
    ["duplicates in another order", ["op-b", "op-a"], [inc("b"), inc("a")]],
    ["a known id on another operation", ["op-a"], [inc("other")]],
  ])(
    "refuses %s as of unknown result, applying nothing",
    async (_, operationIds, operations) => {
      const { client, versionId } = await setup();
      const first = await client.push({
        entityName: "counter",
        id: "c1",
        versionId,
        operations: [inc("a"), inc("b")],
        operationIds: ["op-a", "op-b"],
      });
      const before = JSON.stringify(stored(client));
      const error = await client
        .push({
          entityName: "counter",
          id: "c1",
          versionId: first.versionId,
          operations,
          operationIds,
        })
        .then(
          () => undefined,
          (e) => e
        );
      expect(error).toMatchObject({ type: "BadRequest", at: "server" });
      expect(writeResultOf(error)).toBe("unknown");
      expect(JSON.stringify(stored(client))).toBe(before);
    }
  );

  it("two concurrent sends of the same push: the lock serialises them, applied once", async () => {
    const { client, versionId } = await setup();
    const command = {
      entityName: "counter" as const,
      id: "c1",
      versionId,
      operations: [inc("a"), inc("b")],
      operationIds: ["op-a", "op-b"],
    };
    const results = await Promise.all([
      client.push(command),
      client.push(command),
    ]);
    expect(stored(client).n).toBe(2);
    expect(stored(client).log).toEqual(["a", "b"]);
    const applied = results.map((r) => r.appliedOperationIds);
    expect(applied).toContainEqual(["op-a", "op-b"]);
    expect(applied).toContainEqual([]);
    expect(stored(client)._PhenylMeta.locked).toBeUndefined();
  });

  it("window: a null base with operationIds is accepted while no version was trimmed (lenient validator)", async () => {
    const { client } = await setup({ lenient: true });
    const command = {
      entityName: "counter" as const,
      id: "c1",
      versionId: null,
      operations: [inc("a")],
      operationIds: ["op-a"],
    };
    expect(await client.push(command)).toMatchObject({
      appliedOperationIds: ["op-a"],
    });
    expect(await client.push(command)).toMatchObject({
      hasEntity: 1,
      entity: { n: 1 },
      duplicateOperationIds: ["op-a"],
    });
  });

  it("window: once versions were trimmed, a base outside the stored versions (or null) with operationIds is refused as unknown", async () => {
    // Only reachable with a lenient validator: the default one already
    // refuses such a base.
    const { client, versionId } = await setup({ lenient: true });
    await client.push({
      entityName: "counter",
      id: "c1",
      versionId,
      operations: [inc("a")],
      operationIds: ["op-a"],
    });
    for (let i = 0; i < 100; i++) {
      await client.push({
        entityName: "counter",
        id: "c1",
        versionId: null,
        operations: [{ $inc: { n: 0 } }],
      });
    }
    // The first version and "op-a" are no longer in the window.
    expect(
      stored(client)._PhenylMeta.versions.some((v: any) => v.opId === "op-a")
    ).toBe(false);
    const before = JSON.stringify(stored(client));
    for (const base of [versionId, null]) {
      const error = await client
        .push({
          entityName: "counter",
          id: "c1",
          versionId: base,
          operations: [inc("a")],
          operationIds: ["op-a"],
        })
        .then(
          () => undefined,
          (e) => e
        );
      expect(error).toMatchObject({ type: "BadRequest", at: "server" });
      expect(writeResultOf(error)).toBe("unknown");
    }
    expect(JSON.stringify(stored(client))).toBe(before);
    // Without ids, the lenient validator applies it as before.
    await client.push({
      entityName: "counter",
      id: "c1",
      versionId,
      operations: [inc("a")],
    });
    expect(stored(client).n).toBe(2);
  });

  it.each([
    ["not an array", "op-a"],
    ["of another length", ["op-a", "op-b"]],
    ["with an empty id", [""]],
    ["with a non-string id", [1]],
    ["with an id over 128 characters", ["x".repeat(129)]],
  ])(
    "operationIds %s: BadRequest, not applied, nothing locked",
    async (_, operationIds) => {
      const { client, versionId } = await setup();
      const before = JSON.stringify(stored(client));
      const error = await client
        .push({
          entityName: "counter",
          id: "c1",
          versionId,
          operations: [inc("a")],
          operationIds: operationIds as any,
        })
        .then(
          () => undefined,
          (e) => e
        );
      expect(error).toMatchObject({ type: "BadRequest", at: "server" });
      expect(writeResultOf(error)).toBe("notApplied");
      expect(JSON.stringify(stored(client))).toBe(before);
    }
  );

  it("operationIds with duplicates: BadRequest, not applied", async () => {
    const { client, versionId } = await setup();
    const error = await client
      .push({
        entityName: "counter",
        id: "c1",
        versionId,
        operations: [inc("a"), inc("b")],
        operationIds: ["op-a", "op-a"],
      })
      .then(
        () => undefined,
        (e) => e
      );
    expect(error).toMatchObject({ type: "BadRequest", at: "server" });
    expect(writeResultOf(error)).toBe("notApplied");
    expect(stored(client).n).toBe(0);
    // 128 characters is accepted.
    await client.push({
      entityName: "counter",
      id: "c1",
      versionId,
      operations: [inc("a")],
      operationIds: ["x".repeat(128)],
    });
    expect(stored(client).n).toBe(1);
  });
});
