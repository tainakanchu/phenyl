/**
 * Property-based tests: a client state driven by random event sequences
 * against a simulated server, with arbitrary (out-of-order) delivery of
 * responses and version diffs.
 *
 * Server model (as modules/rest-api/src/create-version-diff.ts): the version
 * diffs published for a push or an id update carry no operation; only an
 * updateMulti-like event ("masterMulti") publishes diffs with the operation.
 *
 * Caller model (as the Redux middleware): at most one push in flight, and a
 * lineage (generation) rule: after a re-follow, responses to requests sent
 * before it are discarded. The property still runs `applyPushResult` on such
 * a discarded push response to check its safety properties (stale, origin and
 * versionId untouched), which is how the non-prefix stale branch is reached,
 * and then throws the result away.
 *
 * Operation ids (ADR-0007): every commit gets the id `id:<token>`, so the
 * ids must stay aligned with the commits through every transition. A
 * "rehydrate" event drops the ids and structured-clones the state (as a
 * restore by an older version would), after which legacy ids are assigned
 * (`ensureCommitIds`) and matching falls back to deep equality.
 */
import { describe, it, expect } from "vitest";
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
  commitIdsOf,
  ensureCommitIds,
  findConfirmedPrefixLength,
  follow,
  isTrustedOperationId,
  planPush,
} from "../src";

/** Branches of the transitions hit across all runs (see the coverage test). */
type Branch =
  | "push:normal-diff"
  | "push:normal-full"
  | "push:stale-prefix"
  | "push:stale-non-prefix"
  | "pull:applied"
  | "pull:stale"
  | "diff:applied"
  | "diff:ignored";
const branchCounts = new Map<Branch, number>();
const hit = (branch: Branch) =>
  branchCounts.set(branch, (branchCounts.get(branch) ?? 0) + 1);

/** A deep copy that shares no references (as a persisted / restored state). */
const jsonClone = <T>(value: T): T => JSON.parse(JSON.stringify(value));

type Doc = { id: string; count: number; tokens: string[] };

/** Every op increments count and pushes a unique token, so double application is detectable. */
const tokenOp = (token: string): GeneralUpdateOperation => ({
  $inc: { count: 1 },
  $push: { tokens: token },
});

const tokenOf = (op: GeneralUpdateOperation): string =>
  (op.$push as { tokens: string }).tokens;

/** The operation id of the commit of `token`. */
const idOf = (token: string): string => `id:${token}`;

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

/**
 * Applies one op as one new version and returns the version diff to broadcast.
 * `withOperation`: only updateMulti-like updates publish the operation.
 */
function serverApply(
  server: Server,
  op: GeneralUpdateOperation,
  withOperation: boolean
): Message {
  const prevVersionId = currentVersion(server);
  server.entity = update(server.entity, op) as Doc;
  const versionId = `v${server.versions.length}`;
  server.versions.push({ id: versionId, op, snapshot: server.entity });
  server.confirmedTokens.add(tokenOf(op));
  return {
    kind: "diff",
    diff: withOperation
      ? { prevVersionId, versionId, operation: op }
      : { prevVersionId, versionId },
  };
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
  // The real server publishes one op-less diff per push, whose prevVersionId
  // is the version before the last operation.
  const diffs = plan.operations.map((op) => serverApply(server, op, false));
  const versionId = currentVersion(server);
  const result: PushResult<Doc> =
    full || between == null
      ? { hasEntity: 1, entity: server.entity, versionId }
      : { hasEntity: 0, operations: between, versionId };
  return { result, diffs: diffs.slice(-1) };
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
  | {
      kind: "push";
      sent: PushPlan;
      result: PushResult<Doc>;
      /** Caller's lineage when the request was sent. */
      generation: number;
    }
  | {
      kind: "pull";
      sent: { baseVersionId: string | null | undefined };
      result: PullResult<Doc>;
      generation: number;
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
  | { type: "masterMulti" }
  | { type: "refollow" }
  | { type: "rehydrate" }
  | { type: "push"; until: number; full: boolean }
  | { type: "pull"; full: boolean }
  | { type: "deliver"; index: number }
  | { type: "drop"; index: number };

const eventArb: fc.Arbitrary<Event> = fc.oneof(
  { arbitrary: fc.constant<Event>({ type: "commit" }), weight: 4 },
  { arbitrary: fc.constant<Event>({ type: "master" }), weight: 2 },
  { arbitrary: fc.constant<Event>({ type: "masterMulti" }), weight: 1 },
  { arbitrary: fc.constant<Event>({ type: "refollow" }), weight: 1 },
  { arbitrary: fc.constant<Event>({ type: "rehydrate" }), weight: 1 },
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
  /** Tokens included in a push request (the server has applied them). */
  sentTokens: Set<string>;
  /** Never-sent commits discarded by a re-follow (legitimately gone). */
  abandonedTokens: Set<string>;
  /** Caller's lineage, bumped by re-follow. */
  generation: number;
  nextToken: number;
  /** Source of legacy ids. */
  nextLegacyId: number;
};

function createWorld(): World {
  const initial: Doc = { id: "e1", count: 0, tokens: [] };
  return {
    server: createServer(initial),
    state: follow(initial, "v0"),
    inbox: [],
    pushInFlight: false,
    committedTokens: [],
    sentTokens: new Set(),
    abandonedTokens: new Set(),
    generation: 0,
    nextToken: 0,
    nextLegacyId: 0,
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
  // The operation ids stay aligned with the commits: each is the commit's
  // own id, or a legacy id after a rehydration.
  const ids = commitIdsOf(s);
  expect(ids).toBeDefined();
  ids!.forEach((id, i) => {
    if (isTrustedOperationId(id)) expect(id).toBe(idOf(tokenOf(s.commits[i])));
  });
  // origin always equals the server snapshot at versionId
  const version = w.server.versions.find((v) => v.id === s.versionId);
  expect(version).toBeDefined();
  expect(s.origin).toEqual(version!.snapshot);
  // No local commit is ever lost
  const local = new Set(s.commits.map(tokenOf));
  for (const token of expectedTokens(w)) {
    expect(local.has(token) || w.server.confirmedTokens.has(token)).toBe(true);
  }
}

/** Committed tokens that must end up exactly once locally and on the server. */
const expectedTokens = (w: World) =>
  w.committedTokens.filter((t) => !w.abandonedTokens.has(t));

function deliver(w: World, message: Message) {
  const prev = w.state;
  if (message.kind === "push") {
    w.pushInFlight = false;
    const isPrefix =
      findConfirmedPrefixLength(
        prev.commits,
        message.sent.operations,
        prev.commitIds,
        message.sent.ids
      ) >= 0;
    const { state, outcome } = applyPushResult(
      prev,
      message.sent,
      message.result
    );
    if (outcome.type === "stale") {
      hit(isPrefix ? "push:stale-prefix" : "push:stale-non-prefix");
      expect(state.origin).toBe(prev.origin);
      expect(state.versionId).toBe(prev.versionId);
      if (state.commits.length === prev.commits.length)
        expect(state).toBe(prev);
    } else {
      hit(
        message.result.hasEntity === 1 || message.result.hasEntity === true
          ? "push:normal-full"
          : "push:normal-diff"
      );
    }
    if (message.generation !== w.generation) {
      // Lineage rule of the caller: the response of a request sent before a
      // re-follow is discarded. Sent ops are never prefix-confirmed against a
      // new lineage: the server moved past baseVersionId when it applied them.
      expect(outcome.type).toBe("stale");
      return;
    }
    w.state = state;
  } else if (message.kind === "pull") {
    const { state, outcome } = applyPullResult(
      prev,
      message.sent,
      message.result
    );
    if (outcome.type === "stale") expect(state).toBe(prev);
    if (message.generation !== w.generation) return;
    hit(outcome.type === "stale" ? "pull:stale" : "pull:applied");
    w.state = state;
  } else {
    const { state, outcome } = applyVersionDiff(prev, message.diff);
    if (outcome.type === "ignored") expect(state).toBe(prev);
    hit(outcome.type === "ignored" ? "diff:ignored" : "diff:applied");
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
      w.state = commit(w.state, tokenOp(token), idOf(token));
      break;
    }
    case "rehydrate": {
      // Persisted and restored without the ids (e.g. by an older version):
      // references are lost and legacy ids are assigned.
      const restored = jsonClone(w.state);
      delete restored.commitIds;
      w.state = ensureCommitIds(restored, () => String(w.nextLegacyId++));
      break;
    }
    case "master": {
      // updateById-like: the published diff has no operation.
      w.inbox.push(serverApply(w.server, tokenOp(`m${w.nextToken++}`), false));
      break;
    }
    case "masterMulti": {
      // updateMulti-like: the published diff carries the operation.
      w.inbox.push(serverApply(w.server, tokenOp(`m${w.nextToken++}`), true));
      break;
    }
    case "refollow": {
      // The application re-fetches the entity and follows it again: local
      // commits are replaced. Those never sent are legitimately discarded.
      for (const op of w.state.commits) {
        const token = tokenOf(op);
        if (!w.sentTokens.has(token)) w.abandonedTokens.add(token);
      }
      w.generation++;
      w.state = follow(w.server.entity, currentVersion(w.server));
      break;
    }
    case "push": {
      // The adapter keeps at most one push in flight per entity.
      if (w.pushInFlight) break;
      const plan = planPush(w.state, event.until);
      if (plan == null) break;
      const { result, diffs } = serverPush(w.server, plan, event.full);
      plan.operations.forEach((op) => w.sentTokens.add(tokenOf(op)));
      w.pushInFlight = true;
      w.inbox.push(...diffs, {
        kind: "push",
        sent: plan,
        result,
        generation: w.generation,
      });
      break;
    }
    case "pull": {
      const sent = { baseVersionId: w.state.versionId };
      w.inbox.push({
        kind: "pull",
        sent,
        result: serverPull(w.server, sent.baseVersionId, event.full),
        generation: w.generation,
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

/** Hand-written sequences that hit every branch deterministically. */
const branchExamples: [Event[]][] = [
  // normal diff / normal full
  [[{ type: "commit" }, { type: "push", until: -1, full: false }]],
  [[{ type: "commit" }, { type: "push", until: -1, full: true }]],
  // stale prefix: a pull response moves versionId before the push response
  [
    [
      { type: "commit" },
      { type: "push", until: -1, full: false },
      { type: "pull", full: false },
      { type: "deliver", index: 2 },
    ],
  ],
  // stale non-prefix: re-follow while the push is in flight
  [
    [
      { type: "commit" },
      { type: "push", until: -1, full: false },
      { type: "commit" },
      { type: "refollow" },
      { type: "commit" },
    ],
  ],
  // pull stale: an updateMulti diff moves versionId before the pull response
  [
    [
      { type: "masterMulti" },
      { type: "pull", full: false },
      { type: "deliver", index: 0 },
      { type: "deliver", index: 0 },
    ],
  ],
];

describe("entity sync properties", () => {
  it("keeps invariants, never loses or double-applies commits", () => {
    branchCounts.clear();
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

        // Every committed token (except never-sent ones discarded by a
        // re-follow) is present exactly once in the local head AND on the
        // server; every other token at most once.
        const countIn = (doc: Doc) => {
          const counts = new Map<string, number>();
          for (const t of doc.tokens) counts.set(t, (counts.get(t) ?? 0) + 1);
          return counts;
        };
        const local = countIn(s.head ?? s.origin);
        const remote = countIn(w.server.entity);
        for (const token of expectedTokens(w)) {
          expect(local.get(token)).toBe(1);
          expect(remote.get(token)).toBe(1);
        }
        w.abandonedTokens.forEach((token) => {
          expect(local.has(token)).toBe(false);
          expect(remote.has(token)).toBe(false);
        });
        local.forEach((n) => expect(n).toBe(1));
        remote.forEach((n) => expect(n).toBe(1));
        expect(s.origin.count).toBe(s.origin.tokens.length);
      }),
      { numRuns: 500, examples: branchExamples }
    );

    // Each transition branch was exercised at least once.
    const branches: Branch[] = [
      "push:normal-diff",
      "push:normal-full",
      "push:stale-prefix",
      "push:stale-non-prefix",
      "pull:applied",
      "pull:stale",
      "diff:applied",
      "diff:ignored",
    ];
    for (const branch of branches) {
      expect({ branch, hit: (branchCounts.get(branch) ?? 0) > 0 }).toEqual({
        branch,
        hit: true,
      });
    }
  });

  it("with operation ids, an equal operation committed after a re-follow is never taken as confirmed", () => {
    fc.assert(
      fc.property(
        fc.array(eventArb, { maxLength: 40 }),
        fc.boolean(),
        fc.boolean(),
        fc.nat(),
        (events, sameVersion, full, extra) => {
          const w = createWorld();
          // Without rehydration, so that every id is trusted (legacy ids
          // fall back to deep equality, see the unit tests).
          for (const event of events) {
            if (event.type !== "rehydrate") step(w, event);
          }
          // Settle what is in flight, then send a push of at least one commit.
          while (w.inbox.length > 0) deliver(w, w.inbox.shift()!);
          step(w, { type: "commit" });
          const plan = planPush(w.state)!;
          expect(plan.ids).toHaveLength(plan.operations.length);
          expect(plan.ids!.every(isTrustedOperationId)).toBe(true);
          const baseEntity = w.state.origin;
          const { result } = serverPush(w.server, plan, full);
          // Re-follow (from the snapshot the push was based on, or from the
          // server after the push), then commit the same operations again:
          // new intents with new ids.
          const refollowed = sameVersion
            ? follow(baseEntity, plan.baseVersionId)
            : follow(w.server.entity, currentVersion(w.server));
          const again = plan.operations.slice(
            0,
            1 + (extra % plan.operations.length)
          );
          let state = refollowed;
          again.forEach((op, i) => {
            state = commit(state, jsonClone(op), `again:${i}`);
          });
          const after = applyPushResult(state, plan, result).state;
          expect(after.commits).toEqual(again);
          expect(after.commitIds).toEqual(again.map((_, i) => `again:${i}`));
        }
      ),
      { numRuns: 300 }
    );
  });

  // Review item 1: ids that are shuffled against the commits (e.g. the
  // public LocalStateUpdater.revert + commit keep the length but not the
  // alignment) never make a commit that differs from every sent operation
  // count as confirmed.
  it("with arbitrary (possibly misaligned) ids, every commit removed by a push response equals a sent operation", () => {
    const opArb = fc
      .integer({ min: 1, max: 4 })
      .map((n): GeneralUpdateOperation => ({ $inc: { count: n } }));
    const idArb = fc.constantFrom("i0", "i1", "i2", "i3", "legacy-x");
    fc.assert(
      fc.property(
        fc.array(fc.tuple(opArb, idArb), { maxLength: 5 }),
        fc.array(fc.tuple(opArb, idArb), { minLength: 1, maxLength: 5 }),
        fc.boolean(),
        (local, sentPairs, sameVersion) => {
          const origin = { id: "e1", count: 0, tokens: [] as string[] };
          const commits = local.map(([op]) => op);
          const s: EntitySyncState<Doc> = {
            origin,
            versionId: "v1",
            commits,
            head:
              commits.length === 0 ? null : (update(origin, ...commits) as Doc),
            commitIds: local.map(([, id]) => id),
          };
          const sent = {
            baseVersionId: sameVersion ? "v1" : "v0",
            operations: sentPairs.map(([op]) => jsonClone(op)),
            ids: sentPairs.map(([, id]) => id),
          };
          const { state } = applyPushResult(s, sent, {
            hasEntity: 0,
            operations: [],
            versionId: "v2",
          });
          // The kept commits are a subsequence of the local ones; each
          // removed commit equals some sent operation.
          let j = 0;
          for (const op of commits) {
            if (j < state.commits.length && state.commits[j] === op) {
              j++;
            } else {
              expect(
                sent.operations.some((sentOp) => deepEqual(sentOp, op))
              ).toBe(true);
            }
          }
          expect(j).toBe(state.commits.length);
        }
      ),
      { numRuns: 1000 }
    );
  });

  it("a pull response for an older base version never changes the state", () => {
    fc.assert(
      fc.property(
        fc.array(eventArb, { maxLength: 40 }),
        fc.nat(),
        (events, pick) => {
          const w = createWorld();
          for (const event of events) step(w, event);
          // Force the local version past v0 (keeps the local commits).
          step(w, { type: "master" });
          const sent = { baseVersionId: w.state.versionId };
          deliver(w, {
            kind: "pull",
            sent,
            result: serverPull(w.server, sent.baseVersionId, false),
            generation: w.generation,
          });
          const current = versionIndex(w.state.versionId);
          expect(current).toBeGreaterThan(0); // never vacuous
          const olderBase = `v${pick % current}`;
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
