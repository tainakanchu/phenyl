import { describe, expect, it } from "vitest";
import { act, render, renderHook, screen } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import {
  createClient,
  DELETE_RESULT_UNKNOWN_ERROR_PREFIX,
  FOLLOW_UP_PULL_ERROR_PREFIX,
  PUSH_RESULT_UNKNOWN_ERROR_PREFIX,
  PUSH_RESULT_WRITE_UNKNOWN_ERROR_PREFIX,
  REQUEST_TIMEOUT_ERROR_PREFIX,
} from "@phenyl/client";
import { shallowEqual, syncErrorKind, usePhenylClient } from "../src";
import {
  alice,
  bob,
  createRenderCounter,
  createTestClient,
  createTransport,
  hooks,
  memo,
  strict,
  wrapper,
} from "./helpers";
import type { TestTypeMap } from "./helpers";
import { consoleMessages } from "./setup";

const { useEntity, useEntities, useSelector, useSession, useSyncStatus } =
  hooks;

describe("console guard (negative control)", () => {
  it("collects console.error, which fails the test in afterEach", () => {
    console.error("boom");
    expect(consoleMessages).toEqual([["error", "boom"]]);
    consoleMessages.length = 0;
  });

  it("sees React's uncached getSnapshot warning", () => {
    const fresh = () => ({});
    function Bad() {
      useSyncExternalStore(() => () => {}, fresh);
      return null;
    }
    expect(() => render(<Bad />)).toThrow();
    expect(
      consoleMessages.some((m) =>
        String(m[1]).includes("getSnapshot should be cached")
      )
    ).toBe(true);
    consoleMessages.length = 0;
  });
});

describe("usePhenylClient", () => {
  it("throws without a provider", () => {
    expect(() => renderHook(() => usePhenylClient())).toThrow(/PhenylProvider/);
    // React reports the render error with console.error.
    consoleMessages.length = 0;
  });
});

describe("useEntity", () => {
  it("is undefined until followed, then follows commits synchronously", async () => {
    const { client } = await createTestClient();
    const { result } = renderHook(() => useEntity("user", "u1"), {
      wrapper: wrapper(client),
    });
    expect(result.current.data).toBeUndefined();
    expect(result.current.isFollowed).toBe(false);
    expect(result.current.hasPendingCommits).toBe(false);

    await act(() => client.entity("user", "u1").follow(alice, "v1"));
    expect(result.current.data).toEqual(alice);
    expect(result.current.isFollowed).toBe(true);
    expect(result.current.info?.versionId).toBe("v1");

    const actions = {
      commit: result.current.commit,
      push: result.current.push,
      pull: result.current.pull,
    };
    await act(async () => {
      void result.current.commit({ $set: { name: "Alicia" } });
    });
    expect(result.current.data).toEqual({ id: "u1", name: "Alicia" });
    expect(result.current.hasPendingCommits).toBe(true);
    // The callbacks keep their identity across renders.
    expect(result.current.commit).toBe(actions.commit);
    expect(result.current.push).toBe(actions.push);
    expect(result.current.pull).toBe(actions.pull);

    await act(() => result.current.push());
    expect(result.current.hasPendingCommits).toBe(false);
    expect(result.current.info?.versionId).toBe("v2");
    expect(result.current.data).toEqual({ id: "u1", name: "Alicia" });
  });

  it("keeps the result object while nothing of the entity changed", async () => {
    const { client } = await createTestClient();
    await client.entity("user", "u1").follow(alice, "v1");
    const { result, rerender } = renderHook(() => useEntity("user", "u1"), {
      wrapper: wrapper(client),
    });
    const first = result.current;
    rerender();
    await act(() => client.entity("user", "u2").follow(bob, "v1"));
    expect(result.current).toBe(first);
  });

  it("accepts a missing id (nothing subscribed, actions reject)", async () => {
    const { client } = await createTestClient();
    const { result, rerender } = renderHook(
      ({ id }: { id: string | undefined }) => useEntity("user", id),
      {
        wrapper: wrapper(client),
        initialProps: { id: undefined as string | undefined },
      }
    );
    expect(result.current.data).toBeUndefined();
    expect(result.current.handle).toBeUndefined();
    await expect(
      result.current.commit({ $set: { name: "x" } })
    ).rejects.toThrow(/no id/);
    await act(() => client.entity("user", "u1").follow(alice, "v1"));
    rerender({ id: "u1" });
    expect(result.current.data).toEqual(alice);
  });

  // TODO: enable (it.todo -> it) once @phenyl/client handles ids that are
  // Object.prototype keys (fix in progress in modules/client): today
  // client.entity("user", "constructor").info() reads Object.prototype's
  // "constructor" and the render throws.
  it.todo(
    'renders an id that is an Object.prototype key ("constructor")',
    async () => {
      const { client } = await createTestClient();
      const { result } = renderHook(() => useEntity("user", "constructor"), {
        wrapper: wrapper(client),
      });
      expect(result.current.data).toBeUndefined();
      expect(result.current.isFollowed).toBe(false);
      await act(() =>
        client
          .entity("user", "constructor")
          .follow({ id: "constructor", name: "C" }, "v1")
      );
      expect(result.current.data).toEqual({ id: "constructor", name: "C" });
    }
  );

  it("does not re-render a component subscribed to another entity", async () => {
    const { client } = await createTestClient();
    await client.entity("user", "u1").follow(alice, "v1");
    await client.entity("user", "u2").follow(bob, "v1");
    const counter = createRenderCounter();
    function Name({ id }: { id: string }) {
      counter.hit(id);
      const user = useEntity("user", id);
      return <span data-testid={id}>{user.data?.name}</span>;
    }
    render(
      <>
        <Name id="u1" />
        <Name id="u2" />
      </>,
      { wrapper: wrapper(client) }
    );
    expect(counter.counts).toEqual({ u1: 1, u2: 1 });

    await act(async () => {
      void client.entity("user", "u1").commit({ $set: { name: "A2" } });
    });
    expect(screen.getByTestId("u1").textContent).toBe("A2");
    expect(counter.counts).toEqual({ u1: 2, u2: 1 });

    // Writes elsewhere in the state (network requests of a push of u1,
    // another entity name) do not re-render u2 either.
    await act(() => client.entity("user", "u1").push());
    await act(() => client.entity("memo", "m1").follow(memo, "v1"));
    expect(counter.counts.u2).toBe(1);
  });
});

describe("useEntities", () => {
  it("keeps the same array while none of its entities changed", async () => {
    const { client } = await createTestClient();
    await client.entity("user", "u1").follow(alice, "v1");
    const counter = createRenderCounter();
    const { result } = renderHook(
      () => {
        counter.hit("list");
        // An inline ids array: a new array on each render.
        return useEntities("user", ["u1", "u2"]);
      },
      { wrapper: wrapper(client) }
    );
    const first = result.current;
    expect(first).toEqual([alice, undefined]);

    // Another entity name: no re-render, same array.
    await act(() => client.entity("memo", "m1").follow(memo, "v1"));
    expect(result.current).toBe(first);
    expect(counter.counts.list).toBe(1);

    // An entity not in the list.
    await act(() =>
      client.entity("user", "u3").follow({ id: "u3", name: "C" }, "v1")
    );
    expect(result.current).toBe(first);
    expect(counter.counts.list).toBe(1);

    // An entity of the list.
    await act(() => client.entity("user", "u2").follow(bob, "v1"));
    expect(result.current).toEqual([alice, bob]);
    expect(result.current[0]).toBe(first[0]);
    expect(counter.counts.list).toBe(2);
  });

  it("lists every followed entity without ids", async () => {
    const { client } = await createTestClient();
    const { result } = renderHook(() => useEntities("user"), {
      wrapper: wrapper(client),
    });
    expect(result.current).toEqual([]);
    await act(() => client.entity("user", "u1").follow(alice, "v1"));
    await act(() => client.entity("user", "u2").follow(bob, "v1"));
    expect(result.current).toEqual([alice, bob]);
    const before = result.current;
    await act(async () => {
      void client.entity("user", "u2").commit({ $set: { name: "B2" } });
    });
    expect(result.current).toEqual([alice, { id: "u2", name: "B2" }]);
    expect(result.current[0]).toBe(before[0]);
  });

  it("is empty before the entity name is in the state", async () => {
    const client = createClient<any>({
      transport: createTransport().transport,
    });
    const { result } = renderHook(
      () => [useEntities("user"), useEntities("user", ["u1"])] as const,
      { wrapper: wrapper(client) }
    );
    expect(result.current[0]).toEqual([]);
    expect(result.current[1]).toEqual([undefined]);
  });
});

describe("useSelector", () => {
  it("a selector building a fresh object without isEqual neither loops nor warns", async () => {
    const { client } = await createTestClient();
    const counter = createRenderCounter();
    const { result } = renderHook(
      () => {
        counter.hit("s");
        return useSelector((s) => ({ online: s.network.isOnline }));
      },
      { wrapper: wrapper(client) }
    );
    expect(result.current).toEqual({ online: true });
    const renders = counter.counts.s;
    // Same state: no new render (the snapshot is cached per state).
    await act(async () => {});
    expect(counter.counts.s).toBe(renders);
    await act(() => client.entity("user", "u1").follow(alice, "v1"));
    // A new state: one more render (a new object, no isEqual).
    expect(counter.counts.s).toBe(renders + 1);
    // The console guard fails the test on "getSnapshot should be cached".
  });

  it("keeps the rendered reference when the parent re-renders with a new inline selector", async () => {
    const { client } = await createTestClient();
    const { result, rerender } = renderHook(
      () =>
        useSelector(
          (s) => ({ online: s.network.isOnline, n: s.unreachedCommits.length }),
          shallowEqual
        ),
      { wrapper: wrapper(client) }
    );
    const first = result.current;
    rerender();
    expect(result.current).toBe(first);
    rerender();
    expect(result.current).toBe(first);
    // Also after a state change that leaves the selection equal.
    await act(() => client.entity("user", "u1").follow(alice, "v1"));
    rerender();
    expect(result.current).toBe(first);
  });

  it("does not re-render for an equal selection of an inline selector", async () => {
    const { client } = await createTestClient();
    const counter = createRenderCounter();
    const { result } = renderHook(
      () => {
        counter.hit("s");
        return useSelector(
          (s) => ({
            online: s.network.isOnline,
            users: Object.keys(s.entities.user).length,
          }),
          shallowEqual
        );
      },
      { wrapper: wrapper(client) }
    );
    const first = result.current;
    expect(first).toEqual({ online: true, users: 0 });
    await act(() => client.entity("memo", "m1").follow(memo, "v1"));
    expect(result.current).toBe(first);
    expect(counter.counts.s).toBe(1);

    await act(() => client.offline());
    expect(result.current).toEqual({ online: false, users: 0 });
    expect(counter.counts.s).toBe(2);
  });
});

describe("useSession", () => {
  it("follows the session", async () => {
    const { client } = await createTestClient();
    const { result } = renderHook(() => useSession(), {
      wrapper: wrapper(client),
    });
    expect(result.current).toBeNull();
    const session = {
      id: "s1",
      entityName: "user",
      userId: "u1",
      expiredAt: "2100-01-01T00:00:00.000Z",
    };
    await act(() =>
      client.setSession({ session: session as any, user: alice } as any)
    );
    expect(result.current).toEqual(session);
    await act(() => client.unsetSession());
    expect(result.current).toBeNull();
  });
});

describe("useSyncStatus", () => {
  it("counts pending commits and in-flight requests", async () => {
    const { client, pending } = await createTestClient({ manual: true });
    await client.entity("user", "u1").follow(alice, "v1");
    await client.entity("user", "u2").follow(bob, "v1");
    const { result } = renderHook(
      () => ({
        all: useSyncStatus(),
        users: useSyncStatus("user"),
        u1: useSyncStatus("user", "u1"),
        u2: useSyncStatus("user", "u2"),
        memos: useSyncStatus("memo"),
      }),
      { wrapper: wrapper(client) }
    );
    expect(result.current.all).toEqual({
      pendingCommits: 0,
      unreachedCommits: 0,
      requests: 0,
      isSyncing: false,
      isOnline: true,
      error: undefined,
      errorKind: undefined,
      pushSucceeded: false,
      mustNotRecommit: false,
    });
    const memos = result.current.memos;

    let pushed!: Promise<void>;
    await act(async () => {
      void client.entity("user", "u1").commit({ $set: { name: "A2" } });
      void client.entity("user", "u1").commit({ $set: { name: "A3" } });
      pushed = client.entity("user", "u1").push();
    });
    expect(result.current.u1.pendingCommits).toBe(2);
    expect(result.current.u2.pendingCommits).toBe(0);
    expect(result.current.users.pendingCommits).toBe(2);
    expect(result.current.all.requests).toBe(1);
    expect(result.current.all.isSyncing).toBe(true);
    // Unchanged selection: same object.
    expect(result.current.memos).not.toBe(memos); // requests changed
    expect(result.current.memos.pendingCommits).toBe(0);

    await act(async () => {
      const call = pending.shift()!;
      call.reject(
        Object.assign(new Error("offline"), {
          type: "NetworkFailed",
          at: "local",
        })
      );
      await pushed;
    });
    expect(result.current.u1.pendingCommits).toBe(2);
    expect(result.current.all.requests).toBe(0);
    expect(result.current.all.errorKind).toBe("other");
    expect(result.current.all.pushSucceeded).toBe(false);
    expect(result.current.all.error?.message).toMatch(/offline/);
  });

  it("accepts a null id (no entity: nothing counted) and requires an entity name with an id", async () => {
    const { client } = await createTestClient();
    await client.entity("user", "u1").follow(alice, "v1");
    await client.entity("memo", "u1").follow({ id: "u1", body: "" }, "v1");
    await client.entity("user", "u1").commit({ $set: { name: "A2" } });
    await client.entity("memo", "u1").commit({ $set: { body: "b" } });
    const { result } = renderHook(
      () => ({
        none: useSyncStatus("user", null),
        u1: useSyncStatus("user", "u1"),
      }),
      { wrapper: wrapper(client) }
    );
    expect(result.current.none.pendingCommits).toBe(0);
    expect(result.current.u1.pendingCommits).toBe(1);

    const generic = (id: string) =>
      // An id without an entity name would match that id under every
      // entity name: rejected (a type error with createPhenylHooks).
      (useSyncStatus as (name?: string, id?: string) => unknown)(undefined, id);
    expect(() =>
      renderHook(() => generic("u1"), { wrapper: wrapper(client) })
    ).toThrow(/entity name/);
    consoleMessages.length = 0;
  });

  it("classifies the errors by the prefixes of @phenyl/client", () => {
    expect(syncErrorKind(undefined)).toBeUndefined();
    const kind = (prefix: string) => syncErrorKind({ message: `${prefix}x` });
    expect(kind(FOLLOW_UP_PULL_ERROR_PREFIX)).toBe("followUpPull");
    // A follow-up pull that timed out is still a follow-up pull error.
    expect(
      kind(FOLLOW_UP_PULL_ERROR_PREFIX + REQUEST_TIMEOUT_ERROR_PREFIX)
    ).toBe("followUpPull");
    expect(kind(PUSH_RESULT_WRITE_UNKNOWN_ERROR_PREFIX)).toBe(
      "pushResultWriteUnknown"
    );
    expect(kind(PUSH_RESULT_UNKNOWN_ERROR_PREFIX)).toBe("pushResultUnknown");
    expect(kind(DELETE_RESULT_UNKNOWN_ERROR_PREFIX)).toBe(
      "deleteResultUnknown"
    );
    expect(kind(REQUEST_TIMEOUT_ERROR_PREFIX)).toBe("timeout");
    expect(syncErrorKind({ message: "Network failed" })).toBe("other");
  });

  it("reports a timed-out push as must-not-recommit", async () => {
    const { transport } = createTransport({ manual: true });
    const client = createClient<TestTypeMap>({
      transport,
      requestTimeoutMs: 10,
    });
    await client.useEntities(["user"]);
    await client.entity("user", "u1").follow(alice, "v1");
    const { result } = renderHook(() => useSyncStatus("user", "u1"), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      void client.entity("user", "u1").commit({ $set: { name: "A2" } });
      await client.entity("user", "u1").push();
    });
    expect(result.current.errorKind).toBe("pushResultUnknown");
    expect(result.current.pushSucceeded).toBe(false);
    expect(result.current.mustNotRecommit).toBe(true);
    expect(result.current.pendingCommits).toBe(1);
  });
});

describe("StrictMode", () => {
  it("double rendering keeps cached snapshots and subscriptions", async () => {
    const { client } = await createTestClient();
    await client.entity("user", "u1").follow(alice, "v1");
    const { result } = renderHook(
      () => ({
        user: useEntity("user", "u1"),
        list: useEntities("user", ["u1"]),
        status: useSyncStatus("user", "u1"),
        session: useSession(),
      }),
      strict(client)
    );
    const first = result.current;
    await act(() => client.entity("memo", "m1").follow(memo, "v1"));
    expect(result.current.user).toBe(first.user);
    expect(result.current.list).toBe(first.list);
    expect(result.current.status).toBe(first.status);

    // The subscriptions survived the simulated unmount / remount.
    await act(async () => {
      void client.entity("user", "u1").commit({ $set: { name: "A2" } });
    });
    expect(result.current.user.data?.name).toBe("A2");
    expect(result.current.list[0]?.name).toBe("A2");
    expect(result.current.status.pendingCommits).toBe(1);
  });
});
