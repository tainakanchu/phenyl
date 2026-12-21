/**
 * Smoke tests of `SyncEngine` without Redux: the LocalState is a plain
 * variable updated by the writer. The sync rules themselves are covered by the
 * tests of `@phenylene/redux`, which drive the same engine through its adapter.
 */
import { describe, it, expect } from "vitest";
import { GeneralUpdateOperation, update } from "sp2";
import {
  isFollowUpPullError,
  SyncEngine,
  SyncTransport,
  SyncWriter,
} from "../src";

type Write =
  { type: "apply"; ops: GeneralUpdateOperation[] } | { type: "reset" };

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

/**
 * Writer exceptions (e.g. a Redux store subscriber that throws: Redux's
 * `dispatch` throws it after the reducer has run). A write that threw after
 * applying ("applied") is not a failure of the operation: the operation goes
 * on, nothing is recorded in `state.error`, and the operation's promise
 * rejects with the same exception once it has finished. A write that threw
 * before applying ("not applied") makes the operation fail.
 */
describe("SyncEngine: writer exceptions", () => {
  type Arm = {
    /**
     * after: applies the ops, then throws (a Redux subscriber).
     * before: throws without changing the state (a reducer).
     * other: changes the state with another write, then throws without
     * applying the ops (a Redux middleware downstream of the engine that
     * dispatches another action, then throws before passing the write on).
     */
    mode: "after" | "before" | "other";
    when: (ops: GeneralUpdateOperation[]) => boolean;
    error: unknown;
  };
  const addsTag = (ops: GeneralUpdateOperation[]) =>
    ops.some((op: any) => op.$push && "network.requests" in op.$push);
  const removesTag = (ops: GeneralUpdateOperation[]) =>
    ops.some((op: any) => op.$set && "network.requests" in op.$set);

  function createThrowingEnv(transport: Partial<SyncTransport<any>> = {}) {
    let state: any = initialState();
    const armed: Arm[] = [];
    const sent: { method: string; payload: any }[] = [];
    const writer: SyncWriter<void> = {
      apply(ops) {
        const i = armed.findIndex((a) => a.when(ops));
        const arm = i >= 0 ? armed.splice(i, 1)[0] : undefined;
        if (arm?.mode === "before") throw arm.error;
        if (arm?.mode === "other") {
          state = update(state, { $set: { "network.isOnline": false } });
          throw arm.error;
        }
        state = update(state, ...ops);
        if (arm?.mode === "after") throw arm.error;
      },
      reset() {
        state = initialState();
      },
    };
    const okPush = async (command: any) => {
      sent.push({ method: "push", payload: command });
      return {
        ok: 1,
        hasEntity: 0,
        operations: [],
        versionId: `v${sent.length + 1}`,
        prevVersionId: command.versionId,
      } as any;
    };
    const engine = new SyncEngine<any, void>({
      getState: () => state,
      transport: {
        push: okPush,
        delete: async (command: any) => {
          sent.push({ method: "delete", payload: command });
          return { ok: 1, n: 1 } as any;
        },
        login: async (command: any) => {
          sent.push({ method: "login", payload: command });
          return {
            ok: 1,
            session: { id: "s1", entityName: "user", userId: "u1" },
            user: { id: "u1", name: "u" },
            versionId: "uv1",
          } as any;
        },
        ...transport,
      } as SyncTransport<any>,
      writer,
    });
    const arm = (a: Arm) => armed.push(a);
    return { engine, arm, armed, sent, getState: () => state };
  }

  /** Collects the unhandled rejections until a macrotask has passed. */
  async function unhandledRejectionsDuring(run: () => Promise<void>) {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      await run();
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    return unhandled;
  }

  const op = { $inc: { n: 1 } };
  const followAndCommit = async (engine: SyncEngine<any, void>) => {
    await engine.follow({ entityName: "item", entity, versionId: "v1" });
    await engine.commit({ entityName: "item", id: "e1", operation: op });
  };
  const expectPushedAndConfirmed = (
    env: ReturnType<typeof createThrowingEnv>
  ) => {
    const info = env.getState().entities.item.e1;
    expect(info.commits).toEqual([]);
    expect(info.origin).toEqual({ id: "e1", n: 1 });
    expect(env.getState().network.requests).toEqual([]);
    expect(env.getState().error).toBeUndefined();
    expect(env.armed).toEqual([]);
  };

  it("push: the tag write throws after applying: the push still goes on and is confirmed; the push rejects with that error afterwards; no unhandled rejection", async () => {
    const env = createThrowingEnv();
    await followAndCommit(env.engine);
    const failure = new Error("subscriber failed");
    env.arm({ mode: "after", when: addsTag, error: failure });
    let rejection: unknown;
    const unhandled = await unhandledRejectionsDuring(async () => {
      await env.engine
        .push({ entityName: "item", id: "e1", until: -1 }, "t1", () => {})
        .catch((e) => (rejection = e));
    });
    expect(unhandled).toEqual([]);
    expect(rejection).toBe(failure);
    expect(env.sent.map((s) => s.method)).toEqual(["push"]);
    expectPushedAndConfirmed(env);
  });

  it("push: the tag write throws before applying: the push rejects with that error and sends nothing", async () => {
    const env = createThrowingEnv();
    await followAndCommit(env.engine);
    const failure = new Error("reducer failed");
    env.arm({ mode: "before", when: addsTag, error: failure });
    let rejection: unknown;
    const unhandled = await unhandledRejectionsDuring(async () => {
      await env.engine
        .push({ entityName: "item", id: "e1", until: -1 }, "t1", () => {})
        .catch((e) => (rejection = e));
    });
    expect(unhandled).toEqual([]);
    expect(rejection).toBe(failure);
    expect(env.sent).toEqual([]);
    expect(env.getState().entities.item.e1.commits).toHaveLength(1);
    expect(env.getState().network.requests).toEqual([]);
  });

  it("commitAndPush: the commit write throws after applying: pushed and confirmed, then rejects with that error", async () => {
    const env = createThrowingEnv();
    await env.engine.follow({ entityName: "item", entity, versionId: "v1" });
    const failure = new Error("subscriber failed");
    env.arm({ mode: "after", when: addsTag, error: failure });
    let rejection: unknown;
    const unhandled = await unhandledRejectionsDuring(async () => {
      await env.engine
        .commitAndPush({ entityName: "item", id: "e1", operation: op }, "t1")
        .catch((e) => (rejection = e));
    });
    expect(unhandled).toEqual([]);
    expect(rejection).toBe(failure);
    expect(env.sent.map((s) => s.method)).toEqual(["push"]);
    expectPushedAndConfirmed(env);
  });

  it("commitAndPush: the commit write throws before applying: rejects, nothing committed or sent", async () => {
    const env = createThrowingEnv();
    await env.engine.follow({ entityName: "item", entity, versionId: "v1" });
    const failure = new Error("reducer failed");
    env.arm({ mode: "before", when: addsTag, error: failure });
    let rejection: unknown;
    const unhandled = await unhandledRejectionsDuring(async () => {
      await env.engine
        .commitAndPush({ entityName: "item", id: "e1", operation: op }, "t1")
        .catch((e) => (rejection = e));
    });
    expect(unhandled).toEqual([]);
    expect(rejection).toBe(failure);
    expect(env.sent).toEqual([]);
    expect(env.getState().entities.item.e1.commits).toEqual([]);
    expect(env.getState().network.requests).toEqual([]);
  });

  it("repush: the tag write throws after applying: pushed and confirmed, then rejects with that error", async () => {
    const env = createThrowingEnv();
    await followAndCommit(env.engine);
    await env.engine.assignToState({
      $push: {
        unreachedCommits: { entityName: "item", id: "e1", commitCount: 1 },
      },
    });
    const failure = new Error("subscriber failed");
    env.arm({ mode: "after", when: addsTag, error: failure });
    let rejection: unknown;
    const unhandled = await unhandledRejectionsDuring(async () => {
      await env.engine.repush("t1").catch((e) => (rejection = e));
    });
    expect(unhandled).toEqual([]);
    expect(rejection).toBe(failure);
    expect(env.sent.map((s) => s.method)).toEqual(["push"]);
    expectPushedAndConfirmed(env);
    expect(env.getState().unreachedCommits).toEqual([]);
  });

  it("repush with two entries: writer exceptions after applying on the first entry (tag and result writes) do not stop the second; repush rejects with the first exception at the end", async () => {
    const env = createThrowingEnv();
    const other = { id: "e2", n: 0 };
    await followAndCommit(env.engine);
    await env.engine.follow({
      entityName: "item",
      entity: other,
      versionId: "v1",
    });
    await env.engine.commit({ entityName: "item", id: "e2", operation: op });
    await env.engine.assignToState(
      {
        $push: {
          unreachedCommits: { entityName: "item", id: "e1", commitCount: 1 },
        },
      },
      {
        $push: {
          unreachedCommits: { entityName: "item", id: "e2", commitCount: 1 },
        },
      }
    );
    const tagFailure = new Error("subscriber failed (tag)");
    const resultFailure = new Error("subscriber failed (result)");
    env.arm({ mode: "after", when: addsTag, error: tagFailure });
    env.arm({ mode: "after", when: removesTag, error: resultFailure });
    let rejection: unknown;
    const unhandled = await unhandledRejectionsDuring(async () => {
      await env.engine.repush("t1").catch((e) => (rejection = e));
    });
    expect(unhandled).toEqual([]);
    expect(rejection).toBe(tagFailure);
    expect(env.sent.map((s) => s.payload.id)).toEqual(["e1", "e2"]);
    expectPushedAndConfirmed(env);
    expect(env.getState().entities.item.e2.commits).toEqual([]);
    expect(env.getState().entities.item.e2.origin).toEqual({ id: "e2", n: 1 });
    expect(env.getState().unreachedCommits).toEqual([]);
  });

  it("repush with two entries: the first entry's tag write fails before applying: the second entry is still pushed; repush rejects with that error at the end", async () => {
    const env = createThrowingEnv();
    const other = { id: "e2", n: 0 };
    await followAndCommit(env.engine);
    await env.engine.follow({
      entityName: "item",
      entity: other,
      versionId: "v1",
    });
    await env.engine.commit({ entityName: "item", id: "e2", operation: op });
    await env.engine.assignToState(
      {
        $push: {
          unreachedCommits: { entityName: "item", id: "e1", commitCount: 1 },
        },
      },
      {
        $push: {
          unreachedCommits: { entityName: "item", id: "e2", commitCount: 1 },
        },
      }
    );
    const failure = new Error("reducer failed");
    env.arm({ mode: "before", when: addsTag, error: failure });
    let rejection: unknown;
    const unhandled = await unhandledRejectionsDuring(async () => {
      await env.engine.repush("t1").catch((e) => (rejection = e));
    });
    expect(unhandled).toEqual([]);
    expect(rejection).toBe(failure);
    expect(env.sent.map((s) => s.payload.id)).toEqual(["e2"]);
    // The first entry is kept for a later repush.
    expect(env.getState().unreachedCommits).toEqual([
      { entityName: "item", id: "e1", commitCount: 1 },
    ]);
    expect(env.getState().entities.item.e1.commits).toHaveLength(1);
    expect(env.getState().entities.item.e2.commits).toEqual([]);
    expect(env.getState().network.requests).toEqual([]);
  });

  it("delete: the tag write throws after applying: deleted and unfollowed, then rejects with that error", async () => {
    const env = createThrowingEnv();
    await env.engine.follow({ entityName: "item", entity, versionId: "v1" });
    const failure = new Error("subscriber failed");
    env.arm({ mode: "after", when: addsTag, error: failure });
    let rejection: unknown;
    const unhandled = await unhandledRejectionsDuring(async () => {
      await env.engine
        .delete({ entityName: "item", id: "e1" }, "t1")
        .catch((e) => (rejection = e));
    });
    expect(unhandled).toEqual([]);
    expect(rejection).toBe(failure);
    expect(env.sent.map((s) => s.method)).toEqual(["delete"]);
    expect(env.getState().entities.item.e1).toBeUndefined();
    expect(env.getState().network.requests).toEqual([]);
    expect(env.getState().error).toBeUndefined();
  });

  it("login: the tag write throws after applying: logged in, tag removed, then rejects with that error", async () => {
    const env = createThrowingEnv();
    const failure = new Error("subscriber failed");
    env.arm({ mode: "after", when: addsTag, error: failure });
    let rejection: unknown;
    const unhandled = await unhandledRejectionsDuring(async () => {
      await env.engine
        .login({ entityName: "user", credentials: {} } as any, "t1")
        .catch((e) => (rejection = e));
    });
    expect(unhandled).toEqual([]);
    expect(rejection).toBe(failure);
    expect(env.sent.map((s) => s.method)).toEqual(["login"]);
    expect(env.getState().session).toMatchObject({ id: "s1" });
    expect(env.getState().network.requests).toEqual([]);
    expect(env.getState().error).toBeUndefined();
  });

  it("pushAndCommit: the tag write throws after applying: pushed and committed, then rejects with that error", async () => {
    const env = createThrowingEnv();
    await env.engine.follow({ entityName: "item", entity, versionId: "v1" });
    const failure = new Error("subscriber failed");
    env.arm({ mode: "after", when: addsTag, error: failure });
    let rejection: unknown;
    const unhandled = await unhandledRejectionsDuring(async () => {
      await env.engine
        .pushAndCommit({ entityName: "item", id: "e1", operation: op }, "t1")
        .catch((e) => (rejection = e));
    });
    expect(unhandled).toEqual([]);
    expect(rejection).toBe(failure);
    expect(env.sent.map((s) => s.method)).toEqual(["push"]);
    expectPushedAndConfirmed(env);
  });

  it("push: the result write throws after applying: not recorded as a push failure; the push rejects with the same error", async () => {
    const env = createThrowingEnv();
    await followAndCommit(env.engine);
    const failure = new Error("subscriber failed");
    env.arm({ mode: "after", when: removesTag, error: failure });
    let rejection: unknown;
    const unhandled = await unhandledRejectionsDuring(async () => {
      await env.engine
        .push({ entityName: "item", id: "e1", until: -1 }, "t1", () => {})
        .catch((e) => (rejection = e));
    });
    expect(unhandled).toEqual([]);
    expect(rejection).toBe(failure);
    expectPushedAndConfirmed(env);
  });

  it("push (stale response, follow-up pull): the result write throws after applying: not recorded; rejects with the same error", async () => {
    const env = createThrowingEnv({
      push: async (command: any) => {
        env.sent.push({ method: "push", payload: command });
        // Another client's operation was applied first: stale for this push.
        return {
          ok: 1,
          hasEntity: 0,
          operations: [{ $inc: { n: 10 } }, ...command.operations],
          versionId: "v3",
          prevVersionId: "v1",
        } as any;
      },
      pull: async (query: any) => {
        env.sent.push({ method: "pull", payload: query });
        return {
          ok: 1,
          pulled: 1,
          operations: [{ $inc: { n: 10 } }, op],
          versionId: "v3",
          prevVersionId: "v1",
        } as any;
      },
    });
    await followAndCommit(env.engine);
    const failure = new Error("subscriber failed");
    env.arm({ mode: "after", when: removesTag, error: failure });
    let rejection: unknown;
    const unhandled = await unhandledRejectionsDuring(async () => {
      await env.engine
        .push({ entityName: "item", id: "e1", until: -1 }, "t1", () => {})
        .catch((e) => (rejection = e));
    });
    expect(unhandled).toEqual([]);
    expect(rejection).toBe(failure);
    const info = env.getState().entities.item.e1;
    expect(info.commits).toEqual([]);
    expect(env.getState().network.requests).toEqual([]);
    expect(env.getState().error).toBeUndefined();
  });

  it("push: the tag write is replaced by another write, then throws: not applied; the push rejects with that error and sends nothing", async () => {
    const env = createThrowingEnv();
    await followAndCommit(env.engine);
    const failure = new Error("middleware failed");
    env.arm({ mode: "other", when: addsTag, error: failure });
    let rejection: unknown;
    const unhandled = await unhandledRejectionsDuring(async () => {
      await env.engine
        .push({ entityName: "item", id: "e1", until: -1 }, "t1", () => {})
        .catch((e) => (rejection = e));
    });
    expect(env.armed).toEqual([]);
    expect(unhandled).toEqual([]);
    expect(rejection).toBe(failure);
    expect(env.sent).toEqual([]);
    expect(env.getState().entities.item.e1.commits).toHaveLength(1);
    expect(env.getState().network.requests).toEqual([]);
  });

  it("commitAndPush: the commit write is replaced by another write, then throws: not applied; rejects, nothing committed or sent", async () => {
    const env = createThrowingEnv();
    // An earlier local commit, which a push would send.
    await followAndCommit(env.engine);
    const failure = new Error("middleware failed");
    env.arm({ mode: "other", when: addsTag, error: failure });
    let rejection: unknown;
    const unhandled = await unhandledRejectionsDuring(async () => {
      await env.engine
        .commitAndPush({ entityName: "item", id: "e1", operation: op }, "t1")
        .catch((e) => (rejection = e));
    });
    expect(env.armed).toEqual([]);
    expect(unhandled).toEqual([]);
    expect(rejection).toBe(failure);
    expect(env.sent).toEqual([]);
    expect(env.getState().entities.item.e1.commits).toEqual([op]);
    expect(env.getState().network.requests).toEqual([]);
  });

  it("push: the result write is replaced by another write, then throws: not applied; recorded with the push tag, tag removed (no leaked tag)", async () => {
    const env = createThrowingEnv();
    await followAndCommit(env.engine);
    const failure = new Error("middleware failed");
    env.arm({ mode: "other", when: removesTag, error: failure });
    const unhandled = await unhandledRejectionsDuring(async () => {
      await env.engine.push(
        { entityName: "item", id: "e1", until: -1 },
        "t1",
        () => {}
      );
    });
    expect(env.armed).toEqual([]);
    expect(unhandled).toEqual([]);
    expect(env.sent.map((s) => s.method)).toEqual(["push"]);
    expect(env.getState().error).toMatchObject({
      message: "middleware failed",
      actionTag: "t1",
    });
    expect(env.getState().network.requests).toEqual([]);
    // Not applied: the commit is still local (and the error says so).
    expect(env.getState().entities.item.e1.commits).toHaveLength(1);
  });

  it("push: the result write throws before applying: recorded as before (error with the push tag, tag removed)", async () => {
    const env = createThrowingEnv();
    await followAndCommit(env.engine);
    const failure = new Error("reducer failed");
    env.arm({ mode: "before", when: removesTag, error: failure });
    await env.engine.push(
      { entityName: "item", id: "e1", until: -1 },
      "t1",
      () => {}
    );
    expect(env.getState().error).toMatchObject({
      message: "reducer failed",
      actionTag: "t1",
    });
    expect(env.getState().network.requests).toEqual([]);
    // Not applied: the commit is still local.
    expect(env.getState().entities.item.e1.commits).toHaveLength(1);
  });
});

/**
 * N4: in-memory bookkeeping of the engine stays bounded: the drop-pull
 * failure of a tag is forgotten once the operation of that tag has finished
 * with the entity (and on reset), and the confirmed-ids registry protects
 * the entities that have commits.
 */
describe("SyncEngine: bounded bookkeeping", () => {
  const op = { $inc: { n: 1 } };

  function createDroppingEnv() {
    let state: any = initialState();
    let dropNextResult = false;
    const removesTag = (ops: GeneralUpdateOperation[]) =>
      ops.some((o: any) => o.$set && "network.requests" in o.$set);
    const writer: SyncWriter<void> = {
      apply(ops) {
        if (dropNextResult && removesTag(ops)) {
          dropNextResult = false;
          throw new Error("result write did not land");
        }
        state = update(state, ...ops);
      },
      reset() {
        state = initialState();
      },
    };
    let version = 1;
    const engine = new SyncEngine<any, void>({
      getState: () => state,
      transport: {
        push: async () =>
          ({ hasEntity: 0, operations: [], versionId: `v${++version}` }) as any,
        pull: async () => {
          throw Object.assign(new Error("pull failed"), {
            type: "NetworkFailed",
          });
        },
      } as unknown as SyncTransport<any>,
      writer,
    });
    return {
      engine,
      getState: () => state,
      dropNextResult: () => {
        dropNextResult = true;
      },
    };
  }

  it("the drop-pull failure of a tag is forgotten once its operation has finished", async () => {
    const env = createDroppingEnv();
    await env.engine.follow({ entityName: "item", entity, versionId: "v1" });
    await env.engine.commit({ entityName: "item", id: "e1", operation: op });
    env.dropNextResult();
    await env.engine
      .push({ entityName: "item", id: "e1" }, "t1", () => undefined)
      .catch(() => undefined);
    expect(env.getState().entities.item.e1.commits).toEqual([op]);

    // The confirmed commit is dropped; its pull fails (recorded with t2).
    await env.engine.push(
      { entityName: "item", id: "e1" },
      "t2",
      () => undefined
    );
    expect(env.getState().entities.item.e1.commits).toEqual([]);
    expect(env.getState().error).toMatchObject({ actionTag: "t2" });
    expect((env.engine as any).dropPullFailures.size).toBe(0);
  });

  it("outcome: a push that only dropped confirmed commits (their pull failed) is confirmed with the follow-up error, not nothing", async () => {
    const env = createDroppingEnv();
    await env.engine.follow({ entityName: "item", entity, versionId: "v1" });
    await env.engine.commit({ entityName: "item", id: "e1", operation: op });
    env.dropNextResult();
    await env.engine
      .push({ entityName: "item", id: "e1" }, "t1", () => undefined)
      .catch(() => undefined);

    env.engine.trackOutcome("t2");
    await env.engine.push(
      { entityName: "item", id: "e1" },
      "t2",
      () => undefined
    );
    expect(env.getState().error).toMatchObject({ actionTag: "t2" });
    const outcome = env.engine.takeOutcome("t2");
    expect(outcome.status).toBe("confirmed");
    expect(isFollowUpPullError(outcome.followUpError)).toBe(true);
  });

  it("reset / logout forget the drop-pull failures", async () => {
    const env = createDroppingEnv();
    (env.engine as any).dropPullFailures.set("t", "item\u0000e1");
    env.engine.reset();
    expect((env.engine as any).dropPullFailures.size).toBe(0);
    (env.engine as any).dropPullFailures.set("t", "item\u0000e1");
    await env.engine.resetState();
    expect((env.engine as any).dropPullFailures.size).toBe(0);
  });

  it("the confirmed-ids registry protects the entities that have commits", async () => {
    const env = createDroppingEnv();
    const confirmed = (env.engine as any).confirmed;
    await env.engine.follow({ entityName: "item", entity, versionId: "v1" });
    const others = Array.from(
      { length: confirmed.maxEntities },
      (_, i) => `other\u0000${i}`
    );
    await env.engine.commit({ entityName: "item", id: "e1", operation: op });
    env.dropNextResult();
    await env.engine
      .push({ entityName: "item", id: "e1" }, "t1", () => undefined)
      .catch(() => undefined);
    expect(confirmed.of("item\u0000e1").size).toBe(1);
    for (const key of others) confirmed.add(key, [`id-${key}`], [op]);
    // e1 (with commits) was recorded first, but is kept; the oldest other
    // entity was forgotten instead.
    expect(confirmed.of("item\u0000e1").size).toBe(1);
    expect(confirmed.of(others[0]).size).toBe(0);
    expect(confirmed.of(others[others.length - 1]).size).toBe(1);
  });
});
