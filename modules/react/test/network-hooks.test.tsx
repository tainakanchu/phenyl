import { describe, expect, it, vi } from "vitest";
import { useEffect } from "react";
import { act, render, renderHook } from "@testing-library/react";
import { isPushResultUnknownError } from "@phenylene/sync-client";
import {
  alice,
  createFrontEndClient,
  createTestClient,
  createTransport,
  hooks,
  strict,
  wrapper,
} from "./helpers";
import type { TestTypeMap } from "./helpers";

const { useQuery, useCommand, useEntity } = hooks;

type Deferred<T> = {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("useQuery", () => {
  it("runs after mount (not during render) and reports success", async () => {
    const { client } = await createTestClient();
    const d = deferred<string>();
    const fn = vi.fn(() => d.promise);
    const callsSeenByRender: number[] = [];
    const { result } = renderHook(
      () => {
        callsSeenByRender.push(fn.mock.calls.length);
        const query = useQuery(fn, []);
        callsSeenByRender.push(fn.mock.calls.length);
        return query;
      },
      { wrapper: wrapper(client) }
    );
    // The first render did not call fn; the effect after it did.
    expect(callsSeenByRender.slice(0, 2)).toEqual([0, 0]);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith(client);
    expect(result.current.status).toBe("loading");
    expect(result.current.isLoading).toBe(true);
    await act(async () => d.resolve("ok"));
    expect(result.current.status).toBe("success");
    expect(result.current.data).toBe("ok");
  });

  it("reports errors and refetches (keeping the last data)", async () => {
    const { client } = await createTestClient();
    let n = 0;
    const { result } = renderHook(
      () =>
        useQuery(async () => {
          n++;
          if (n === 2) throw new Error("failed");
          return n;
        }, []),
      { wrapper: wrapper(client) }
    );
    await act(async () => {});
    expect(result.current.data).toBe(1);
    const refetch = result.current.refetch;
    await act(() => result.current.refetch());
    expect(result.current.status).toBe("error");
    expect((result.current.error as Error).message).toBe("failed");
    expect(result.current.data).toBe(1);
    await act(() => result.current.refetch());
    expect(result.current.status).toBe("success");
    expect(result.current.data).toBe(3);
    expect(result.current.refetch).toBe(refetch);
  });

  it("ignores the results of runs superseded by a deps change", async () => {
    const { client } = await createTestClient();
    const runs = new Map<string, Deferred<string>>();
    const { result, rerender } = renderHook(
      ({ id }: { id: string }) =>
        useQuery(() => {
          const d = deferred<string>();
          runs.set(id, d);
          return d.promise;
        }, [id]),
      { wrapper: wrapper(client), initialProps: { id: "a" } }
    );
    rerender({ id: "b" });
    await act(async () => runs.get("b")!.resolve("B"));
    await act(async () => runs.get("a")!.resolve("A"));
    expect(result.current.data).toBe("B");
  });

  it("never shows the previous key's result after a deps change (per-render trace)", async () => {
    const { client } = await createTestClient();
    const runs = new Map<string, Deferred<string>>();
    const trace: [string, string, unknown, unknown][] = [];
    const { result, rerender } = renderHook(
      ({ id }: { id: string }) => {
        const q = useQuery(() => {
          const d = deferred<string>();
          runs.set(id, d);
          return d.promise;
        }, [id]);
        trace.push([id, q.status, q.data, q.error]);
        return q;
      },
      { wrapper: wrapper(client), initialProps: { id: "a" } }
    );
    await act(async () => runs.get("a")!.resolve("A"));
    expect(result.current.data).toBe("A");
    trace.length = 0;

    rerender({ id: "b" });
    // Every render for "b" is loading without a's data until b settles.
    expect(trace.length).toBeGreaterThan(0);
    for (const entry of trace) {
      expect(entry).toEqual(["b", "loading", undefined, undefined]);
    }
    trace.length = 0;
    await act(async () => runs.get("b")!.reject(new Error("b failed")));
    expect(trace).toEqual([["b", "error", undefined, new Error("b failed")]]);
    trace.length = 0;

    // An error of the previous key is not shown for the next one either.
    rerender({ id: "c" });
    expect(trace.length).toBeGreaterThan(0);
    for (const entry of trace) {
      expect(entry).toEqual(["c", "loading", undefined, undefined]);
    }
    await act(async () => runs.get("c")!.resolve("C"));
    expect(trace[trace.length - 1]).toEqual(["c", "success", "C", undefined]);
  });

  it("keeps the data of the same key during a refetch (per-render trace)", async () => {
    const { client } = await createTestClient();
    const ds: Deferred<number>[] = [];
    const trace: [string, unknown][] = [];
    const { result } = renderHook(
      () => {
        const q = useQuery(() => {
          const d = deferred<number>();
          ds.push(d);
          return d.promise;
        }, []);
        trace.push([q.status, q.data]);
        return q;
      },
      { wrapper: wrapper(client) }
    );
    await act(async () => ds[0].resolve(1));
    trace.length = 0;
    let refetched!: Promise<void>;
    act(() => {
      refetched = result.current.refetch();
    });
    for (const entry of trace) expect(entry).toEqual(["loading", 1]);
    await act(async () => {
      ds[1].resolve(2);
      await refetched;
    });
    expect(trace[trace.length - 1]).toEqual(["success", 2]);
  });

  it("is loading from the first render after being enabled (per-render trace)", async () => {
    const { client } = await createTestClient();
    const d = deferred<number>();
    const trace: [boolean, string][] = [];
    const { rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => {
        const q = useQuery(() => d.promise, [], { enabled });
        trace.push([enabled, q.status]);
        return q;
      },
      { wrapper: wrapper(client), initialProps: { enabled: false } }
    );
    expect(trace).toEqual([[false, "idle"]]);
    trace.length = 0;
    rerender({ enabled: true });
    expect(trace.length).toBeGreaterThan(0);
    for (const entry of trace) expect(entry).toEqual([true, "loading"]);
    await act(async () => d.resolve(1));
  });

  it("does not run while disabled", async () => {
    const { client } = await createTestClient();
    const fn = vi.fn(async () => 1);
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useQuery(fn, [], { enabled }),
      { wrapper: wrapper(client), initialProps: { enabled: false } }
    );
    expect(result.current.status).toBe("idle");
    expect(fn).not.toHaveBeenCalled();
    rerender({ enabled: true });
    await act(async () => {});
    expect(fn).toHaveBeenCalledTimes(1);
    expect(result.current.data).toBe(1);
  });

  it("goes back to idle when disabled during a run", async () => {
    const { client } = await createTestClient();
    const d = deferred<number>();
    let renders = 0;
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => {
        renders++;
        return useQuery(() => d.promise, [], { enabled });
      },
      { wrapper: wrapper(client), initialProps: { enabled: true } }
    );
    expect(result.current.status).toBe("loading");
    rerender({ enabled: false });
    expect(result.current.status).toBe("idle");
    const rendersWhenDisabled = renders;
    await act(async () => d.resolve(1));
    expect(result.current.status).toBe("idle");
    expect(result.current.data).toBeUndefined();
    // The ignored result is not even stored (no render).
    expect(renders).toBe(rendersWhenDisabled);
  });

  it("under StrictMode runs twice on mount and keeps the second result", async () => {
    const { client } = await createTestClient();
    const runs: Deferred<number>[] = [];
    const { result } = renderHook(
      () =>
        useQuery(() => {
          const d = deferred<number>();
          runs.push(d);
          return d.promise;
        }, []),
      strict(client)
    );
    expect(runs).toHaveLength(2);
    await act(async () => runs[1].resolve(2));
    await act(async () => runs[0].resolve(1));
    expect(result.current.data).toBe(2);
  });

  it("ignores a result that arrives after unmount", async () => {
    const { client } = await createTestClient();
    const d = deferred<number>();
    let renders = 0;
    const { result, unmount } = renderHook(
      () => {
        renders++;
        return useQuery(() => d.promise, []);
      },
      { wrapper: wrapper(client) }
    );
    const refetch = result.current.refetch;
    expect(result.current.status).toBe("loading");
    unmount();
    const rendersAtUnmount = renders;
    await act(async () => d.resolve(1));
    // No render after unmount, no React warning (console guard), and a
    // refetch after unmount settles without throwing. (Whether the run is
    // invalidated on unmount is not observable here: React drops updates of
    // unmounted components. The invalidation itself is covered by "goes back
    // to idle when disabled during a run".)
    await act(() => refetch());
    expect(renders).toBe(rendersAtUnmount);
    expect(result.current.status).toBe("loading");
  });

  it("is separate from the local subscription: fetch with useQuery, read with useEntity", async () => {
    const { client } = await createTestClient();
    const { result } = renderHook(
      () => {
        const query = useQuery(
          (c) => c.entity("user", "u1").follow(alice, "v1"),
          []
        );
        const user = useEntity("user", "u1");
        return { query, user };
      },
      { wrapper: wrapper(client) }
    );
    await act(async () => {});
    expect(result.current.query.status).toBe("success");
    expect(result.current.user.data).toEqual(alice);
  });
});

describe("useCommand", () => {
  it("runs on demand, tracks the latest call and never rejects", async () => {
    const { client } = await createTestClient();
    const fn = vi.fn(async (_c: unknown, x: number) => {
      if (x < 0) throw new Error("negative");
      return x * 2;
    });
    const { result, rerender } = renderHook(() => useCommand(fn), {
      wrapper: wrapper(client),
    });
    expect(fn).not.toHaveBeenCalled();
    const [run, state] = result.current;
    expect(state.status).toBe("idle");

    let r: unknown;
    await act(async () => {
      r = await run(2);
    });
    expect(r).toEqual({ ok: true, data: 4 });
    expect(result.current[1].status).toBe("success");
    expect(result.current[1].data).toBe(4);
    expect(fn).toHaveBeenCalledWith(client, 2);

    await act(async () => {
      r = await run(-1);
    });
    expect(r).toEqual({ ok: false, error: new Error("negative") });
    expect(result.current[1].status).toBe("error");

    act(() => result.current[1].reset());
    expect(result.current[1].status).toBe("idle");
    rerender();
    expect(result.current[0]).toBe(run);
  });

  it("only the latest call updates the state", async () => {
    const { client } = await createTestClient();
    const ds: Deferred<string>[] = [];
    const { result } = renderHook(
      () =>
        useCommand(() => {
          const d = deferred<string>();
          ds.push(d);
          return d.promise;
        }),
      { wrapper: wrapper(client) }
    );
    let first!: Promise<unknown>;
    let second!: Promise<unknown>;
    act(() => {
      first = result.current[0]();
      second = result.current[0]();
    });
    expect(result.current[1].isRunning).toBe(true);
    await act(async () => ds[1].resolve("second"));
    await act(async () => ds[0].resolve("first"));
    expect(result.current[1].data).toBe("second");
    expect(await first).toEqual({ ok: true, data: "first" });
    expect(await second).toEqual({ ok: true, data: "second" });
  });

  it("tracks a call made by a child's mount effect (before the owner's effects ran)", async () => {
    const { client } = await createTestClient();
    const d = deferred<string>();
    const statuses: string[] = [];
    function Child({ run }: { run: () => Promise<unknown> }) {
      useEffect(() => {
        void run();
      }, [run]);
      return null;
    }
    function Parent() {
      const [run, state] = useCommand(() => d.promise);
      statuses.push(state.status);
      return <Child run={run} />;
    }
    const Wrapper = wrapper(client);
    render(
      <Wrapper>
        <Parent />
      </Wrapper>
    );
    expect(statuses[statuses.length - 1]).toBe("running");
    await act(async () => d.resolve("done"));
    expect(statuses[statuses.length - 1]).toBe("success");
  });

  it("a call settling after unmount resolves and reports nothing", async () => {
    const { client } = await createTestClient();
    const d = deferred<string>();
    const { result, unmount } = renderHook(() => useCommand(() => d.promise), {
      wrapper: wrapper(client),
    });
    let pending!: Promise<unknown>;
    act(() => {
      pending = result.current[0]();
    });
    unmount();
    await act(async () => d.resolve("late"));
    expect(await pending).toEqual({ ok: true, data: "late" });
    // The console guard (test/setup.ts) fails the test on any React warning.
  });

  it("pushes through the client", async () => {
    const { client } = await createTestClient();
    await client.entity("user", "u1").follow(alice, "v1");
    const { result } = renderHook(
      () => ({
        user: useEntity("user", "u1"),
        push: useCommand((c) => c.entity("user", "u1").push()),
      }),
      { wrapper: wrapper(client) }
    );
    await act(async () => {
      void result.current.user.commit({ $set: { name: "A2" } });
    });
    expect(result.current.user.hasPendingCommits).toBe(true);
    await act(async () => {
      await result.current.push[0]();
    });
    expect(result.current.user.hasPendingCommits).toBe(false);
    expect(result.current.push[1].status).toBe("success");
  });

  it("reports success for a failed push: the client records push failures in state.error (pinned)", async () => {
    const { client, pending } = await createTestClient({ manual: true });
    const follow = client.entity("user", "u1").follow(alice, "v1");
    await follow;
    const { result } = renderHook(
      () => ({
        status: hooks.useSyncStatus("user", "u1"),
        push: useCommand((c) => c.entity("user", "u1").push()),
      }),
      { wrapper: wrapper(client) }
    );
    await act(() =>
      client.entity("user", "u1").commit({ $set: { name: "A2" } })
    );
    let r: unknown;
    await act(async () => {
      const running = result.current.push[0]();
      await new Promise((resolve) => setTimeout(resolve, 0));
      const push = pending.find((p) => p.method === "push")!;
      push.reject(new Error("server rejected the push"));
      r = await running;
    });
    // The push promise resolved: useCommand cannot tell that it failed.
    expect(r).toEqual({ ok: true, data: undefined });
    expect(result.current.push[1].status).toBe("success");
    // The failure is in the LocalState (commits kept, state.error set).
    expect(result.current.status.pendingCommits).toBe(1);
    expect(result.current.status.error).toBeDefined();
    expect(result.current.status.errorKind).toBe("other");
  });
});

describe("useCommand reset", () => {
  it("a call running at reset() does not update the state", async () => {
    const { client } = await createTestClient();
    const d = deferred<string>();
    const { result } = renderHook(() => useCommand(() => d.promise), {
      wrapper: wrapper(client),
    });
    let pending!: Promise<unknown>;
    act(() => {
      pending = result.current[0]();
    });
    expect(result.current[1].status).toBe("running");
    act(() => result.current[1].reset());
    expect(result.current[1].status).toBe("idle");
    await act(async () => d.resolve("late"));
    expect(await pending).toEqual({ ok: true, data: "late" });
    expect(result.current[1].status).toBe("idle");
    expect(result.current[1].data).toBeUndefined();
  });
});

describe("usePush / useDelete", () => {
  const { usePush, useDelete } = hooks;

  it("usePush: confirmed", async () => {
    const { client } = await createTestClient();
    await client.entity("user", "u1").follow(alice, "v1");
    await client.entity("user", "u1").commit({ $set: { name: "A2" } });
    const { result } = renderHook(() => usePush("user", "u1"), {
      wrapper: wrapper(client),
    });
    expect(result.current[1].status).toBe("idle");
    let r: any;
    await act(async () => {
      r = await result.current[0]();
    });
    expect(r).toMatchObject({ ok: true, data: { status: "confirmed" } });
    expect(result.current[1].status).toBe("confirmed");
    expect(result.current[1].outcome).toMatchObject({ status: "confirmed" });
    expect(result.current[1].error).toBeUndefined();
  });

  it("usePush: a failed push is reported as failed (not success)", async () => {
    const { client, pending } = await createTestClient({ manual: true });
    await client.entity("user", "u1").follow(alice, "v1");
    await client.entity("user", "u1").commit({ $set: { name: "A2" } });
    const { result } = renderHook(() => usePush("user", "u1"), {
      wrapper: wrapper(client),
    });
    let r: any;
    await act(async () => {
      const running = result.current[0]();
      await new Promise((resolve) => setTimeout(resolve, 0));
      pending.find((p) => p.method === "push")!.reject(new Error("rejected"));
      r = await running;
    });
    expect(r.data.status).toBe("failed");
    expect(result.current[1].status).toBe("failed");
    expect((result.current[1].error as Error).message).toBe("rejected");
  });

  it("usePush: a push that times out is unknown", async () => {
    const { transport } = createTransport({ manual: true });
    const client = createFrontEndClient<TestTypeMap>({
      transport,
      requestTimeoutMs: 5,
    });
    await client.useEntities(["user", "memo"]);
    await client.entity("user", "u1").follow(alice, "v1");
    await client.entity("user", "u1").commit({ $set: { name: "A2" } });
    const { result } = renderHook(() => usePush("user", "u1"), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await result.current[0]();
    });
    expect(result.current[1].status).toBe("unknown");
    expect(isPushResultUnknownError(result.current[1].error)).toBe(true);
  });

  it("usePush: nothing to push", async () => {
    const { client } = await createTestClient();
    await client.entity("user", "u1").follow(alice, "v1");
    const { result } = renderHook(() => usePush("user", "u1"), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await result.current[0]();
    });
    expect(result.current[1].status).toBe("nothing");
  });

  it("usePush: an entity that was never followed is an error (the call rejected)", async () => {
    const { client } = await createTestClient();
    const { result } = renderHook(() => usePush("user", "nobody"), {
      wrapper: wrapper(client),
    });
    let r: any;
    await act(async () => {
      r = await result.current[0]();
    });
    expect(r.ok).toBe(false);
    expect(result.current[1].status).toBe("error");
    expect(result.current[1].outcome).toBeUndefined();
  });

  it("usePush: a client without pushWithOutcome is an error", async () => {
    const { client } = await createTestClient();
    const minimal = {
      getState: client.getState,
      subscribe: client.subscribe,
      entity: client.entity.bind(client),
    };
    const { result } = renderHook(() => usePush("user", "u1"), {
      wrapper: wrapper(minimal as any),
    });
    let r: any;
    await act(async () => {
      r = await result.current[0]();
    });
    expect(r.ok).toBe(false);
    expect(String(r.error)).toMatch(/pushWithOutcome/);
  });

  it("usePush: the state is keyed by the entity (a call for the previous id is not shown)", async () => {
    const { client, pending } = await createTestClient({ manual: true });
    await client.entity("user", "u1").follow(alice, "v1");
    await client.entity("user", "u2").follow({ id: "u2", name: "Bob" }, "v1");
    await client.entity("user", "u1").commit({ $set: { name: "A2" } });
    const { result, rerender } = renderHook(
      ({ id }: { id: string }) => usePush("user", id),
      { wrapper: wrapper(client), initialProps: { id: "u1" } }
    );
    let first!: Promise<any>;
    act(() => {
      first = result.current[0]();
    });
    expect(result.current[1].status).toBe("running");
    rerender({ id: "u2" });
    expect(result.current[1].status).toBe("idle");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      const push = pending.find((p) => p.method === "push")!;
      push.resolve({
        n: 1,
        hasEntity: 0,
        operations: push.command.operations,
        versionId: "v2",
      });
      await first;
    });
    expect((await first).data.status).toBe("confirmed");
    // The u1 outcome is not shown for u2.
    expect(result.current[1].status).toBe("idle");
    expect(result.current[1].outcome).toBeUndefined();
    await act(async () => {
      await result.current[0]();
    });
    expect(result.current[1].status).toBe("nothing");
    rerender({ id: "u1" });
    expect(result.current[1].status).toBe("idle");
  });

  it("useDelete: confirmed", async () => {
    const { client } = await createTestClient();
    await client.entity("user", "u1").follow(alice, "v1");
    const { result } = renderHook(() => useDelete("user", "u1"), {
      wrapper: wrapper(client),
    });
    await act(async () => {
      await result.current[0]();
    });
    expect(result.current[1].status).toBe("confirmed");
    expect(client.entity("user", "u1").info()).toBeUndefined();
  });
});

describe("useResolveUnknown", () => {
  const { usePush, useResolveUnknown, useSyncStatus } = hooks;

  it('unblocks an entity whose push result is unknown ("retry"): the error is cleared, the commits are kept', async () => {
    const { transport } = createTransport({ manual: true });
    const client = createFrontEndClient<TestTypeMap>({
      transport,
      requestTimeoutMs: 5,
    });
    await client.useEntities(["user", "memo"]);
    await client.entity("user", "u1").follow(alice, "v1");
    await client.entity("user", "u1").commit({ $set: { name: "A2" } });
    const { result } = renderHook(
      () => ({
        push: usePush("user", "u1"),
        resolve: useResolveUnknown("user", "u1"),
        status: useSyncStatus("user", "u1"),
      }),
      { wrapper: wrapper(client) }
    );
    await act(async () => {
      await result.current.push[0]();
    });
    expect(result.current.status.errorKind).toBe("pushResultUnknown");
    let r: any;
    await act(async () => {
      r = await result.current.resolve[0]("retry");
    });
    expect(r).toEqual({ ok: true, data: undefined });
    expect(result.current.resolve[1].status).toBe("success");
    expect(result.current.status.error).toBeUndefined();
    expect(result.current.status.pendingCommits).toBe(1);
  });

  it("the state is keyed by the entity: idle after the entity changes", async () => {
    const { client } = await createTestClient();
    await client.entity("user", "u1").follow(alice, "v1");
    const { result, rerender } = renderHook(
      ({ id }: { id: string }) => useResolveUnknown("user", id),
      { wrapper: wrapper(client), initialProps: { id: "u1" } }
    );
    await act(async () => {
      await result.current[0]("retry");
    });
    expect(result.current[1].status).toBe("success");
    rerender({ id: "u2" });
    expect(result.current[1].status).toBe("idle");
  });

  it("a client without resolveUnknown is an error", async () => {
    const { client } = await createTestClient();
    const minimal = {
      getState: client.getState,
      subscribe: client.subscribe,
      entity: client.entity.bind(client),
    };
    const { result } = renderHook(() => useResolveUnknown("user", "u1"), {
      wrapper: wrapper(minimal as any),
    });
    let r: any;
    await act(async () => {
      r = await result.current[0]("retry");
    });
    expect(r.ok).toBe(false);
    expect(result.current[1].status).toBe("error");
  });
});
