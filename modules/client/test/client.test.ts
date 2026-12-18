import { describe, it, expect, expectTypeOf } from "vitest";
import { GeneralTypeMap } from "@phenyl/interfaces";
import { createClient, createLocalStore, SyncTransport } from "../src";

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

    const pushed = user.push();
    expect(client.getState().network.requests).toHaveLength(1);
    expect(await pushed).toBeUndefined();
    expect(calls.map((c) => c.method)).toEqual(["push"]);
    expect(user.info()).toEqual({
      origin: { id: "u1", name: "Bob" },
      versionId: "v2",
      commits: [],
      head: null,
    });
    expect(client.getState().network.requests).toEqual([]);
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
    client.commit({ entityName: "user", id: "u1", operation: { $set: { name: "B" } } });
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
    await client.commit({ entityName: "memo", id: "m1", operation: { $set: { body: "x" } } });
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
    };
    expect(typeof typeErrors).toBe("function");
  });
});
