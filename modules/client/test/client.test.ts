import { describe, it, expect, expectTypeOf, vi } from "vitest";
import { GeneralTypeMap } from "@phenylene/interfaces";
import {
  createClient,
  createInitialState,
  createLocalStore,
  SyncTransport,
} from "../src";

type User = { id: string; name: string };
type Memo = { id: string; body: string };

interface TestTypeMap extends GeneralTypeMap {
  entities: {
    user: { type: User };
    memo: { type: Memo };
  };
  customQueries: {};
  customCommands: {};
  auths: {};
}

/** A transport whose push answers the pushed operations as accepted. */
function createTransport() {
  const calls: { method: string; args: any[] }[] = [];
  let version = 1;
  const transport = {
    push: async (command: any) => {
      calls.push({ method: "push", args: [command] });
      version++;
      return {
        n: 1,
        hasEntity: 0,
        operations: command.operations,
        versionId: `v${version}`,
      };
    },
    pull: async (query: any) => {
      calls.push({ method: "pull", args: [query] });
      return { pulled: 0 };
    },
    login: async () => {
      throw new Error("not used");
    },
    logout: async () => {},
    delete: async (command: any) => {
      calls.push({ method: "delete", args: [command] });
      return { n: 1 };
    },
  } as unknown as SyncTransport<TestTypeMap>;
  return { transport, calls };
}

const alice: User = { id: "u1", name: "Alice" };
const memo: Memo = { id: "m1", body: "" };

describe("createClient", () => {
  it("follows, commits and pushes through the entity handle", async () => {
    const { transport, calls } = createTransport();
    const client = createClient<TestTypeMap>({ transport });
    await client.useEntities(["user", "memo"]);
    const user = client.entity("user", "u1");
    expect(user.get()).toBeUndefined();
    expect(user.info()).toBeUndefined();

    await user.follow(alice, "v1");
    expect(user.get()).toEqual(alice);

    const committed = user.commit({ $set: { name: "Bob" } });
    // Local writes are synchronous.
    expect(user.get()).toEqual({ id: "u1", name: "Bob" });
    expect(await committed).toBeUndefined();
    // The commit got an operation id (ADR-0007).
    expect(user.info()!.commitIds).toEqual([expect.any(String)]);

    const pushed = user.push();
    expect(client.getState().network.requests).toHaveLength(1);
    expect(await pushed).toBeUndefined();
    expect(calls.map((c) => c.method)).toEqual(["push"]);
    expect(user.info()).toEqual({
      origin: { id: "u1", name: "Bob" },
      versionId: "v2",
      commits: [],
      head: null,
      commitIds: [],
    });
    expect(client.getState().network.requests).toEqual([]);
  });

  it("ids and entity names that are Object.prototype keys are entities like any other (no prototype lookup)", async () => {
    const { transport, calls } = createTransport();
    const client = createClient<TestTypeMap>({ transport });
    await client.useEntities(["user"]);
    for (const id of [
      "constructor",
      "__proto__",
      "toString",
      "hasOwnProperty",
    ]) {
      const handle = client.entity("user", id);
      expect(handle.get()).toBeUndefined();
      expect(handle.info()).toBeUndefined();
      // Not followed: rejects as for any other id that is not followed, and
      // nothing is sent.
      await expect(handle.push()).rejects.toThrow(/No id found/);
    }
    expect(calls).toEqual([]);
    // An entity name that is not used, named after a prototype key.
    expect(client.entity("constructor" as any, "u1").get()).toBeUndefined();
    expect(client.entity("toString" as any, "toString").info()).toBeUndefined();

    const handle = client.entity("user", "constructor");
    await handle.follow({ id: "constructor", name: "C" }, "v1");
    expect(handle.get()).toEqual({ id: "constructor", name: "C" });
    await handle.commit({ $set: { name: "D" } });
    expect(handle.get()).toEqual({ id: "constructor", name: "D" });
    await handle.push();
    expect(calls.map((c) => c.method)).toEqual(["push"]);
    expect(handle.info()!.commits).toEqual([]);
    expect(handle.get()).toEqual({ id: "constructor", name: "D" });
    // The other prototype-keyed ids are still not followed.
    expect(client.entity("user", "toString").get()).toBeUndefined();

    // followAll reads versionsById by own properties too.
    await client.followAll({
      entityName: "user",
      entities: [{ id: "toString", name: "T" }],
      versionsById: {},
    } as any);
    expect(client.entity("user", "toString").info()!.versionId).toBeUndefined();

    // "__proto__" cannot be stored as a key of the LocalState (sp2 drops the
    // write): following it does not crash and follows nothing.
    const proto = client.entity("user", "__proto__");
    await proto.follow({ id: "__proto__", name: "P" }, "v1");
    expect(proto.get()).toBeUndefined();
    expect(proto.info()).toBeUndefined();
  });

  it("createOperationId: each commit gets an id, kept in the LocalState only (not sent)", async () => {
    const { transport, calls } = createTransport();
    let n = 0;
    const client = createClient<TestTypeMap>({
      transport,
      createOperationId: () => `op${++n}`,
    });
    await client.useEntities(["user"]);
    const user = client.entity("user", "u1");
    await user.follow(alice, "v1");
    await user.commit({ $set: { name: "Bob" } });
    await user.commit({ $set: { name: "Carol" } });
    expect(user.info()!.commitIds).toEqual(["op1", "op2"]);
    await user.push();
    expect(calls).toHaveLength(1);
    expect(calls[0].args[0]).toEqual({
      id: "u1",
      entityName: "user",
      versionId: "v1",
      operations: [{ $set: { name: "Bob" } }, { $set: { name: "Carol" } }],
    });
    expect(user.info()!.commitIds).toEqual([]);
  });

  it("a LocalState without commitIds (written by an older version): legacy ids are assigned and persisted with the push", async () => {
    const { transport, calls } = createTransport();
    let n = 0;
    const store = createLocalStore<TestTypeMap>({
      ...createInitialState<TestTypeMap>(),
      entities: {
        user: {
          u1: {
            origin: alice,
            versionId: "v1",
            commits: [{ $set: { name: "Bob" } }],
            head: { id: "u1", name: "Bob" },
          },
        },
      },
    } as any);
    const client = createClient<TestTypeMap>({
      transport,
      store,
      createOperationId: () => `op${++n}`,
    });
    const user = client.entity("user", "u1");
    // A commit on top: the existing commit gets a legacy id.
    await user.commit({ $set: { name: "Carol" } });
    expect(user.info()!.commitIds).toEqual(["legacy-op2", "op1"]);
    await user.push();
    expect(calls[0].args[0].operations).toEqual([
      { $set: { name: "Bob" } },
      { $set: { name: "Carol" } },
    ]);
    expect(user.info()!.commits).toEqual([]);
    expect(user.info()!.commitIds).toEqual([]);
  });

  it("push with nothing to push sends nothing and resolves", async () => {
    const { transport, calls } = createTransport();
    const client = createClient<TestTypeMap>({ transport });
    await client.useEntities(["user"]);
    await client.follow({ entityName: "user", entity: alice, versionId: "v1" });
    expect(await client.push({ entityName: "user", id: "u1" })).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("uses the given store and createTag", async () => {
    const { transport } = createTransport();
    const store = createLocalStore<TestTypeMap>();
    const client = createClient<TestTypeMap>({
      transport,
      store,
      createTag: () => "tag-1",
    });
    await client.useEntities(["user"]);
    await client.follow({ entityName: "user", entity: alice, versionId: "v1" });
    client.commit({
      entityName: "user",
      id: "u1",
      operation: { $set: { name: "B" } },
    });
    const pushed = client.push({ entityName: "user", id: "u1" });
    expect(store.getState().network.requests).toEqual(["tag-1"]);
    await pushed;
    expect(client.getState()).toBe(store.getState());
  });

  it("entity(...).subscribe fires only when that entity's info changes", async () => {
    const { transport } = createTransport();
    const client = createClient<TestTypeMap>({ transport });
    await client.useEntities(["user", "memo"]);
    const user = client.entity("user", "u1");
    let userCalls = 0;
    const unsubscribe = user.subscribe(() => userCalls++);

    await client.follow({ entityName: "memo", entity: memo, versionId: "v1" });
    await client.commit({
      entityName: "memo",
      id: "m1",
      operation: { $set: { body: "x" } },
    });
    await client.offline();
    expect(userCalls).toBe(0);

    await user.follow(alice, "v1");
    expect(userCalls).toBe(1);
    await user.commit({ $set: { name: "Bob" } });
    expect(userCalls).toBe(2);
    await user.follow({ id: "u1", name: "Alice" }, "v1"); // drops the commit
    expect(userCalls).toBe(3);
    // A write that leaves the info deep-equal keeps its reference.
    await user.follow({ id: "u1", name: "Alice" }, "v1");
    expect(userCalls).toBe(3);
    unsubscribe();
    await user.commit({ $set: { name: "Bob" } });
    expect(userCalls).toBe(3);
  });

  it("unfollow and reset", async () => {
    const { transport } = createTransport();
    const client = createClient<TestTypeMap>({ transport });
    await client.useEntities(["user"]);
    const user = client.entity("user", "u1");
    await user.follow(alice, "v1");
    let calls = 0;
    user.subscribe(() => calls++);
    await client.unfollow({ entityName: "user", id: "u1" });
    expect(user.get()).toBeUndefined();
    expect(calls).toBe(1);
    await user.follow(alice, "v1");
    client.reset();
    expect(client.getState()).toEqual({
      entities: {},
      unreachedCommits: [],
      network: { requests: [], isOnline: true },
    });
    expect(calls).toBe(3);
  });

  it("pull rejects with the transport's error", async () => {
    const { transport } = createTransport();
    (transport as any).pull = async () => {
      throw new Error("offline");
    };
    const client = createClient<TestTypeMap>({ transport });
    await client.useEntities(["user"]);
    await client.follow({ entityName: "user", entity: alice, versionId: "v1" });
    await expect(client.pull({ entityName: "user", id: "u1" })).rejects.toThrow(
      "offline"
    );
  });

  it("types: entity names and entity types come from the TypeMap", () => {
    const { transport } = createTransport();
    const client = createClient<TestTypeMap>({ transport });
    expectTypeOf(client.entity("user", "u1").get()).toEqualTypeOf<
      User | undefined
    >();
    expectTypeOf(client.entity("memo", "m1").get()).toEqualTypeOf<
      Memo | undefined
    >();
    // Never called: only checked by `tsc --noEmit` (type-check).
    const typeErrors = () => {
      // @ts-expect-error unknown entity name
      client.entity("unknown", "x");
      // @ts-expect-error unknown entity name
      client.commit({ entityName: "unknown", id: "x", operation: {} });
      // @ts-expect-error the entity does not match the entity name
      client.entity("user", "u1").follow(memo, "v1");
      // @ts-expect-error client.store is read-only (writes go through the client)
      client.store.apply([]);
      // @ts-expect-error client.store is read-only (use client.reset())
      client.store.reset();
    };
    expect(typeof typeErrors).toBe("function");
  });

  it("entity() returns the same handle for the same entity", () => {
    const { transport } = createTransport();
    const client = createClient<TestTypeMap>({ transport });
    const user = client.entity("user", "u1");
    expect(client.entity("user", "u1")).toBe(user);
    expect(client.entity("user", "u1").subscribe).toBe(user.subscribe);
    expect(client.entity("user", "u1").get).toBe(user.get);
    expect(client.entity("user", "u2")).not.toBe(user);
    expect(client.entity("memo", "u1")).not.toBe(user);
    expect(client.entity("memo", "u1")).toBe(client.entity("memo", "u1"));
  });

  it("handle.follow rejects (does not throw synchronously) for an entity with another id", async () => {
    const { transport } = createTransport();
    const client = createClient<TestTypeMap>({ transport });
    await client.useEntities(["user"]);
    const before = client.getState();
    let result: Promise<void> | undefined;
    expect(() => {
      result = client.entity("user", "u2").follow(alice, "v1");
    }).not.toThrow();
    await expect(result).rejects.toThrow(
      'Cannot follow the entity "u1" through the handle of "user" "u2".'
    );
    expect(client.getState()).toBe(before);
  });

  it("client.store is read-only at runtime too: a frozen view without apply / reset", async () => {
    const { transport } = createTransport();
    const store = createLocalStore<TestTypeMap>();
    const client = createClient<TestTypeMap>({ transport, store });
    expect(client.store).not.toBe(store);
    expect(Object.isFrozen(client.store)).toBe(true);
    expect((client.store as any).apply).toBeUndefined();
    expect((client.store as any).reset).toBeUndefined();
    expect(client.store.getState()).toBe(store.getState());
    let calls = 0;
    const unsubscribe = client.store.subscribe(() => calls++);
    await client.useEntities(["user"]);
    expect(calls).toBe(1);
    expect(client.store.getState()).toBe(store.getState());
    unsubscribe();
    await client.follow({ entityName: "user", entity: alice, versionId: "v1" });
    expect(calls).toBe(1);
  });

  it("an onListenerError that throws does not make the operations reject or record an error", async () => {
    const { transport, calls } = createTransport();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const hostReported: unknown[] = [];
    vi.stubGlobal("reportError", (e: unknown) => hostReported.push(e));
    try {
      const handlerFailure = new Error("onListenerError failed");
      const store = createLocalStore<TestTypeMap>(undefined, {
        onListenerError: () => {
          throw handlerFailure;
        },
      });
      const client = createClient<TestTypeMap>({ transport, store });
      await client.useEntities(["user"]);
      await client.follow({
        entityName: "user",
        entity: alice,
        versionId: "v1",
      });
      const failure = new Error("listener failed");
      client.subscribe(() => {
        throw failure;
      });
      const user = client.entity("user", "u1");
      await expect(
        user.commit({ $set: { name: "Bob" } })
      ).resolves.toBeUndefined();
      await expect(user.push()).resolves.toBeUndefined();
      expect(calls.map((c) => c.method)).toEqual(["push"]);
      expect(user.info()).toMatchObject({
        commits: [],
        origin: { name: "Bob" },
      });
      expect(client.getState().network.requests).toEqual([]);
      expect(client.getState().error).toBeUndefined();
      // One listener error per write (commit, network request, push
      // response), each followed by the handler's own failure, reported
      // with console.error (the default reporter).
      const reported = errorSpy.mock.calls.map((call) => call[call.length - 1]);
      expect(hostReported).toEqual([]);
      expect(reported).toEqual([
        failure,
        handlerFailure,
        failure,
        handlerFailure,
        failure,
        handlerFailure,
      ]);
    } finally {
      vi.unstubAllGlobals();
      errorSpy.mockRestore();
    }
  });

  it("an entity that was never followed: commit / push / pull / commitAndPush / pushAndCommit reject, patch is a no-op", async () => {
    const { transport, calls } = createTransport();
    const client = createClient<TestTypeMap>({
      transport,
      createTag: () => "t",
    });
    await client.useEntities(["user"]);
    const before = client.getState();
    const id = { entityName: "user" as const, id: "u1" };
    const operation = { $set: { name: "B" } };
    await expect(client.commit({ ...id, operation })).rejects.toThrow();
    await expect(client.push(id)).rejects.toThrow();
    await expect(client.pull(id)).rejects.toThrow();
    await expect(client.commitAndPush({ ...id, operation })).rejects.toThrow();
    await expect(client.pushAndCommit({ ...id, operation })).rejects.toThrow();
    expect(client.getState()).toEqual(before);
    expect(
      await client.patch({
        ...id,
        prevVersionId: "v1",
        versionId: "v2",
        operation,
      } as any)
    ).toBeUndefined();
    expect(client.getState()).toEqual(before);
    expect(calls).toEqual([]);
  });

  it("a listener that throws does not make the operations reject; the state is consistent", async () => {
    const { transport, calls } = createTransport();
    const errors: unknown[] = [];
    const store = createLocalStore<TestTypeMap>(undefined, {
      onListenerError: (e) => errors.push(e),
    });
    const client = createClient<TestTypeMap>({ transport, store });
    await client.useEntities(["user"]);
    await client.follow({ entityName: "user", entity: alice, versionId: "v1" });
    const failure = new Error("listener failed");
    const seen: (string | undefined)[] = [];
    const user = client.entity("user", "u1");
    client.subscribe(() => {
      throw failure;
    });
    user.subscribe(() => seen.push(user.get()?.name));

    await expect(
      user.commit({ $set: { name: "Bob" } })
    ).resolves.toBeUndefined();
    expect(user.info()).toMatchObject({ commits: [{ $set: { name: "Bob" } }] });
    expect(errors).toEqual([failure]);

    await expect(user.push()).resolves.toBeUndefined();
    expect(calls.map((c) => c.method)).toEqual(["push"]);
    expect(user.info()).toEqual({
      origin: { id: "u1", name: "Bob" },
      versionId: "v2",
      commits: [],
      head: null,
      commitIds: [],
    });
    expect(client.getState().network.requests).toEqual([]);
    expect(client.getState().error).toBeUndefined();
    // One per write: the commit, the network request, the push response.
    expect(errors).toHaveLength(3);
    expect(errors.every((e) => e === failure)).toBe(true);
    // The other listener saw every change.
    expect(seen).toEqual(["Bob", "Bob"]);
  });
});
