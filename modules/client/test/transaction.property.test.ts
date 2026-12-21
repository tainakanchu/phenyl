/**
 * Property-based tests of local transactions (ADR-0020) interleaved with the
 * network: random sequences of transactions (synchronous, or async ones held
 * open across other events), plain commits, pushes in flight, pull
 * responses, deliveries in any order, logouts (in flight, then answered),
 * resets, unfollows and follows again, over the real in-memory server with
 * controlled delivery (`./sync-env`).
 *
 * Properties:
 * - a transaction is applied in exactly one write (one notification), and
 *   that write equals the same commits made one by one with `commit` on the
 *   state just before it (with the same operation ids);
 * - a transaction whose session (logout / reset) or touched lineage
 *   (follow again / unfollow) changed while it was open is never applied
 *   and rejects with the lineage abort; one whose lineage did not change is
 *   applied;
 * - at the end, once everything is delivered and pushed, each entity's
 *   local state equals the server's; and in runs where nothing dropped
 *   local commits (no logout / reset / unfollow / follow again), the
 *   server's counter is the sum of every committed `$inc` and its tags are
 *   every committed `$push` (no commit lost or applied twice; operation
 *   ids are not sent, so a double send would show).
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { GeneralUpdateOperation, update } from "sp2";
import {
  createClient,
  createLocalStore,
  isTransactionAbortedError,
  LocalStore,
} from "../src";
import { createSyncServer, ENTITY, flush, PendingCall } from "./sync-env";

type Op = { target: 0 | 1; operation: GeneralUpdateOperation };

type Command =
  | { kind: "tx"; ops: Op[]; async: boolean; allBeforeAwait: boolean }
  | { kind: "release" }
  | { kind: "commit"; op: Op }
  | { kind: "push"; target: 0 | 1 }
  | { kind: "pull"; target: 0 | 1 }
  | { kind: "deliver"; index: number }
  | { kind: "followAgain"; target: 0 | 1 }
  | { kind: "unfollow"; target: 0 | 1 }
  | { kind: "logout" }
  | { kind: "reset" };

const target = fc.constantFrom<0 | 1>(0, 1);
const op: fc.Arbitrary<Op> = fc.record({
  target,
  operation: fc.oneof(
    fc.integer({ min: 1, max: 5 }).map((k) => ({ $inc: { n: k } })),
    fc.constantFrom("a", "b", "c").map((t) => ({ $push: { tags: t } }))
  ),
});
/**
 * `flag` is switched between a number and an array by plain commits
 * (`toggle`), and a transaction may `$push` to it: valid when committed,
 * the push can become invalid by the time the transaction settles (sp2
 * throws on `$push` to a number). Only in runs without lineage changes,
 * where the local and server states cannot diverge.
 */
const flagPush: fc.Arbitrary<Op> = fc.record({
  target,
  operation: fc.constant({ $push: { flag: "p" } }),
});
const toggle: fc.Arbitrary<Command> = fc.record({
  kind: fc.constant("commit" as const),
  op: fc.record({
    target,
    operation: fc.constantFrom({ $set: { flag: 0 } }, { $set: { flag: [] } }),
  }),
});
const tx = (ops: fc.Arbitrary<Op>) =>
  fc.record({
    kind: fc.constant("tx" as const),
    ops: fc.array(ops, { minLength: 1, maxLength: 4 }),
    async: fc.boolean(),
    // Every commit before the await: a lineage change while it is open is
    // then caught by the engine's guard at settle, not by `tx`.
    allBeforeAwait: fc.boolean(),
  });
const network: fc.Arbitrary<Command>[] = [
  tx(op),
  fc.constant({ kind: "release" as const }),
  fc.record({ kind: fc.constant("commit" as const), op }),
  fc.record({ kind: fc.constant("push" as const), target }),
  fc.record({ kind: fc.constant("pull" as const), target }),
  fc.record({ kind: fc.constant("deliver" as const), index: fc.nat(3) }),
];
const lineageChanges: fc.Arbitrary<Command>[] = [
  fc.record({ kind: fc.constant("followAgain" as const), target }),
  fc.record({ kind: fc.constant("unfollow" as const), target }),
  fc.constant({ kind: "logout" as const }),
  fc.constant({ kind: "reset" as const }),
];
const weighted = (arbitraries: fc.Arbitrary<Command>[], weights: number[]) =>
  fc.oneof(
    ...arbitraries.map((arbitrary, i) => ({ weight: weights[i], arbitrary }))
  );
/**
 * Every command. Biased towards transactions held open, pushes and
 * lineage changes, so that many transactions settle while a request is in
 * flight and many aborts reach the engine's guard.
 */
const anyCommand = weighted(
  [...network, ...lineageChanges],
  [6, 2, 1, 4, 1, 3, 1, 1, 2, 2]
);
/** No command that drops local commits (arithmetic oracle), with `flag`. */
const networkCommand = weighted(
  [...network, tx(fc.oneof(op, flagPush)), toggle],
  [2, 4, 1, 3, 1, 3, 6, 5]
);

type Write = {
  before: unknown;
  ops: GeneralUpdateOperation[];
  notifications: number;
  /** Whether a request was in flight (sent, not answered) at the write. */
  inFlight: boolean;
};

const stats = {
  applied: 0,
  appliedInFlight: 0,
  abortedByEngine: 0,
  abortedByTx: 0,
  invalid: 0,
  arithmetic: 0,
};

async function run(commands: Command[]) {
  const env = await createSyncServer();
  const second = await env.server.insertAndGet({
    entityName: ENTITY,
    value: { n: 0, tags: [] },
  });
  const ids = [env.id, second.entity.id as string];

  // The model of the lineages: a session counter (every reset of the
  // store: logout, reset) and a generation per entity (follow, unfollow).
  let session = 0;
  const generations = [0, 0];
  const followed = [false, false];

  // A store that records every write with the state before it, and counts
  // the resets as the engine performs them.
  const inner = createLocalStore<any>();
  let notifications = 0;
  inner.subscribe(() => notifications++);
  const writes: Write[] = [];
  const store: LocalStore<any> = {
    getState: () => inner.getState(),
    subscribe: (l) => inner.subscribe(l),
    apply: (ops) => {
      const before = inner.getState();
      const n = notifications;
      const after = inner.apply(ops);
      writes.push({
        before,
        ops,
        notifications: notifications - n,
        inFlight: env.controllable.pending.length > 0,
      });
      return after;
    },
    reset: () => {
      session++;
      followed[0] = followed[1] = false;
      return inner.reset();
    },
  };
  let opCount = 0;
  // A custom generator: operation ids are not sent (`"auto"`), so the
  // server would apply a resent push twice.
  const client = createClient<any>({
    transport: env.controllable.client,
    store,
    createOperationId: () => `op-${++opCount}-${"x".repeat(16)}`,
  });

  const followFromServer = async (t: 0 | 1) => {
    const { entity, versionId } = await env.server.get({
      entityName: ENTITY,
      id: ids[t],
    });
    // The engine renews the lineage synchronously in follow.
    generations[t]++;
    followed[t] = true;
    await client.follow({ entityName: ENTITY, entity, versionId });
  };
  const followMissing = async () => {
    await client.useEntities([ENTITY]);
    for (const t of [0, 1] as const) {
      if (!followed[t]) await followFromServer(t);
    }
  };
  await followMissing();

  const committed: Op[] = [];
  const open: (() => void)[] = [];
  const settled: Promise<unknown>[] = [];
  const checks: (() => void)[] = [];

  const runTx = (c: Extract<Command, { kind: "tx" }>) => {
    const startSession = session;
    const startGenerations = [...generations];
    const touched = new Set(c.ops.map((o) => o.target));
    let release = () => {};
    const gate = c.async
      ? new Promise<void>((r) => (release = r))
      : Promise.resolve();
    const half = c.allBeforeAwait ? c.ops.length : Math.ceil(c.ops.length / 2);
    const opIds: string[] = [];
    const commitAll = (tx: any, list: Op[]) => {
      for (const o of list) {
        opIds.push(
          tx.commit({
            entityName: ENTITY,
            id: ids[o.target],
            operation: o.operation,
          })
        );
      }
    };
    /** tx.get: the current head with this transaction's commits applied. */
    const checkView = (tx: any) => {
      for (const t of touched) {
        const info = client.getState().entities[ENTITY][ids[t]];
        let expected = info.head ?? info.origin;
        for (const o of c.ops) {
          if (o.target === t) expected = update(expected, o.operation);
        }
        views.push([tx.get(ENTITY, ids[t]), expected]);
      }
    };
    const views: [unknown, unknown][] = [];
    const startedFollowed = [...touched].every((t) => followed[t]);
    const outcome = client
      .transaction(
        c.async
          ? async (tx: any) => {
              for (const t of touched) tx.get(ENTITY, ids[t]);
              commitAll(tx, c.ops.slice(0, half));
              // With every commit before the await, nothing touches tx
              // after it (the engine's guard decides alone).
              if (c.allBeforeAwait) checkView(tx);
              await gate;
              if (!c.allBeforeAwait) {
                commitAll(tx, c.ops.slice(half));
                checkView(tx);
              }
            }
          : (tx: any) => {
              for (const t of touched) tx.get(ENTITY, ids[t]);
              commitAll(tx, c.ops);
              checkView(tx);
            }
      )
      .then(
        (result) => ({ ok: true as const, result }),
        (error) => ({ ok: false as const, error })
      );
    const done = outcome.then((o) => {
      const changed =
        session !== startSession ||
        [...touched].some((t) => generations[t] !== startGenerations[t]);
      if (o.ok) committed.push(...c.ops);
      checks.push(() => {
        if (!startedFollowed) {
          // Started on an unfollowed entity: the first tx.commit throws.
          expect(o.ok).toBe(false);
          return;
        }
        if (!o.ok) {
          // Nothing of it was written.
          for (const opId of opIds) {
            expect(
              writes.some((w) =>
                JSON.stringify(w.ops).includes(JSON.stringify(opId))
              )
            ).toBe(false);
          }
          const pushesFlag = c.ops.some(
            (x) => (x.operation as any).$push?.flag !== undefined
          );
          if (changed) {
            expect(isTransactionAbortedError(o.error)).toBe(true);
            expect(o.error.reason).toBe("lineage");
            if (String(o.error.message).startsWith("commitBatch:")) {
              stats.abortedByEngine++;
            } else stats.abortedByTx++;
            return;
          }
          // Not a lineage change: only a `$push` to `flag` can fail, when
          // committed (sp2 throws in tx.commit / tx.get) or at settle.
          expect(pushesFlag).toBe(true);
          if (isTransactionAbortedError(o.error)) {
            expect(o.error.reason).toBe("invalid");
            stats.invalid++;
          } else {
            expect(String(o.error)).toMatch(/\$push/);
          }
          return;
        }
        stats.applied++;
        expect(changed).toBe(false);
        for (const [actual, expected] of views) {
          expect(actual).toEqual(expected);
        }
        const resultIds = o.result.commits.map((x) => x.operationId);
        expect(resultIds).toEqual(opIds);
        // The ids are new: the first write that carries one is the
        // transaction's, and it carries all of them.
        const write = writes.find((w) =>
          JSON.stringify(w.ops).includes(JSON.stringify(resultIds[0]))
        )!;
        expect(write).toBeDefined();
        for (const opId of resultIds) {
          expect(JSON.stringify(write.ops)).toContain(JSON.stringify(opId));
        }
        expect(write.notifications).toBe(1);
        if (write.inFlight) stats.appliedInFlight++;
        // The oracle: the same commits, one by one, on the state before.
        const reference = createLocalStore<any>(write.before as any);
        let i = 0;
        const ref = createClient<any>({
          transport: env.controllable.client,
          store: reference,
          createOperationId: () => resultIds[i++],
        });
        for (const o2 of c.ops) {
          void ref.commit({
            entityName: ENTITY,
            id: ids[o2.target],
            operation: o2.operation,
          });
        }
        const after = createLocalStore<any>(write.before as any);
        after.apply(write.ops);
        expect(after.getState()).toEqual(reference.getState());
      });
    });
    settled.push(done);
    if (c.async) open.push(release);
  };

  const pending = env.controllable.pending;
  const requests: Promise<unknown>[] = [];
  let lineageChanged = false;
  /** Delivers a pending call; a logout is answered (no user on this server). */
  const deliver = async (call: PendingCall) => {
    if (call.method === "logout") call.respondWith({ ok: 1 });
    else await call.deliver();
  };
  for (const c of commands) {
    switch (c.kind) {
      case "tx":
        runTx(c);
        break;
      case "release":
        open.shift()?.();
        break;
      case "commit":
        requests.push(
          client
            .commit({
              entityName: ENTITY,
              id: ids[c.op.target],
              operation: c.op.operation,
            })
            .then(
              () => committed.push(c.op),
              () => {}
            )
        );
        break;
      case "push":
        requests.push(
          client.push({ entityName: ENTITY, id: ids[c.target] }).catch(() => {})
        );
        break;
      case "pull":
        requests.push(
          client.pull({ entityName: ENTITY, id: ids[c.target] }).catch(() => {})
        );
        break;
      case "deliver": {
        if (pending.length === 0) break;
        const index = c.index % pending.length;
        const [call] = pending.splice(index, 1) as PendingCall[];
        await deliver(call);
        break;
      }
      case "followAgain":
        lineageChanged = true;
        await followFromServer(c.target);
        break;
      case "unfollow":
        lineageChanged = true;
        generations[c.target]++;
        followed[c.target] = false;
        await client.unfollow({ entityName: ENTITY, id: ids[c.target] });
        break;
      case "logout":
        lineageChanged = true;
        // In flight until a "deliver" answers it; the reset then happens
        // in the store (`session++`).
        requests.push(client.logout({} as any).catch(() => {}));
        break;
      case "reset":
        lineageChanged = true;
        client.reset();
        break;
    }
    await flush(2);
    // Keep both entities followed after a logout / reset / unfollow, so
    // that the following commands have something to work on.
    if (!followed[0] || !followed[1]) await followMissing();
  }
  // Close every transaction, then drain the network.
  while (open.length > 0) open.shift()!();
  await Promise.all(settled);
  for (let round = 0; round < 20; round++) {
    while (pending.length > 0) {
      await deliver(pending.shift()!);
      await flush(2);
    }
    await followMissing();
    const state = client.getState();
    const left = ids.filter(
      (id) => state.entities[ENTITY][id].commits.length > 0
    );
    if (left.length === 0 && pending.length === 0) break;
    for (const id of left) {
      requests.push(client.push({ entityName: ENTITY, id }).catch(() => {}));
    }
    await flush(2);
  }
  await Promise.all(requests);
  for (const check of checks) check();

  for (const [t, id] of ids.entries()) {
    const pulled = client.pull({ entityName: ENTITY, id });
    await flush(2);
    while (pending.length > 0) await deliver(pending.shift()!);
    await pulled;
    const info = client.getState().entities[ENTITY][id];
    expect(info.commits).toEqual([]);
    const server = (await env.server.get({ entityName: ENTITY, id })).entity;
    expect(info.origin).toEqual(server);
    if (!lineageChanged) {
      // Every committed operation reached the server exactly once.
      const mine = committed.filter((o) => o.target === t);
      const n = mine.reduce(
        (sum, o) => sum + ((o.operation as any).$inc?.n ?? 0),
        0
      );
      const tags = mine
        .map((o) => (o.operation as any).$push?.tags)
        .filter((tag): tag is string => tag !== undefined);
      expect(server.n).toBe(n);
      expect([...server.tags].sort()).toEqual([...tags].sort());
      stats.arithmetic++;
    }
  }
}

describe("transactions interleaved with push / pull / follow / logout (property)", () => {
  it("are applied in one write equal to the same commits, or not at all", async () => {
    for (const key of Object.keys(stats)) stats[key as keyof typeof stats] = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.array(anyCommand, { minLength: 1, maxLength: 25 }),
        async (commands) => {
          await run(commands);
        }
      ),
      { numRuns: 80 }
    );
    // The properties were exercised, not vacuous.
    expect(stats.applied).toBeGreaterThan(0);
    expect(stats.appliedInFlight).toBeGreaterThan(0);
    expect(stats.abortedByEngine).toBeGreaterThan(0);
    expect(stats.abortedByTx).toBeGreaterThan(0);
  }, 120_000);

  it("lose no commit and apply none twice when nothing drops local commits", async () => {
    for (const key of Object.keys(stats)) stats[key as keyof typeof stats] = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.array(networkCommand, { minLength: 1, maxLength: 25 }),
        async (commands) => {
          await run(commands);
        }
      ),
      { numRuns: 60 }
    );
    expect(stats.arithmetic).toBeGreaterThan(0);
  }, 120_000);

  it("a commit that becomes invalid before the transaction settles: nothing is written", async () => {
    for (const key of Object.keys(stats)) stats[key as keyof typeof stats] = 0;
    await run([
      { kind: "commit", op: { target: 0, operation: { $set: { flag: [] } } } },
      {
        kind: "tx",
        async: true,
        allBeforeAwait: true,
        ops: [
          { target: 1, operation: { $inc: { n: 1 } } },
          { target: 0, operation: { $push: { flag: "p" } } },
        ],
      },
      { kind: "commit", op: { target: 0, operation: { $set: { flag: 0 } } } },
      { kind: "push", target: 0 },
      { kind: "release" },
    ]);
    expect(stats.invalid).toBe(1);
  });

  it("a transaction held open across a push in flight, its response, a pull response and a logout", async () => {
    await run([
      { kind: "commit", op: { target: 0, operation: { $inc: { n: 1 } } } },
      { kind: "push", target: 0 },
      {
        kind: "tx",
        async: true,
        allBeforeAwait: false,
        ops: [
          { target: 0, operation: { $inc: { n: 2 } } },
          { target: 1, operation: { $push: { tags: "a" } } },
        ],
      },
      { kind: "deliver", index: 0 },
      { kind: "pull", target: 1 },
      { kind: "deliver", index: 0 },
      { kind: "release" },
      {
        kind: "tx",
        async: true,
        allBeforeAwait: false,
        ops: [{ target: 1, operation: { $inc: { n: 3 } } }],
      },
      { kind: "logout" },
      { kind: "deliver", index: 0 },
      { kind: "release" },
    ]);
  });
});
