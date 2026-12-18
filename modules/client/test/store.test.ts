import { describe, it, expect } from "vitest";
import { createInitialState, createLocalStore, LocalStore } from "../src";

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
  store.apply([{ $set: { "entities.item": {} } }, followOp("a"), followOp("b")]);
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
          { $push: { unreachedCommits: { entityName: "item", id: "x", commitCount: 1 } } },
        ]);
        // The write is applied immediately, even during the notification.
        expect(count()).toBe(lastSeen.writer + 1);
      }
    });
    store.subscribe(() => {
      lastSeen.last = count();
    });
    store.apply([
      { $push: { unreachedCommits: { entityName: "item", id: "x", commitCount: 1 } } },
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

  it("a listener that throws does not leave the store in the notifying state", () => {
    const store = createLocalStore<any>();
    let fail = true;
    let calls = 0;
    store.subscribe(() => {
      calls++;
      if (fail) throw new Error("listener failed");
    });
    expect(() => store.apply([{ $set: { "network.isOnline": false } }])).toThrow(
      "listener failed"
    );
    fail = false;
    store.apply([{ $set: { "network.isOnline": true } }]);
    expect(calls).toBe(2);
  });
});
