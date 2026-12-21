/**
 * Property-based tests of local transactions (ADR-0020) interleaved with the
 * network: random sequences of transactions (synchronous, or async ones held
 * open across other events), pushes in flight, pull responses, deliveries
 * in any order, follows again and resets (logout's LocalState effect) over
 * the real in-memory server with controlled delivery (`./sync-env`).
 *
 * Properties:
 * - a transaction is applied in exactly one write (one notification), and
 *   that write equals the same commits made one by one with `commit` on the
 *   state just before it (with the same operation ids);
 * - a transaction whose session or touched lineage changed while it was
 *   open is never applied (it rejects and no write carries its ids);
 *   one whose lineage did not change is applied;
 * - at the end, once everything is delivered and pushed, each entity's
 *   local head equals the server's entity, and no operation id was applied
 *   twice by the server.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { GeneralUpdateOperation } from "sp2";
import {
  createClient,
  createLocalStore,
  isTransactionAbortedError,
  LocalStore,
} from "../src";
import { createSyncServer, ENTITY, flush, PendingCall } from "./sync-env";

type Op = { target: 0 | 1; operation: GeneralUpdateOperation };

type Command =
  | { kind: "tx"; ops: Op[]; async: boolean }
  | { kind: "release" }
  | { kind: "commit"; op: Op }
  | { kind: "push"; target: 0 | 1 }
  | { kind: "pull"; target: 0 | 1 }
  | { kind: "deliver"; index: number }
  | { kind: "followAgain"; target: 0 | 1 }
  | { kind: "reset" };

const target = fc.constantFrom<0 | 1>(0, 1);
const op: fc.Arbitrary<Op> = fc.record({
  target,
  operation: fc.oneof(
    fc.integer({ min: 1, max: 5 }).map((k) => ({ $inc: { n: k } })),
    fc.constantFrom("a", "b", "c").map((t) => ({ $push: { tags: t } }))
  ),
});
const command: fc.Arbitrary<Command> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("tx" as const),
      ops: fc.array(op, { minLength: 1, maxLength: 4 }),
      async: fc.boolean(),
    }),
  },
  { weight: 3, arbitrary: fc.constant({ kind: "release" as const }) },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant("commit" as const), op }),
  },
  {
    weight: 3,
    arbitrary: fc.record({ kind: fc.constant("push" as const), target }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant("pull" as const), target }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("deliver" as const),
      index: fc.nat(3),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant("followAgain" as const), target }),
  },
  { weight: 1, arbitrary: fc.constant({ kind: "reset" as const }) }
);

type Write = {
  before: unknown;
  ops: GeneralUpdateOperation[];
  notifications: number;
};

async function run(commands: Command[]) {
  const env = await createSyncServer({ respondWithOperationIds: true });
  const second = await env.server.insertAndGet({
    entityName: ENTITY,
    value: { n: 0, tags: [] },
  });
  const ids = [env.id, second.entity.id as string];

  // A store that records every write with the state before it.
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
      writes.push({ before, ops, notifications: notifications - n });
      return after;
    },
    reset: () => inner.reset(),
  };
  let opCount = 0;
  const client = createClient<any>({
    transport: env.controllable.client,
    store,
    createOperationId: () => `op-${++opCount}-${"x".repeat(16)}`,
  });

  // The model of the lineages: a session counter (reset) and a generation
  // per entity (follow again).
  let session = 0;
  const generations = [0, 0];
  const followFromServer = async (t: 0 | 1) => {
    const { entity, versionId } = await env.server.get({
      entityName: ENTITY,
      id: ids[t],
    });
    await client.follow({ entityName: ENTITY, entity, versionId });
    generations[t]++;
  };
  await client.useEntities([ENTITY]);
  await followFromServer(0);
  await followFromServer(1);

  type Open = {
    release: () => void;
    done: Promise<void>;
  };
  const open: Open[] = [];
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
    const half = Math.ceil(c.ops.length / 2);
    const firstHalf = c.ops.slice(0, half);
    const secondHalf = c.ops.slice(half);
    const commitAll = (tx: any, list: Op[]) => {
      for (const o of list) {
        tx.commit({
          entityName: ENTITY,
          id: ids[o.target],
          operation: o.operation,
        });
      }
    };
    const outcome = client
      .transaction(
        c.async
          ? async (tx: any) => {
              for (const t of touched) tx.get(ENTITY, ids[t]);
              commitAll(tx, firstHalf);
              await gate;
              commitAll(tx, secondHalf);
            }
          : (tx: any) => {
              for (const t of touched) tx.get(ENTITY, ids[t]);
              commitAll(tx, c.ops);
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
      checks.push(() => {
        if (!o.ok) {
          // Only a renewed lineage refuses these transactions: either the
          // end-of-callback guard, or tx.commit on an entity a reset
          // removed.
          expect(changed).toBe(true);
          if (!isTransactionAbortedError(o.error)) {
            expect(String(o.error)).toMatch(/No entity found/);
          }
          return;
        }
        expect(changed).toBe(false);
        const opIds = o.result.commits.map((x) => x.operationId);
        // The ids are new: the first write that carries one is the
        // transaction's, and it carries all of them.
        const write = writes.find((w) =>
          JSON.stringify(w.ops).includes(JSON.stringify(opIds[0]))
        )!;
        expect(write).toBeDefined();
        for (const opId of opIds) {
          expect(JSON.stringify(write.ops)).toContain(JSON.stringify(opId));
        }
        expect(write.notifications).toBe(1);
        // The oracle: the same commits, one by one, on the state before.
        const reference = createLocalStore<any>(write.before as any);
        let i = 0;
        const ref = createClient<any>({
          transport: env.controllable.client,
          store: reference,
          createOperationId: () => opIds[i++],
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
      if (!o.ok && !changed) {
        // Surface unexpected failures with their cause.
        checks.push(() => {
          throw o.error;
        });
      }
    });
    settled.push(done);
    if (c.async) open.push({ release, done });
  };

  const pending = env.controllable.pending;
  const network: Promise<unknown>[] = [];
  for (const c of commands) {
    switch (c.kind) {
      case "tx":
        runTx(c);
        break;
      case "release":
        open.shift()?.release();
        break;
      case "commit":
        network.push(
          client
            .commit({
              entityName: ENTITY,
              id: ids[c.op.target],
              operation: c.op.operation,
            })
            .catch(() => {})
        );
        break;
      case "push":
        network.push(
          client.push({ entityName: ENTITY, id: ids[c.target] }).catch(() => {})
        );
        break;
      case "pull":
        network.push(
          client.pull({ entityName: ENTITY, id: ids[c.target] }).catch(() => {})
        );
        break;
      case "deliver": {
        if (pending.length === 0) break;
        const index = c.index % pending.length;
        const [call] = pending.splice(index, 1) as PendingCall[];
        await call.deliver();
        break;
      }
      case "followAgain":
        await followFromServer(c.target);
        break;
      case "reset":
        client.reset();
        session++;
        await client.useEntities([ENTITY]);
        await followFromServer(0);
        await followFromServer(1);
        break;
    }
    await flush(2);
  }
  // Close every transaction, then drain the network.
  while (open.length > 0) open.shift()!.release();
  await Promise.all(settled);
  for (let round = 0; round < 20; round++) {
    while (pending.length > 0) {
      await pending.shift()!.deliver();
      await flush(2);
    }
    const state = client.getState();
    const left = ids.filter(
      (id) => state.entities[ENTITY][id].commits.length > 0
    );
    if (left.length === 0) break;
    for (const id of left) {
      network.push(client.push({ entityName: ENTITY, id }).catch(() => {}));
    }
    await flush(2);
  }
  await Promise.all(network);
  for (const check of checks) check();

  for (const id of ids) {
    const pulled = client.pull({ entityName: ENTITY, id });
    await flush(2);
    while (pending.length > 0) await pending.shift()!.deliver();
    await pulled;
    const info = client.getState().entities[ENTITY][id];
    expect(info.commits).toEqual([]);
    const server = (await env.server.get({ entityName: ENTITY, id })).entity;
    expect(info.origin).toEqual(server);
    expect(info.head ?? info.origin).toEqual(server);
  }
  // No operation id applied twice.
  const applied = JSON.stringify(env.dbClient.entityState).match(
    /op-\d+-x{16}/g
  );
  const counts = new Map<string, number>();
  for (const a of applied ?? []) counts.set(a, (counts.get(a) ?? 0) + 1);
  for (const [opId, count] of counts) {
    expect([opId, count]).toEqual([opId, 1]);
  }
}

describe("transactions interleaved with push / pull / follow / reset (property)", () => {
  it("are applied in one write equal to the same commits, or not at all", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(command, { minLength: 1, maxLength: 25 }),
        async (commands) => {
          await run(commands);
        }
      ),
      { numRuns: 60 }
    );
  }, 120_000);

  it("a transaction held open across a push in flight, its response, a pull response and a reset", async () => {
    await run([
      { kind: "commit", op: { target: 0, operation: { $inc: { n: 1 } } } },
      { kind: "push", target: 0 },
      {
        kind: "tx",
        async: true,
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
        ops: [{ target: 1, operation: { $inc: { n: 3 } } }],
      },
      { kind: "reset" },
      { kind: "release" },
    ]);
  });
});
