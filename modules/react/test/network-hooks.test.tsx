import { describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { alice, createTestClient, hooks, strict, wrapper } from "./helpers";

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
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) =>
        useQuery(() => d.promise, [], { enabled }),
      { wrapper: wrapper(client), initialProps: { enabled: true } }
    );
    expect(result.current.status).toBe("loading");
    rerender({ enabled: false });
    expect(result.current.status).toBe("idle");
    await act(async () => d.resolve(1));
    expect(result.current.status).toBe("idle");
    expect(result.current.data).toBeUndefined();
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
    const { unmount } = renderHook(() => useQuery(() => d.promise, []), {
      wrapper: wrapper(client),
    });
    unmount();
    await act(async () => d.resolve(1));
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
});
