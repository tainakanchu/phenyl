/**
 * Deduplicated pushes (ADR-0012) through `PhenylRestApi`: the marks of the
 * refusals survive the REST layer, and a push that applied nothing
 * publishes no VersionDiff.
 */
import { describe, expect, it } from "vitest";
import PhenylRestApi from "@phenylene/rest-api";
import { writeResultOf } from "@phenylene/utils";
import { createEntityClient } from "../src/create-entity-client";

type M = { counter: { id: string; n: number } };

async function setup(options: { respondWithOperationIds?: boolean } = {}) {
  const entityClient = createEntityClient<M>();
  const published: unknown[] = [];
  const api = new PhenylRestApi<any>(
    {
      users: {},
      nonUsers: { counter: {} },
      customQueries: {},
      customCommands: {},
    } as any,
    {
      entityClient: entityClient as any,
      sessionClient: entityClient.createSessionClient() as any,
      versionDiffPublisher: {
        publishVersionDiff: (d: unknown) => {
          published.push(d);
        },
      },
      ...options,
    }
  );
  const { versionId } = await entityClient.insertAndGet({
    entityName: "counter",
    value: { id: "c1", n: 0 },
  });
  const push = (payload: Record<string, unknown>) =>
    api.handleRequestData({
      method: "push",
      payload: { entityName: "counter", id: "c1", versionId, ...payload },
    } as any) as Promise<any>;
  return { api, push, published, entityClient };
}

const wire = (payload: unknown) => JSON.parse(JSON.stringify(payload));

describe("push with operationIds through PhenylRestApi", () => {
  it("a refusal of the deduplication is an error marked unknown on the wire", async () => {
    const { push } = await setup();
    await push({ operations: [{ $inc: { n: 1 } }], operationIds: ["a"] });
    const res = await push({
      operations: [{ $inc: { n: 2 } }, { $inc: { n: 1 } }],
      operationIds: ["b", "a"],
    });
    expect(res.type).toBe("error");
    expect(wire(res.payload)).toMatchObject({ type: "BadRequest" });
    expect(writeResultOf(wire(res.payload))).toBe("unknown");
  });

  it("invalid operationIds: BadRequest marked notApplied", async () => {
    const { push, entityClient } = await setup();
    const res = await push({
      operations: [{ $inc: { n: 1 } }],
      operationIds: ["a", "b"],
    });
    expect(res.type).toBe("error");
    expect(wire(res.payload)).toMatchObject({ type: "BadRequest" });
    expect(writeResultOf(wire(res.payload))).toBe("notApplied");
    const { entity } = await entityClient.get({
      entityName: "counter",
      id: "c1",
    });
    expect(entity.n).toBe(0);
  });

  it("a fully deduplicated push publishes no VersionDiff; a partial one does", async () => {
    const { push, published } = await setup();
    const first = await push({
      operations: [{ $inc: { n: 1 } }],
      operationIds: ["a"],
    });
    expect(first.type).toBe("push");
    expect(published).toHaveLength(1);
    const resent = await push({
      operations: [{ $inc: { n: 1 } }],
      operationIds: ["a"],
    });
    expect(resent.payload).toMatchObject({
      hasEntity: 1,
      entity: { n: 1 },
      appliedOperationIds: [],
      duplicateOperationIds: ["a"],
    });
    expect(published).toHaveLength(1);
    const partial = await push({
      operations: [{ $inc: { n: 1 } }, { $inc: { n: 10 } }],
      operationIds: ["a", "b"],
    });
    expect(partial.payload).toMatchObject({
      entity: { n: 11 },
      appliedOperationIds: ["b"],
    });
    expect(published).toHaveLength(2);
    expect(published[1]).toMatchObject({
      versionId: partial.payload.versionId,
    });
  });

  it('respondWithOperationIds false ("record"): deduplicated as before, no ids in the responses, no VersionDiff for a full duplicate', async () => {
    const { push, published, entityClient } = await setup({
      respondWithOperationIds: false,
    });
    const first = await push({
      operations: [{ $inc: { n: 1 } }],
      operationIds: ["a"],
    });
    expect(first.type).toBe("push");
    expect(first.payload).not.toHaveProperty("appliedOperationIds");
    expect(first.payload).not.toHaveProperty("duplicateOperationIds");
    expect(published).toHaveLength(1);
    const resent = await push({
      operations: [{ $inc: { n: 1 } }],
      operationIds: ["a"],
    });
    expect(resent.payload).toMatchObject({ hasEntity: 1, entity: { n: 1 } });
    expect(resent.payload).not.toHaveProperty("appliedOperationIds");
    expect(resent.payload).not.toHaveProperty("duplicateOperationIds");
    expect(published).toHaveLength(1);
    const { entity } = await entityClient.get({
      entityName: "counter",
      id: "c1",
    });
    expect(entity.n).toBe(1);
    // The ids are still recorded.
    const stored = (entityClient as any).entityState.pool.counter.c1;
    expect(stored._PhenylMeta.versions.map((v: any) => v.opId)).toContain("a");
  });
});
