/**
 * Smoke tests of `SyncEngine` without Redux: the LocalState is a plain
 * variable updated by the writer. The sync rules themselves are covered by the
 * tests of `@phenyl/redux`, which drive the same engine through its adapter.
 */
import { describe, it, expect } from "vitest";
import { GeneralUpdateOperation, update } from "sp2";
import { SyncEngine, SyncTransport, SyncWriter } from "../src";

type Write =
  | { type: "apply"; ops: GeneralUpdateOperation[] }
  | { type: "reset" };

const initialState = () => ({
  entities: {},
  unreachedCommits: [],
  network: { requests: [], isOnline: true },
});

function createEnv(transport: Partial<SyncTransport<any>> = {}) {
  let state: any = initialState();
  const writes: Write[] = [];
  const writer: SyncWriter<Write> = {
    apply(ops) {
      state = update(state, ...ops);
      const w: Write = { type: "apply", ops };
      writes.push(w);
      return w;
    },
    reset() {
      state = initialState();
      const w: Write = { type: "reset" };
      writes.push(w);
      return w;
    },
  };
  const engine = new SyncEngine<any, Write>({
    getState: () => state,
    transport: transport as SyncTransport<any>,
    writer,
  });
  return { engine, writes, getState: () => state };
}

const entity = { id: "e1", n: 0 };

describe("SyncEngine (without Redux)", () => {
  it("writes follow / commit synchronously and returns the writer's result", async () => {
    const { engine, writes, getState } = createEnv();
    const p = engine.follow({ entityName: "item", entity, versionId: "v1" });
    expect(getState().entities.item.e1.origin).toEqual(entity);
    expect(await p).toBe(writes[0]);

    await engine.commit({
      entityName: "item",
      id: "e1",
      operation: { $inc: { n: 1 } },
    });
    expect(getState().entities.item.e1.head).toEqual({ id: "e1", n: 1 });
  });

  it("pushes the commits through the transport and confirms them", async () => {
    const sent: any[] = [];
    const { engine, getState } = createEnv({
      push: async (command: any) => {
        sent.push(command);
        return {
          ok: 1,
          hasEntity: 0,
          operations: [], // no operation from other clients
          versionId: "v2",
          prevVersionId: "v1",
        } as any;
      },
    });
    await engine.follow({ entityName: "item", entity, versionId: "v1" });
    await engine.commit({
      entityName: "item",
      id: "e1",
      operation: { $inc: { n: 1 } },
    });
    await engine.push({ entityName: "item", id: "e1", until: -1 }, "t1", () => {
      throw new Error("must not be called");
    });
    expect(sent).toHaveLength(1);
    expect(sent[0].versionId).toBe("v1");
    const info = getState().entities.item.e1;
    expect(info.versionId).toBe("v2");
    expect(info.commits).toEqual([]);
    expect(info.origin).toEqual({ id: "e1", n: 1 });
    expect(getState().network.requests).toEqual([]);
  });

  it("returns notPushed() when there is nothing to push", async () => {
    const { engine, writes } = createEnv();
    await engine.follow({ entityName: "item", entity, versionId: "v1" });
    const marker: Write = { type: "apply", ops: [] };
    const result = await engine.push(
      { entityName: "item", id: "e1", until: -1 },
      "t1",
      () => marker
    );
    expect(result).toBe(marker);
    expect(writes).toHaveLength(1); // only the follow
  });

  it("reset() drops the lineages and writes through the given function", async () => {
    const { engine, getState } = createEnv();
    await engine.follow({ entityName: "item", entity, versionId: "v1" });
    expect(engine.reset()).toEqual({ type: "reset" });
    expect(getState().entities).toEqual({});
  });
});
