import { describe, it, expect, vi } from "vitest";
import {
  createInitialState,
  createLocalStore,
  LocalStore,
  reportListenerErrorToHost,
  rethrowListenerError,
} from "../src";
import { preserveReferences } from "../src/store";

const followOp = (id: string, n = 0) => ({
  $set: {
    [`entities.item.${id}`]: {
      origin: { id, n },
      versionId: "v1",
      commits: [],
      head: null,
    },
  },
});

function storeWithTwoEntities(): LocalStore<any> {
  const store = createLocalStore<any>();
  store.apply([
    { $set: { "entities.item": {} } },
    followOp("a"),
    followOp("b"),
  ]);
  return store;
}

describe("createLocalStore", () => {
  it("starts from createInitialState() (or the given state)", () => {
    expect(createLocalStore<any>().getState()).toEqual(createInitialState());
    const initial = { ...createInitialState<any>(), session: null };
    expect(createLocalStore<any>(initial).getState()).toBe(initial);
  });

  it("writes synchronously: the state is updated before apply returns", () => {
    const store = createLocalStore<any>();
    const returned = store.apply([{ $set: { "network.isOnline": false } }]);
    expect(store.getState().network.isOnline).toBe(false);
    expect(returned).toBe(store.getState());
  });

  it("notifies listeners after the state is set", () => {
    const store = createLocalStore<any>();
    const seen: boolean[] = [];
    store.subscribe(() => seen.push(store.getState().network.isOnline));
    store.apply([{ $set: { "network.isOnline": false } }]);
    expect(seen).toEqual([false]);
  });

  it("keeps the same reference and does not notify for a write without operations", () => {
    const store = createLocalStore<any>();
    const before = store.getState();
    let calls = 0;
    store.subscribe(() => calls++);
    expect(store.apply([])).toBe(before);
    expect(store.getState()).toBe(before);
    expect(calls).toBe(0);
  });

  it("keeps the same reference and does not notify when the operations change nothing", () => {
    const store = storeWithTwoEntities();
    const before = store.getState();
    let calls = 0;
    store.subscribe(() => calls++);
    // $unset of a missing key: sp2 returns a new object with the same content.
    store.apply([{ $unset: { error: "" } }]);
    store.apply([{ $set: { "network.isOnline": true } }]);
    store.apply([followOp("a")]); // replaced by a deep-equal info
    expect(store.getState()).toBe(before);
    expect(calls).toBe(0);
    store.reset();
    expect(calls).toBe(1);
    const initial = store.getState();
    store.reset(); // already the initial state
    expect(store.getState()).toBe(initial);
    expect(calls).toBe(1);
  });

  it("structural sharing: untouched entities keep their references", () => {
    const store = storeWithTwoEntities();
    const before = store.getState();
    store.apply([{ $set: { "entities.item.a.origin.n": 1 } }]);
    const after = store.getState();
    expect(after).not.toBe(before);
    expect(after.entities.item.a).not.toBe(before.entities.item.a);
    expect(after.entities.item.b).toBe(before.entities.item.b);
    expect(after.network).toBe(before.network);
    expect(after.unreachedCommits).toBe(before.unreachedCommits);

    // Re-setting b with a deep-equal value next to a real change of a.
    store.apply([followOp("b"), { $set: { "entities.item.a.origin.n": 2 } }]);
    expect(store.getState().entities.item.b).toBe(before.entities.item.b);
  });

  it("re-entrant writes from a listener: every listener eventually sees the final state", () => {
    const store = createLocalStore<any>();
    const lastSeen: Record<string, number> = {};
    const count = () => store.getState().unreachedCommits.length;
    store.subscribe(() => {
      lastSeen.first = count();
    });
    store.subscribe(() => {
      lastSeen.writer = count();
      if (count() < 3) {
        store.apply([
          {
            $push: {
              unreachedCommits: { entityName: "item", id: "x", commitCount: 1 },
            },
          },
        ]);
        // The write is applied immediately, even during the notification.
        expect(count()).toBe(lastSeen.writer + 1);
      }
    });
    store.subscribe(() => {
      lastSeen.last = count();
    });
    store.apply([
      {
        $push: {
          unreachedCommits: { entityName: "item", id: "x", commitCount: 1 },
        },
      },
    ]);
    expect(count()).toBe(3);
    expect(lastSeen).toEqual({ first: 3, writer: 3, last: 3 });
  });

  it("a long terminating loop of re-entrant writes does not overflow the stack", () => {
    const store = createLocalStore<any>();
    const N = 20000;
    let calls = 0;
    store.subscribe(() => {
      calls++;
      if ((store.getState() as any).loop < N) {
        store.apply([{ $inc: { loop: 1 } }]);
      }
    });
    store.apply([{ $set: { loop: 1 } }]);
    expect((store.getState() as any).loop).toBe(N);
    expect(calls).toBe(N);
  });

  it("unsubscribing during a notification is safe", () => {
    const store = createLocalStore<any>();
    const calls: string[] = [];
    let unsubscribeB = () => {};
    const unsubscribeA = store.subscribe(() => {
      calls.push("a");
      unsubscribeA(); // itself
      unsubscribeB(); // a listener not yet called in this pass
    });
    unsubscribeB = store.subscribe(() => calls.push("b"));
    store.subscribe(() => calls.push("c"));
    store.apply([{ $set: { "network.isOnline": false } }]);
    store.apply([{ $set: { "network.isOnline": true } }]);
    expect(calls).toEqual(["a", "c", "c"]);
  });

  it("a listener that throws: the write returns normally, the other listeners run, the error is reported", () => {
    const errors: unknown[] = [];
    const store = createLocalStore<any>(undefined, {
      onListenerError: (e) => errors.push(e),
    });
    const failure = new Error("listener failed");
    let fail = true;
    let calls = 0;
    let after = 0;
    store.subscribe(() => {
      calls++;
      if (fail) throw failure;
    });
    store.subscribe(() => after++);
    const returned = store.apply([{ $set: { "network.isOnline": false } }]);
    expect(returned).toBe(store.getState());
    expect(store.getState().network.isOnline).toBe(false);
    expect(after).toBe(1);
    expect(errors).toEqual([failure]);
    expect(errors[0]).toBe(failure);

    // The store is not left in the notifying state.
    fail = false;
    store.apply([{ $set: { "network.isOnline": true } }]);
    expect(calls).toBe(2);
    expect(after).toBe(2);
    expect(errors).toHaveLength(1);
  });

  it("A writes re-entrantly, B throws: C is still called with the final state; errors are reported after the notification, in order", () => {
    const reported: { error: unknown; count: number; seenByC: number[] }[] = [];
    const seenByC: number[] = [];
    const count = () => store.getState().unreachedCommits.length;
    const store = createLocalStore<any>(undefined, {
      onListenerError: (error) =>
        reported.push({ error, count: count(), seenByC: [...seenByC] }),
    });
    const entry = { entityName: "item", id: "x", commitCount: 1 };
    store.subscribe(() => {
      if (count() < 2) store.apply([{ $push: { unreachedCommits: entry } }]); // A
    });
    store.subscribe(() => {
      throw new Error(`B failed at ${count()}`); // B
    });
    store.subscribe(() => seenByC.push(count())); // C
    const returned = store.apply([{ $push: { unreachedCommits: entry } }]);
    expect(count()).toBe(2);
    expect(returned).toBe(store.getState());
    // Pass 1 (A wrote during it) and pass 2 (final state).
    expect(seenByC).toEqual([2, 2]);
    expect(reported.map((r) => (r.error as Error).message)).toEqual([
      "B failed at 2",
      "B failed at 2",
    ]);
    // Reported once the notification has finished: C had seen the final state.
    expect(reported.map((r) => r.count)).toEqual([2, 2]);
    expect(reported.map((r) => r.seenByC)).toEqual([
      [2, 2],
      [2, 2],
    ]);
  });

  it("by default, a listener error goes to console.error (non-fatal), not to globalThis.reportError nor to the writer", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const reported: unknown[] = [];
    const tasks: (() => void)[] = [];
    // Present but unused: some hosts (jsdom / happy-dom under vitest) treat
    // reportError as an uncaught error.
    vi.stubGlobal("reportError", (e: unknown) => reported.push(e));
    vi.stubGlobal("queueMicrotask", (task: () => void) => tasks.push(task));
    try {
      const store = createLocalStore<any>();
      const failure = new Error("listener failed");
      store.subscribe(() => {
        throw failure;
      });
      expect(() =>
        store.apply([{ $set: { "network.isOnline": false } }])
      ).not.toThrow();
      expect(store.getState().network.isOnline).toBe(false);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy.mock.calls[0]).toContain(failure);
      expect(reported).toEqual([]);
      // Nothing is rethrown asynchronously (which would crash Node / React Native).
      expect(tasks).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
      errorSpy.mockRestore();
    }
  });

  it("reportListenerErrorToHost (opt-in) reports the listener error with globalThis.reportError, not to the console nor to the writer", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const reported: unknown[] = [];
    const tasks: (() => void)[] = [];
    vi.stubGlobal("reportError", (e: unknown) => reported.push(e));
    vi.stubGlobal("queueMicrotask", (task: () => void) => tasks.push(task));
    try {
      const store = createLocalStore<any>(undefined, {
        onListenerError: reportListenerErrorToHost,
      });
      const failure = new Error("listener failed");
      store.subscribe(() => {
        throw failure;
      });
      expect(() =>
        store.apply([{ $set: { "network.isOnline": false } }])
      ).not.toThrow();
      expect(store.getState().network.isOnline).toBe(false);
      expect(reported).toHaveLength(1);
      expect(reported[0]).toBe(failure);
      expect(errorSpy).not.toHaveBeenCalled();
      expect(tasks).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
      errorSpy.mockRestore();
    }
  });

  it("reportListenerErrorToHost without reportError falls back to console.error, never throwing", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("reportError", undefined);
    try {
      const failure = new Error("listener failed");
      expect(() => reportListenerErrorToHost(failure)).not.toThrow();
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy.mock.calls[0]).toContain(failure);
    } finally {
      vi.unstubAllGlobals();
      errorSpy.mockRestore();
    }
  });

  it("rethrowListenerError (opt-in) rethrows the listener error in a microtask, not to the writer", () => {
    const tasks: (() => void)[] = [];
    vi.stubGlobal("queueMicrotask", (task: () => void) => tasks.push(task));
    try {
      const store = createLocalStore<any>(undefined, {
        onListenerError: rethrowListenerError,
      });
      const failure = new Error("listener failed");
      store.subscribe(() => {
        throw failure;
      });
      expect(() =>
        store.apply([{ $set: { "network.isOnline": false } }])
      ).not.toThrow();
      expect(store.getState().network.isOnline).toBe(false);
      expect(tasks).toHaveLength(1);
      expect(tasks[0]).toThrow(failure);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rethrowListenerError without queueMicrotask falls back to a timer, never throwing to the writer", () => {
    const timers: (() => void)[] = [];
    vi.stubGlobal("queueMicrotask", undefined);
    vi.stubGlobal("setTimeout", (task: () => void) => timers.push(task));
    try {
      const failure = new Error("listener failed");
      expect(() => rethrowListenerError(failure)).not.toThrow();
      expect(timers).toHaveLength(1);
      expect(timers[0]).toThrow(failure);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("an exception of onListenerError itself does not reach the writer: both errors go to the default reporter, later errors are still reported", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const hostReported: unknown[] = [];
    vi.stubGlobal("reportError", (e: unknown) => hostReported.push(e));
    try {
      const handled: unknown[] = [];
      const handlerFailure = new Error("onListenerError failed");
      const store = createLocalStore<any>(undefined, {
        onListenerError: (e) => {
          handled.push(e);
          throw handlerFailure;
        },
      });
      const first = new Error("first listener failed");
      const second = new Error("second listener failed");
      let after = 0;
      store.subscribe(() => {
        throw first;
      });
      store.subscribe(() => {
        throw second;
      });
      store.subscribe(() => after++);
      expect(() =>
        store.apply([{ $set: { "network.isOnline": false } }])
      ).not.toThrow();
      expect(after).toBe(1);
      expect(store.getState().network.isOnline).toBe(false);
      // Every listener error still reaches onListenerError, in order.
      expect(handled).toEqual([first, second]);
      // Each listener error, and each failure of the handler, is reported
      // with console.error (the default reporter), not reportError.
      const reported = errorSpy.mock.calls.map((call) => call[call.length - 1]);
      expect(reported).toEqual([first, handlerFailure, second, handlerFailure]);
      expect(hostReported).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
      errorSpy.mockRestore();
    }
  });

  it("reset replaces the state with createInitialState(), not the initial argument", () => {
    const initial = { ...createInitialState<any>(), session: null };
    const store = createLocalStore<any>(initial);
    store.apply([{ $set: { "network.isOnline": false } }]);
    expect(store.reset()).toEqual(createInitialState());
    expect(store.getState()).toEqual(createInitialState());
  });
});

describe("preserveReferences", () => {
  it('keeps an own "__proto__" key as an own key (not the prototype)', () => {
    const prev = JSON.parse('{"a":{"__proto__":{"x":1}},"b":{"y":1}}');
    const next = JSON.parse('{"a":{"__proto__":{"x":2}},"b":{"y":1}}');
    const result: any = preserveReferences(prev, next);
    expect(result).not.toBe(prev);
    expect(result.b).toBe(prev.b);
    expect(Object.getPrototypeOf(result.a)).toBe(Object.prototype);
    expect(Object.keys(result.a)).toEqual(["__proto__"]);
    expect(Object.getOwnPropertyDescriptor(result.a, "__proto__")).toEqual({
      value: { x: 2 },
      enumerable: true,
      writable: true,
      configurable: true,
    });
    expect(result.a).toEqual(next.a);
    expect(JSON.stringify(result)).toBe(JSON.stringify(next));
  });

  it('returns prev when an own "__proto__" key is deep-equal', () => {
    const prev = JSON.parse('{"a":{"__proto__":{"x":1}}}');
    const next = JSON.parse('{"a":{"__proto__":{"x":1}}}');
    expect(preserveReferences(prev, next)).toBe(prev);
  });

  it("keeps a null prototype", () => {
    const prev = Object.assign(Object.create(null), { a: 1 });
    const next = Object.assign(Object.create(null), { a: 2 });
    const result = preserveReferences(prev, next);
    expect(Object.getPrototypeOf(result)).toBeNull();
    expect(result.a).toBe(2);
  });
});
