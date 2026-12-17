/**
 * Property-based tests: a client state driven by random event sequences
 * against a simulated server, with arbitrary (out-of-order) delivery of
 * responses and version diffs.
 */
import fc from "fast-check";
import deepEqual from "fast-deep-equal";
import { GeneralUpdateOperation, update } from "sp2";
import {
  EntitySyncState,
  PullResult,
  PushPlan,
  PushResult,
  applyPullResult,
  applyPushResult,
  applyVersionDiff,
  commit,
  follow,
  planPush,
} from "../src";

type Doc = { id: string; count: number; tokens: string[] };

/** Every op increments count and pushes a unique token, so double application is detectable. */
const tokenOp = (token: string): GeneralUpdateOperation => ({
  $inc: { count: 1 },
  $push: { tokens: token },
});

const tokenOf = (op: GeneralUpdateOperation): string =>
  (op.$push as { tokens: string }).tokens;

const versionIndex = (v: string | null | undefined): number =>
  Number(String(v).slice(1));

// ---------------------------------------------------------------------------
// Simulated server
// ---------------------------------------------------------------------------

type Server = {
  entity: Doc;
  /** versions[i] = { id: "v<i>", op (op that produced it; none for v0), snapshot } */
  versions: { id: string; op?: GeneralUpdateOperation; snapshot: Doc }[];
  confirmedTokens: Set<string>;
};

function createServer(initial: Doc): Server {
  return {
    entity: initial,
    versions: [{ id: "v0", snapshot: initial }],
    confirmedTokens: new Set(),
  };
}

const currentVersion = (server: Server) =>
  server.versions[server.versions.length - 1].id;

/** Applies one op as one new version and returns the version diff to broadcast. */
function serverApply(server: Server, op: GeneralUpdateOperation): Message {
  const prevVersionId = currentVersion(server);
  server.entity = update(server.entity, op) as Doc;
  const versionId = `v${server.versions.length}`;
  server.versions.push({ id: versionId, op, snapshot: server.entity });
  server.confirmedTokens.add(tokenOf(op));
  return { kind: "diff", diff: { prevVersionId, versionId, operation: op } };
}

/** Operations after `baseVersionId` up to the current version, or null if unknown. */
function opsSince(server: Server, baseVersionId: string | null | undefined) {
  const index = server.versions.findIndex((v) => v.id === baseVersionId);
  if (index < 0) return null;
  return server.versions.slice(index + 1).map((v) => v.op!);
}

/**
 * Real server rule: apply sent ops on top of the current entity and return the
 * ops between the client's base version and the pre-push entity (or the full
 * entity if the base version is unknown / `full` requested).
 */
function serverPush(
  server: Server,
  plan: PushPlan,
  full: boolean
): { result: PushResult<Doc>; diffs: Message[] } {
  const between = opsSince(server, plan.baseVersionId);
  const diffs = plan.operations.map((op) => serverApply(server, op));
  const versionId = currentVersion(server);
  const result: PushResult<Doc> =
    full || between == null
      ? { hasEntity: 1, entity: server.entity, versionId }
      : { hasEntity: 0, operations: between, versionId };
  return { result, diffs };
}

function serverPull(
  server: Server,
  baseVersionId: string | null | undefined,
  full: boolean
): PullResult<Doc> {
  const between = opsSince(server, baseVersionId);
  const versionId = currentVersion(server);
  return full || between == null
    ? { entity: server.entity, versionId }
    : { pulled: 1, operations: between, versionId };
}

// ---------------------------------------------------------------------------
// Messages in flight & events
// ---------------------------------------------------------------------------

type Message =
  | { kind: "push"; sent: PushPlan; result: PushResult<Doc> }
  | {
      kind: "pull";
      sent: { baseVersionId: string | null | undefined };
      result: PullResult<Doc>;
    }
  | {
      kind: "diff";
      diff: {
        prevVersionId: string;
        versionId: string;
        operation?: GeneralUpdateOperation;
      };
    };

type Event =
  | { type: "commit" }
  | { type: "master" }
  | { type: "push"; until: number; full: boolean }
  | { type: "pull"; full: boolean }
  | { type: "deliver"; index: number }
  | { type: "drop"; index: number };

const eventArb: fc.Arbitrary<Event> = fc.oneof(
  { arbitrary: fc.constant<Event>({ type: "commit" }), weight: 4 },
  { arbitrary: fc.constant<Event>({ type: "master" }), weight: 2 },
  {
    arbitrary: fc.record({
      type: fc.constant<"push">("push"),
      until: fc.integer({ min: -1, max: 3 }),
      full: fc.boolean(),
    }),
    weight: 2,
  },
  {
    arbitrary: fc.record({
      type: fc.constant<"pull">("pull"),
      full: fc.boolean(),
    }),
    weight: 2,
  },
  {
    arbitrary: fc.record({
      type: fc.constant<"deliver">("deliver"),
      index: fc.nat(20),
    }),
    weight: 5,
  },
  {
    arbitrary: fc.record({
      type: fc.constant<"drop">("drop"),
      index: fc.nat(20),
    }),
    weight: 1,
  }
);

// ---------------------------------------------------------------------------
// World
// ---------------------------------------------------------------------------

type World = {
  server: Server;
  state: EntitySyncState<Doc>;
  inbox: Message[];
  pushInFlight: boolean;
  committedTokens: string[];
  nextToken: number;
};

function createWorld(): World {
  const initial: Doc = { id: "e1", count: 0, tokens: [] };
  return {
    server: createServer(initial),
    state: follow(initial, "v0"),
    inbox: [],
    pushInFlight: false,
    committedTokens: [],
    nextToken: 0,
  };
}

function checkInvariants(w: World) {
  const s = w.state;
  // I1: head consistency
  if (s.commits.length === 0) {
    expect(s.head).toBeNull();
  } else {
    expect(s.head).toEqual(update(s.origin, ...s.commits));
  }
  // origin always equals the server snapshot at versionId
  const version = w.server.versions.find((v) => v.id === s.versionId);
  expect(version).toBeDefined();
  expect(s.origin).toEqual(version!.snapshot);
  // No local commit is ever lost
  const local = new Set(s.commits.map(tokenOf));
  for (const token of w.committedTokens) {
    expect(local.has(token) || w.server.confirmedTokens.has(token)).toBe(true);
  }
}

function deliver(w: World, message: Message) {
  const prev = w.state;
  if (message.kind === "push") {
    w.pushInFlight = false;
    const { state, outcome } = applyPushResult(
      prev,
      message.sent,
      message.result
    );
    if (outcome.type === "stale") {
      expect(state.origin).toBe(prev.origin);
      expect(state.versionId).toBe(prev.versionId);
      if (state.commits.length === prev.commits.length)
        expect(state).toBe(prev);
    }
    w.state = state;
  } else if (message.kind === "pull") {
    const { state, outcome } = applyPullResult(
      prev,
      message.sent,
      message.result
    );
    if (outcome.type === "stale") expect(state).toBe(prev);
    w.state = state;
  } else {
    const { state, outcome } = applyVersionDiff(prev, message.diff);
    if (outcome.type === "ignored") expect(state).toBe(prev);
    w.state = state;
  }
  // versionId never moves backwards
  expect(versionIndex(w.state.versionId)).toBeGreaterThanOrEqual(
    versionIndex(prev.versionId)
  );
}

function step(w: World, event: Event) {
  switch (event.type) {
    case "commit": {
      const token = `c${w.nextToken++}`;
      w.committedTokens.push(token);
      w.state = commit(w.state, tokenOp(token));
      break;
    }
    case "master": {
      w.inbox.push(serverApply(w.server, tokenOp(`m${w.nextToken++}`)));
      break;
    }
    case "push": {
      // The adapter keeps at most one push in flight per entity.
      if (w.pushInFlight) break;
      const plan = planPush(w.state, event.until);
      if (plan == null) break;
      const { result, diffs } = serverPush(w.server, plan, event.full);
      w.pushInFlight = true;
      w.inbox.push(...diffs, { kind: "push", sent: plan, result });
      break;
    }
    case "pull": {
      const sent = { baseVersionId: w.state.versionId };
      w.inbox.push({
        kind: "pull",
        sent,
        result: serverPull(w.server, sent.baseVersionId, event.full),
      });
      break;
    }
    case "deliver": {
      if (w.inbox.length === 0) break;
      const [message] = w.inbox.splice(event.index % w.inbox.length, 1);
      deliver(w, message);
      break;
    }
    case "drop": {
      // Version diffs are best-effort (e.g. websocket); responses are not dropped.
      const diffIndexes = w.inbox
        .map((m, i) => (m.kind === "diff" ? i : -1))
        .filter((i) => i >= 0);
      if (diffIndexes.length === 0) break;
      w.inbox.splice(diffIndexes[event.index % diffIndexes.length], 1);
      break;
    }
  }
  checkInvariants(w);
}

/** Deliver everything, push the rest, and pull until in sync. */
function settle(w: World) {
  for (let round = 0; round < 10; round++) {
    while (w.inbox.length > 0) {
      deliver(w, w.inbox.shift()!);
      checkInvariants(w);
    }
    if (w.state.commits.length > 0) {
      step(w, { type: "push", until: -1, full: false });
      continue;
    }
    step(w, { type: "pull", full: false });
    step(w, { type: "deliver", index: 0 });
    if (
      w.inbox.length === 0 &&
      w.state.versionId === currentVersion(w.server)
    ) {
      return;
    }
  }
  throw new Error("did not settle");
}

describe("entity sync properties", () => {
  it("keeps invariants, never loses or double-applies commits", () => {
    fc.assert(
      fc.property(fc.array(eventArb, { maxLength: 60 }), (events) => {
        const w = createWorld();
        for (const event of events) step(w, event);
        settle(w);

        const s = w.state;
        expect(s.commits).toEqual([]);
        expect(s.head).toBeNull();
        expect(s.versionId).toBe(currentVersion(w.server));
        expect(deepEqual(s.origin, w.server.entity)).toBe(true);

        // each op applied exactly once (client tokens and master tokens)
        const counts = new Map<string, number>();
        for (const t of s.origin.tokens)
          counts.set(t, (counts.get(t) ?? 0) + 1);
        for (const token of w.committedTokens)
          expect(counts.get(token)).toBe(1);
        counts.forEach((n) => expect(n).toBe(1));
        expect(s.origin.count).toBe(s.origin.tokens.length);
      }),
      { numRuns: 500 }
    );
  });

  it("stale or out-of-order responses never change origin or move versionId", () => {
    fc.assert(
      fc.property(
        fc.array(eventArb, { maxLength: 40 }),
        fc.nat(),
        (events, pick) => {
          const w = createWorld();
          for (const event of events) step(w, event);
          // Re-deliver a pull response for an older base version: must be a no-op.
          if (versionIndex(w.state.versionId) === 0) return;
          const olderBase = `v${pick % versionIndex(w.state.versionId)}`;
          const prev = w.state;
          const { state, outcome } = applyPullResult(
            prev,
            { baseVersionId: olderBase },
            serverPull(w.server, olderBase, pick % 2 === 0)
          );
          expect(outcome.type).toBe("stale");
          expect(state).toBe(prev);
        }
      ),
      { numRuns: 300 }
    );
  });
});
