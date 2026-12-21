/**
 * Property-based differential test over random operation sequences, at the
 * middleware level (a real in-memory server and the controllable transport
 * of `../../../client/test/sync-env`).
 *
 * A sequence mixes, on two entities of one server: commit / push /
 * commitAndPush / pushAndCommit / pull / repush, re-follow with a snapshot
 * the server had, unfollow, patch with a VersionDiff the server produced,
 * foreign updates on the server, resolveUnknown, and the network: a pending
 * request is delivered, executed on the server with its response kept in the
 * network (delivered later, in any order), failed with NetworkFailed before
 * it reached the server, or (a push) applied on the server and then lost:
 * failed with NetworkFailed (H7) or with an unmarked InternalServer error
 * (a result-unknown push, ADR-0009: verified by a pull, then blocked until
 * resolveUnknown).
 *
 * (a) Front-ends: the sequence runs through Redux, `createClient` and
 *     `createReduxPhenylClient` (with the client's own tags); the LocalState
 *     after every step, how each operation settled, the server state and the
 *     requests must be the same (modulo generated ids / versionIds / tags).
 * (b) Invariants against the server, after every step:
 *     - origin is the server's snapshot at versionId;
 *     - head == update(origin, ...commits);
 *     - every commit's token is on the server at most `max` times, and at
 *       most once in head; it is on the server or still in the local
 *       commits while `min` >= 1. The bounds per token: [1, 1]; a commit made
 *       while the entity was not followed: [0, 0]; a commit discarded by a
 *       re-follow / unfollow: [n, n] where n is its count on the server then,
 *       + 1 if a request carrying it had not reached the server (a discarded
 *       token not in flight never reaches the server); a pushAndCommit whose
 *       push was failed, or that was refused (not sent) with a result-unknown
 *       error of its own tag: [0, 0] (dropped otherwise fails the test);
 *       each lost-after-apply push carrying it: max + 1 (H7: it may be sent
 *       again; its head-duplicate check is skipped);
 *     - lineage: a push / pull of an older lineage (sent before a re-follow /
 *       unfollow of its entity) that fails records no error and adds no
 *       unreachedCommits entry; a re-follow / unfollow leaves no
 *       unreachedCommits entry of the entity (N4);
 *     and after draining the network, resolveUnknown (when a push was
 *     unknown), a repush, a push and a pull of each followed entity: no local
 *     commits, origin / versionId equal the server's, and every token is on
 *     the server between `min` and `max` times.
 *     Non-vacuity: the random run (100 runs or more) must reach held
 *     pushes, applied patches, re-follows of an older snapshot, overlapping
 *     requests, lost-after-apply / result-unknown pushes and failures of
 *     older-lineage requests a minimum number of times.
 *
 * (c) Legacy: the same sequences (without result-unknown pushes and
 *     resolveUnknown, which v4.2.0 does not have) run through the frozen
 *     v4.2.0 middleware (./legacy/legacy-middleware.ts) in lockstep with the
 *     fixed one. A full behavioural comparison is not meaningful (v4.2.0 has
 *     known bugs, and once two runs differ, everything after differs), so
 *     per entity, only the first step where its projection (origin /
 *     versionId / commits, unreachedCommits entries, the type of the last
 *     error of its operations, how its operations settled, its server entity,
 *     its requests in the network) differs is classified: the precondition of
 *     a known bug class (`LEGACY_BUG_CLASSES`, read from the run itself) must
 *     have been met on that entity by then; otherwise the divergence is
 *     "unexpected" and the test fails. Sequences meeting no precondition
 *     must agree at every step. A push lost after it was applied (H7) is
 *     no class: v4.2.0 does the same (both send it again). The classes are
 *     preconditions, not diagnoses: "H3/H4/H11" is any overlap of requests
 *     on one entity (including the §7 change that a queued push reads the
 *     commits when it starts), H6 includes the generation rule ([A]), H2 a
 *     patch of an entity not followed (§7: a no-op, not a rejection) and H8
 *     the N4 removal of the entries by a re-follow / unfollow.
 *     H1' / H5 need a full-entity response, which the server sends only for
 *     pushes / pulls this generator does not make (e.g. a null versionId,
 *     `lenientPush`): their preconditions are tracked but not reached here
 *     (see legacy-vs-core.test.ts for them at the pure level).
 *
 * A pull may be executed on the server and then lost.
 *
 * Runtime: PHENYL_PROPERTY_RUNS (default 100) runs, from the seed
 * PHENYL_PROPERTY_SEED (default: random, logged). A nightly-style run:
 * `PHENYL_PROPERTY_RUNS=2000 pnpm vitest run test/differential`.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { update } from "sp2";
import {
  PendingCall,
  createSyncServer,
  ENTITY,
  flush,
  networkFailed,
  normalizeForComparison,
} from "../../../client/test/sync-env";
import { applyMiddleware, combineReducers, createStore } from "redux";
import { isPushResultUnknownError } from "@phenylene/sync-client";
import { ActionCreator, createRedux, LocalStateFinder } from "../../src";
import { createFrontEnd, FrontEnd } from "../sync-helper";
import { createMiddleware as createLegacyMiddleware } from "./legacy/legacy-middleware";

const NUM_RUNS = Number(process.env.PHENYL_PROPERTY_RUNS ?? 100);
const SEED = Number(
  process.env.PHENYL_PROPERTY_SEED ?? Math.floor(Math.random() * 2 ** 31)
);
const TIMEOUT = Math.max(60_000, NUM_RUNS * 2_000);

type E = 0 | 1;
export type Command =
  | { t: "commit"; e: E }
  | { t: "push"; e: E }
  | { t: "commitAndPush"; e: E }
  | { t: "pushAndCommit"; e: E }
  | { t: "pull"; e: E }
  | { t: "repush" }
  | { t: "follow"; e: E; k: number }
  | { t: "unfollow"; e: E }
  | { t: "patch"; e: E; k: number }
  | { t: "foreign"; e: E }
  | { t: "resolveUnknown"; e: E; retry: boolean }
  /** The network: `k` picks one of the requests of entity `e`. */
  | { t: "deliver"; e: E; k: number }
  | { t: "execute"; e: E; k: number }
  | { t: "fail"; e: E; k: number }
  /**
   * A push applied on the server whose response is lost: NetworkFailed
   * (`unknown: false`, H7) or an unmarked InternalServer error (`unknown:
   * true`, a result-unknown push).
   */
  | { t: "lose"; e: E; k: number; unknown: boolean };

const e = fc.constantFrom<E>(0, 1);
const k = fc.nat(7);
/**
 * `legacy`: without what v4.2.0 does not have (result-unknown pushes,
 * resolveUnknown).
 */
const commandArb = (legacy: boolean): fc.Arbitrary<Command> =>
  fc.oneof(
    {
      weight: 4,
      arbitrary: fc.record({ t: fc.constant("commit" as const), e }),
    },
    { weight: 3, arbitrary: fc.record({ t: fc.constant("push" as const), e }) },
    {
      weight: 2,
      arbitrary: fc.record({ t: fc.constant("commitAndPush" as const), e }),
    },
    {
      weight: 1,
      arbitrary: fc.record({ t: fc.constant("pushAndCommit" as const), e }),
    },
    { weight: 2, arbitrary: fc.record({ t: fc.constant("pull" as const), e }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant("repush" as const) }) },
    {
      weight: 1,
      arbitrary: fc.record({ t: fc.constant("follow" as const), e, k }),
    },
    {
      weight: 1,
      arbitrary: fc.record({ t: fc.constant("unfollow" as const), e }),
    },
    {
      weight: 3,
      arbitrary: fc.record({ t: fc.constant("patch" as const), e, k }),
    },
    {
      weight: 2,
      arbitrary: fc.record({ t: fc.constant("foreign" as const), e }),
    },
    {
      weight: legacy ? 0 : 1,
      arbitrary: fc.record({
        t: fc.constant("resolveUnknown" as const),
        e,
        retry: fc.boolean(),
      }),
    },
    {
      weight: 6,
      arbitrary: fc.record({ t: fc.constant("deliver" as const), e, k }),
    },
    {
      weight: 2,
      arbitrary: fc.record({ t: fc.constant("execute" as const), e, k }),
    },
    {
      weight: 2,
      arbitrary: fc.record({ t: fc.constant("fail" as const), e, k }),
    },
    {
      weight: legacy ? 1 : 2,
      arbitrary: fc.record({
        t: fc.constant("lose" as const),
        e,
        k,
        unknown: legacy ? fc.constant(false) : fc.boolean(),
      }),
    }
  );
// size: "max" — without it fast-check caps the length by its default size
// (measured max 12, mean ~6), leaving most sequences without concurrency.
const sequenceArb = (legacy: boolean) =>
  fc.array(commandArb(legacy), {
    minLength: 1,
    maxLength: 40,
    size: "max",
  });

type Doc = { id: string; n: number; tags: string[] };
type Snapshot = { versionId: string; entity: Doc };

/** What one run of a sequence left behind. */
type RunOutcome = {
  /** Compared across front-ends. */
  compared: {
    steps: unknown[];
    settled: string[];
    final: unknown;
    server: unknown;
    requests: unknown;
  };
  /**
   * Per step (and a last entry after draining), per entity: its projection
   * (compared with the legacy middleware, see `observe`).
   */
  projections: unknown[][];
  /**
   * Per step (and after draining): the preconditions of the known legacy
   * bug classes met so far, as `class@entity` (see `LEGACY_BUG_CLASSES`).
   */
  preconditions: string[][];
};

/** A front-end, or the frozen v4.2.0 middleware ("legacy"). */
type Leg = FrontEnd | "legacy";

/**
 * The known bug classes of the v4.2.0 middleware (docs/synchronization.md
 * §4), each with the precondition under which the fixed middleware may
 * behave differently on an entity, read from the run of the sequence itself.
 */
const LEGACY_BUG_CLASSES = {
  "H1'": "a push of the entity answered with the full entity",
  H2: "a patch of the entity (of an entity not followed: a no-op instead of a rejection, §7)",
  "H3/H4/H11":
    "a push / pull / repush dispatched while a request of the entity is in the network (the fixed middleware serializes them: the later one waits, and reads the commits when it starts)",
  H5: "a pull answered with the full entity while the entity has local commits",
  H6: "a re-follow / unfollow while a request of the entity is in the network (generation rule, [A])",
  H8: "a repush, a push / pull, or a re-follow / unfollow (N4) while unreachedCommits has an entry of the entity",
  H9: "a commit while a pushAndCommit of the entity has not settled",
} as const;
type LegacyBugClass = keyof typeof LEGACY_BUG_CLASSES;

/** Branches reached, summed over the runs (non-vacuity). */
const reached: Record<string, number> = {};
const count = (branch: string) => {
  reached[branch] = (reached[branch] ?? 0) + 1;
};
const resetReached = () => {
  for (const branch of Object.keys(reached)) delete reached[branch];
};

const tokenOf = (i: number) => `c${i}`;
const foreignTokenOf = (i: number) => `f${i}`;
const occurrences = (tags: string[], token: string) =>
  tags.filter((t) => t === token).length;

/** How often a commit's token may be on the server (see the header). */
type TokenBounds = {
  e: E;
  /** False while its pushAndCommit has not settled. */
  armed: boolean;
  min: number;
  max: number;
  /** Carried by a lost-after-apply push: may be twice in head. */
  relaxed: boolean;
  /** Carried by a push the harness failed before it reached the server. */
  carrierFailed: boolean;
  /** Carried by a push request at some point. */
  carried: boolean;
};

/** A failure of a request of an older lineage, checked after its step. */
type LineageCheck = {
  en: E;
  marker: string;
  method: string;
  unreachedBefore: string[];
};

/** `dedup`: the engines send operation ids (ADR-0012; else "off"). */
type RunOptions = { dedup?: boolean };

/**
 * Runs `commands` through `frontEnd` on a fresh server, checking the
 * invariants after every step (`check: true`), and returns its outcome.
 */
export async function runSequence(
  frontEnd: Leg,
  commands: Command[],
  check = true,
  options: RunOptions = {}
): Promise<RunOutcome> {
  const dedup = options.dedup === true;
  const base = await createSyncServer();
  const { server, controllable } = base;
  const second = await server.insertAndGet({
    entityName: ENTITY,
    value: { n: 0, tags: [] },
  });
  const ids = [base.id, second.entity.id as string];
  const built =
    frontEnd === "legacy"
      ? createLegacyStore(controllable.client)
      : createFrontEnd(frontEnd, controllable.client, {
          // Without dedup: no ids on the wire, as before ADR-0012 (and as
          // the v4.2.0 middleware it is compared with).
          operationIdDedup: dedup ? "auto" : "off",
        });
  const { store } = built;
  const actions = new ActionCreator<any>();

  /** Per entity: every (versionId, entity) the server had, in order. */
  const snapshots: Snapshot[][] = [
    [{ versionId: base.inserted.versionId, entity: base.inserted.entity }],
    [{ versionId: second.versionId, entity: second.entity }],
  ];
  /** Per entity: VersionDiffs of the foreign updates (with their operation). */
  const diffs: any[][] = [[], []];
  const tokens = new Map<string, TokenBounds>();
  const inflight: PendingCall[] = [];
  /**
   * Per entity: its lineage, bumped by each re-follow / unfollow (the
   * harness's view of the engine's generation; resolveUnknown, which also
   * renews it, is not tracked: fewer requests count as older then).
   */
  const lineage = [0, 0];
  /** The lineage of each request when it was sent. */
  const lineageOfCall = new Map<PendingCall, number>();
  const lineageChecks: LineageCheck[] = [];
  /** Entities re-followed / unfollowed in the step (N4, checked after it). */
  const replaced: E[] = [];
  /** Per entity: a push of it was answered with an unknown result. */
  const unknownSeen = [false, false];
  /**
   * The checks of the pushAndCommits that have settled (see the
   * "pushAndCommit" step), awaited at the end of each step.
   */
  const pendingArms: Promise<void>[] = [];
  const settled: string[] = [];
  const steps: unknown[] = [];
  const projections: unknown[][] = [];
  const preconditions: string[][] = [];
  const met = new Set<string>();
  const meet = (cls: LegacyBugClass, en: E) => met.add(`${cls}@${en}`);
  /** Entities with a pushAndCommit that has not settled (H9). */
  const pushAndCommitting = new Map<E, number>();
  /** The entity of each operation's action tag (to attribute errors). */
  const entityOfTag = new Map<string, E>();
  /** Per entity: the type of the last error recorded for its operations. */
  const lastError: (string | null)[] = [null, null];
  let lastErrorJson = "null";
  /**
   * The tags of the operations a result-unknown error was recorded for
   * (e.g. a push refused because an earlier push's result is unknown).
   */
  const refusedTags = new Set<string>();

  const state = () => store.getState().phenyl;
  const infoOf = (en: E) => state().entities[ENTITY]?.[ids[en]];
  const serverDoc = async (
    en: E
  ): Promise<{ versionId: string; entity: Doc }> =>
    server.get({ entityName: ENTITY, id: ids[en] });
  const serverCount = async (en: E, token: string) =>
    occurrences((await serverDoc(en)).entity.tags, token);
  const recordSnapshot = async (en: E) => {
    const { versionId, entity } = await serverDoc(en);
    if (!snapshots[en].some((s) => s.versionId === versionId)) {
      snapshots[en].push({ versionId, entity });
    }
  };
  const entityOfCall = (call: PendingCall): E =>
    call.payload?.id === ids[1] ? 1 : 0;
  const tokensOfCall = (call: PendingCall): string[] =>
    call.method === "push"
      ? (call.payload?.operations ?? [])
          .map(tokenOfOperation)
          .filter((t: unknown): t is string => typeof t === "string")
      : [];
  const markerOf = (call: PendingCall) => `#${controllable.all.indexOf(call)}#`;
  const unreachedOf = (en: E): string[] =>
    (state().unreachedCommits ?? [])
      .filter((c: any) => c.id === ids[en])
      .map((c: any) => JSON.stringify(c));
  const isLocal = (en: E, token: string) =>
    (infoOf(en)?.commits ?? []).some((c: any) => tokenOfOperation(c) === token);

  const track = (i: number, run: () => any) => {
    settled[i] = "pending";
    let returned: any;
    try {
      returned = run();
    } catch (error: any) {
      settled[i] = `threw: ${error?.message}`;
      return;
    }
    Promise.resolve(returned).then(
      () => {
        settled[i] = "resolved";
      },
      (error: any) => {
        settled[i] = `rejected: ${error?.message}`;
      }
    );
    return returned;
  };
  /** Dispatches an operation's action, remembering its entity by tag. */
  const dispatch = (action: any, en?: E) => {
    if (en !== undefined && typeof action.tag === "string") {
      entityOfTag.set(action.tag, en);
    }
    return store.dispatch(action);
  };
  const takeRequests = () => {
    for (const call of controllable.pending.splice(0)) {
      inflight.push(call);
      const en = entityOfCall(call);
      lineageOfCall.set(call, lineage[en]);
      for (const token of tokensOfCall(call)) {
        const t = tokens.get(token);
        if (t) t.carried = true;
      }
    }
  };
  const noteConcurrentRequests = () => {
    for (const en of [0, 1] as E[]) {
      if (inflight.filter((c) => entityOfCall(c) === en).length > 1) {
        meet("H3/H4/H11", en);
      }
    }
  };
  /**
   * Before a re-follow / unfollow of `en`: the bounds of the tokens it
   * discards (see the header).
   */
  const markDiscarded = async (en: E) => {
    takeRequests();
    const inFlight = new Set(
      inflight
        .filter(
          (c) => entityOfCall(c) === en && c.method === "push" && !c.executed
        )
        .flatMap(tokensOfCall)
    );
    for (const [token, t] of tokens) {
      if (t.e !== en) continue;
      // A pushAndCommit not yet settled may commit into the new lineage or
      // not at all; a local commit is discarded.
      if (!t.armed || isLocal(en, token)) {
        const n = await serverCount(en, token);
        const mayBeSent = inFlight.has(token) || (!t.armed && !t.carried);
        t.min = n;
        t.max = n + (mayBeSent ? 1 : 0);
      }
    }
  };
  const settle = async (
    call: PendingCall,
    how: "deliver" | "execute" | "fail" | "lose" | "loseUnknown"
  ) => {
    const en = entityOfCall(call);
    const old = lineageOfCall.get(call) !== lineage[en];
    if (how === "fail" || how === "lose" || how === "loseUnknown") {
      if (how === "fail" && call.method === "push" && call.executed) {
        throw new Error("a push applied on the server is failed by 'lose'");
      }
      const marker = markerOf(call);
      if (how === "fail") {
        count(
          call.executed
            ? `lost ${call.method} response`
            : `failed ${call.method}`
        );
        for (const token of tokensOfCall(call)) {
          const t = tokens.get(token);
          if (t) t.carrierFailed = true;
        }
      } else {
        if (!call.executed) {
          await call.executeOnServer();
          await recordSnapshot(en);
        }
        if (call.serverError === undefined) {
          count(
            how === "lose" ? "lost-after-apply push" : "unknown-result push"
          );
          if (how === "loseUnknown") unknownSeen[en] = true;
          for (const token of tokensOfCall(call)) {
            const t = tokens.get(token);
            if (t) {
              // H7: sent again, applied again; with dedup (ADR-0012) the
              // server skips it: still at most once on the server. Head may
              // show it twice either way (pulled into origin while still
              // in the commits, until the resend is answered).
              if (!dedup) t.max += 1;
              t.relaxed = true;
            }
          }
        }
      }
      if (old) {
        count(`failed old-lineage ${call.method}`);
        count("failed old-lineage request");
        lineageChecks.push({
          en,
          marker,
          method: call.method,
          unreachedBefore: unreachedOf(en),
        });
      }
      inflight.splice(inflight.indexOf(call), 1);
      call.fail(
        how === "loseUnknown"
          ? internalServerError(`Internal server error ${marker}`)
          : networkFailed(`Network failed ${marker}`)
      );
      return;
    }
    if (!call.executed) {
      await call.executeOnServer();
      if (call.method === "push") await recordSnapshot(en);
    }
    if (how === "deliver") {
      count(`delivered ${call.method}`);
      const result = call.serverResult;
      if (call.method === "push" && result?.duplicateOperationIds?.length > 0) {
        count("deduplicated push");
      }
      if (call.method === "push" && result?.hasEntity) {
        count("full-entity push response");
        meet("H1'", en);
      }
      if (call.method === "pull" && result && !result.pulled) {
        count("full-entity pull response");
      }
      if (
        call.method === "pull" &&
        result &&
        !result.pulled &&
        (infoOf(en)?.commits.length ?? 0) > 0
      ) {
        meet("H5", en);
      }
      inflight.splice(inflight.indexOf(call), 1);
      call.release();
    } else {
      count(`held ${call.method}`);
    }
  };
  const pick = (
    n: number,
    filter: (c: PendingCall) => boolean = () => true
  ) => {
    const candidates = inflight.filter(filter);
    return candidates.length === 0
      ? undefined
      : candidates[n % candidates.length];
  };

  const commitToken = (i: number, en: E, armed: boolean) => {
    const followed = infoOf(en) !== undefined;
    tokens.set(tokenOf(i), {
      e: en,
      armed,
      min: followed ? 1 : 0,
      max: followed ? 1 : 0,
      relaxed: false,
      carrierFailed: false,
      carried: false,
    });
    return { $push: { tags: tokenOf(i) } };
  };

  const step = async (i: number, command: Command) => {
    if (
      ["repush", "push", "pull", "commitAndPush", "pushAndCommit"].includes(
        command.t
      )
    ) {
      for (const en of ("e" in command ? [command.e] : [0, 1]) as E[]) {
        if (unreachedOf(en).length > 0) meet("H8", en);
        if (inflight.some((c) => entityOfCall(c) === en)) {
          meet("H3/H4/H11", en);
          count("overlap");
        }
      }
    }
    const where = (en: E) => ({ entityName: ENTITY, id: ids[en] });
    switch (command.t) {
      case "commit": {
        if (pushAndCommitting.get(command.e)) meet("H9", command.e);
        const operation = commitToken(i, command.e, true);
        track(i, () =>
          dispatch(
            actions.commit({ ...where(command.e), operation }),
            command.e
          )
        );
        break;
      }
      case "push":
        track(i, () => dispatch(actions.push(where(command.e)), command.e));
        break;
      case "commitAndPush": {
        if (pushAndCommitting.get(command.e)) meet("H9", command.e);
        const operation = commitToken(i, command.e, true);
        track(i, () =>
          dispatch(
            actions.commitAndPush({ ...where(command.e), operation }),
            command.e
          )
        );
        break;
      }
      case "pushAndCommit": {
        const operation = commitToken(i, command.e, false);
        const token = tokens.get(tokenOf(i))!;
        const action = actions.pushAndCommit({
          ...where(command.e),
          operation,
        });
        const p = track(i, () => dispatch(action, command.e));
        /** Refused (not sent) because an earlier push's result is unknown. */
        let refused = false;
        // The operation is committed only with a successful push ("if push
        // failed, the commit is not applied"): when it has settled, it is on
        // the server or local, or it was dropped with a push that failed
        // before reaching the server, or discarded by a re-follow /
        // unfollow (min 0), or refused because an earlier push of the entity
        // has an unknown result.
        const arm = async () => {
          token.armed = true;
          const n = await serverCount(command.e, tokenOf(i));
          if (isLocal(command.e, tokenOf(i)) || n > 0) return;
          if (token.carrierFailed || token.min === 0 || refused) {
            token.min = 0;
            token.max = 0;
            count("pushAndCommit dropped with its push");
          } else if (check) {
            throw new Error(
              `pushAndCommit ${tokenOf(
                i
              )} dropped although its push was neither failed nor discarded`
            );
          }
        };
        pushAndCommitting.set(
          command.e,
          (pushAndCommitting.get(command.e) ?? 0) + 1
        );
        const onSettled = () => {
          refused = !token.carried && refusedTags.has(action.tag);
          if (refused) count("pushAndCommit refused (unknown push)");
          pushAndCommitting.set(
            command.e,
            pushAndCommitting.get(command.e)! - 1
          );
          pendingArms.push(arm());
        };
        Promise.resolve(p).then(onSettled, onSettled);
        break;
      }
      case "pull":
        track(i, () => dispatch(actions.pull(where(command.e)), command.e));
        break;
      case "repush":
        track(i, () => dispatch(actions.repush()));
        break;
      case "follow": {
        const list = snapshots[command.e];
        const snapshot = list[command.k % list.length];
        count(
          snapshot === list[list.length - 1] ? "follow latest" : "follow older"
        );
        if (inflight.some((c) => entityOfCall(c) === command.e)) {
          meet("H6", command.e);
        }
        if (unreachedOf(command.e).length > 0) meet("H8", command.e);
        await markDiscarded(command.e);
        lineage[command.e] += 1;
        replaced.push(command.e);
        track(i, () =>
          dispatch(
            actions.follow(ENTITY, snapshot.entity as any, snapshot.versionId),
            command.e
          )
        );
        break;
      }
      case "unfollow":
        if (inflight.some((c) => entityOfCall(c) === command.e)) {
          meet("H6", command.e);
        }
        if (unreachedOf(command.e).length > 0) meet("H8", command.e);
        await markDiscarded(command.e);
        lineage[command.e] += 1;
        replaced.push(command.e);
        track(i, () =>
          dispatch(actions.unfollow(ENTITY, ids[command.e]), command.e)
        );
        break;
      case "patch": {
        const list = diffs[command.e];
        if (list.length === 0) {
          settled[i] = "skipped";
          break;
        }
        const diff = list[command.k % list.length];
        meet("H2", command.e);
        const before = infoOf(command.e)?.versionId;
        track(i, () => dispatch(actions.patch(diff), command.e));
        await flush();
        if (
          before !== undefined &&
          infoOf(command.e)?.versionId === diff.versionId &&
          before !== diff.versionId
        ) {
          count("patch applied");
        }
        break;
      }
      case "foreign": {
        const operation = { $push: { tags: foreignTokenOf(i) } };
        const result = await server.updateById({
          entityName: ENTITY,
          id: ids[command.e],
          operation,
        });
        diffs[command.e].push({
          entityName: ENTITY,
          id: ids[command.e],
          versionId: result.versionId,
          prevVersionId: result.prevVersionId,
          operation,
        });
        await recordSnapshot(command.e);
        settled[i] = "server";
        count("foreign update");
        break;
      }
      case "resolveUnknown":
        if (unknownSeen[command.e]) count("resolveUnknown after unknown");
        track(i, () =>
          dispatch(
            actions.resolveUnknown(
              where(command.e),
              command.retry ? "retry" : "discard"
            ),
            command.e
          )
        );
        break;
      case "deliver":
      case "execute":
      case "fail":
      case "lose": {
        // Per entity, so that one entity's requests do not shift the choice
        // among the other's (the legacy comparison is per entity).
        const mine = (c: PendingCall) => entityOfCall(c) === command.e;
        const call =
          command.t === "fail"
            ? pick(
                command.k,
                (c) => mine(c) && !(c.method === "push" && c.executed)
              )
            : command.t === "execute"
              ? pick(command.k, (c) => mine(c) && !c.executed)
              : command.t === "lose"
                ? pick(command.k, (c) => mine(c) && c.method === "push")
                : pick(command.k, mine);
        if (!call) {
          settled[i] = "skipped";
          break;
        }
        settled[i] = call.method;
        await settle(
          call,
          command.t === "lose"
            ? command.unknown
              ? "loseUnknown"
              : "lose"
            : command.t
        );
        break;
      }
    }
    await afterStep();
  };

  const afterStep = async () => {
    await flush();
    await Promise.all(pendingArms.splice(0));
    takeRequests();
    noteConcurrentRequests();
    const error = state().error;
    const json = JSON.stringify(error ?? null);
    if (json !== lastErrorJson) {
      lastErrorJson = json;
      const en = error ? entityOfTag.get(error.actionTag) : undefined;
      if (en !== undefined) lastError[en] = String(error.type ?? "error");
    }
  };

  /** The step kinds whose settling is projected (per entity). */
  const SETTLED_PROJECTED = new Set([
    "commit",
    "push",
    "commitAndPush",
    "pushAndCommit",
    "pull",
    "follow",
    "unfollow",
    "patch",
  ]);
  /** `upTo`: the steps run so far. */
  const observe = async (upTo: number) => {
    const projection = async (en: E) => {
      const info = infoOf(en);
      return {
        entity: info
          ? {
              origin: info.origin,
              versionId: info.versionId,
              commits: info.commits,
            }
          : null,
        unreached: (state().unreachedCommits ?? [])
          .filter((c: any) => c.id === ids[en])
          .map((c: any) => ({
            entityName: c.entityName,
            id: c.id,
            commitCount: c.commitCount,
          })),
        error: lastError[en],
        settled: commands
          .map((c, i) =>
            i < upTo && "e" in c && c.e === en && SETTLED_PROJECTED.has(c.t)
              ? `${i}:${(settled[i] ?? "").split(":")[0]}`
              : undefined
          )
          .filter((s) => s !== undefined),
        server: (await serverDoc(en)).entity,
        network: inflight
          .filter((c) => entityOfCall(c) === en)
          .map((c) => ({
            method: c.method,
            payload: c.payload,
            executed: c.executed,
          })),
      };
    };
    projections.push(
      structuredClone([await projection(0), await projection(1)])
    );
    preconditions.push([...met].sort());
  };

  const checkInvariants = async (label: string) => {
    if (!check) return;
    const local = state();
    for (const { en, marker, method, unreachedBefore } of lineageChecks.splice(
      0
    )) {
      expect(
        String(local.error?.message ?? ""),
        `${label}: the failure of an older-lineage ${method} of entity ${en} (${marker}) was recorded as the error`
      ).not.toContain(marker);
      const added = unreachedOf(en).filter((u) => !unreachedBefore.includes(u));
      expect(
        added,
        `${label}: the failure of an older-lineage ${method} of entity ${en} (${marker}) added unreachedCommits`
      ).toEqual([]);
    }
    for (const en of replaced.splice(0)) {
      expect(
        unreachedOf(en),
        `${label}: unreachedCommits entries of entity ${en} kept after it was followed again / unfollowed (N4)`
      ).toEqual([]);
    }
    for (const en of [0, 1] as E[]) {
      const info = infoOf(en);
      const { entity: onServer } = await serverDoc(en);
      for (const token of new Set(onServer.tags)) {
        const t = tokens.get(token);
        expect(
          occurrences(onServer.tags, token),
          `${label}: ${token} on the server more often than allowed`
        ).toBeLessThanOrEqual(t ? t.max : 1);
      }
      if (!info) continue;
      const snapshot = snapshots[en].find(
        (s) => s.versionId === info.versionId
      );
      expect(
        snapshot,
        `${label}: entity ${en} has a versionId the server never had`
      ).toBeDefined();
      expect(
        info.origin,
        `${label}: entity ${en} origin != server snapshot at versionId`
      ).toEqual(snapshot!.entity);
      const head = LocalStateFinder.getHeadEntity(local, {
        entityName: ENTITY,
        id: ids[en],
      } as any) as Doc;
      const expectedHead =
        info.commits.length === 0
          ? info.origin
          : update(info.origin, ...info.commits);
      expect(
        head,
        `${label}: entity ${en} head != update(origin, ...commits)`
      ).toEqual(expectedHead);
      for (const token of new Set(head.tags)) {
        if (tokens.get(token)?.relaxed) continue;
        expect(
          occurrences(head.tags, token),
          `${label}: ${token} twice in head of entity ${en}`
        ).toBe(1);
      }
    }
    for (const [token, t] of tokens) {
      if (t.min === 0 || !t.armed) continue;
      expect(
        isLocal(t.e, token) || (await serverCount(t.e, token)) > 0,
        `${label}: commit ${token} lost (neither on the server nor local)`
      ).toBe(true);
    }
  };

  store.subscribe(() => {
    const error = state().error;
    if (isPushResultUnknownError(error)) refusedTags.add(error.actionTag);
  });
  await store.dispatch(actions.useEntities([ENTITY]));
  for (const en of [0, 1] as E[]) {
    const { versionId, entity } = snapshots[en][0];
    await store.dispatch(actions.follow(ENTITY, entity as any, versionId));
  }
  await flush();

  for (let i = 0; i < commands.length; i++) {
    await step(i, commands[i]);
    await checkInvariants(`after step ${i} (${JSON.stringify(commands[i])})`);
    steps.push(structuredClone(state()));
    await observe(i + 1);
  }

  // Drain: answer everything, resolve unknown pushes, then repush, push and
  // pull each entity.
  const drain = async () => {
    for (let round = 0; round < 50; round++) {
      await afterStep();
      if (inflight.length === 0) return;
      await settle(inflight[0], "deliver");
    }
    throw new Error("the network did not drain");
  };
  await drain();
  await checkInvariants("after draining the network");
  for (const en of [0, 1] as E[]) {
    if (!unknownSeen[en] || !infoOf(en)) continue;
    track(commands.length + 5 + en, () =>
      dispatch(
        actions.resolveUnknown({ entityName: ENTITY, id: ids[en] }, "discard"),
        en
      )
    );
    await drain();
  }
  for (const en of [0, 1] as E[]) {
    if (unreachedOf(en).length > 0) meet("H8", en);
  }
  track(commands.length, () => dispatch(actions.repush()));
  await drain();
  for (const en of [0, 1] as E[]) {
    if (!infoOf(en)) continue;
    track(commands.length + 1 + en * 2, () =>
      dispatch(actions.push({ entityName: ENTITY, id: ids[en] }), en)
    );
    await drain();
    track(commands.length + 2 + en * 2, () =>
      dispatch(actions.pull({ entityName: ENTITY, id: ids[en] }), en)
    );
    await drain();
  }
  await flush();
  await observe(commands.length);
  await checkInvariants("after draining");
  if (check) {
    for (const en of [0, 1] as E[]) {
      const info = infoOf(en);
      if (!info) continue;
      const doc = await serverDoc(en);
      expect(info.commits, `entity ${en}: commits left after draining`).toEqual(
        []
      );
      expect(info.versionId, `entity ${en}: versionId after draining`).toBe(
        doc.versionId
      );
      expect(info.origin, `entity ${en}: origin after draining`).toEqual(
        doc.entity
      );
    }
    for (const [token, t] of tokens) {
      const n = await serverCount(t.e, token);
      expect(
        n >= t.min && n <= t.max,
        `commit ${token} on the server ${n} times after draining, expected [${t.min}, ${t.max}]`
      ).toBe(true);
    }
  }

  const compared = {
    steps,
    settled: [...settled],
    final: structuredClone(state()),
    server: structuredClone(base.dbClient.entityState),
    requests: controllable.all.map((c) => ({ method: c.method, args: c.args })),
  };
  return {
    compared: built.translateOutcome
      ? (built.translateOutcome(compared as any) as any)
      : compared,
    projections,
    preconditions,
  };
}

/**
 * A Redux store with the frozen v4.2.0 middleware (and the current reducer,
 * which handles the same `phenyl/assign` / `phenyl/reset` actions).
 */
function createLegacyStore(transport: any): {
  store: any;
  translateOutcome?: undefined;
} {
  const { reducer } = createRedux<any>({ client: transport });
  const store = createStore(
    combineReducers({ phenyl: reducer as any }),
    applyMiddleware(createLegacyMiddleware<any>({ client: transport }))
  );
  return { store };
}

/** An unmarked InternalServer error: the server may have applied the push. */
function internalServerError(message: string) {
  const e: any = new Error(message);
  e.type = "InternalServer";
  e.at = "server";
  return e;
}

/** The token of a commit (`{ $push: { tags: token } }`). */
function tokenOfOperation(operation: any): string | undefined {
  return operation?.$push?.tags;
}

const DIFFERENTIAL_FRONT_ENDS: FrontEnd[] = [
  "redux",
  "client",
  "reduxClientOwnTags",
];

async function checkSequence(commands: Command[], options: RunOptions = {}) {
  const outcomes: RunOutcome[] = [];
  for (const frontEnd of DIFFERENTIAL_FRONT_ENDS) {
    try {
      outcomes.push(await runSequence(frontEnd, commands, true, options));
    } catch (error: any) {
      if (error && typeof error.message === "string") {
        error.message = `[${frontEnd} front-end] ${error.message}`;
      }
      throw error;
    }
  }
  const reference = normalizeForComparison([outcomes[0].compared] as any);
  outcomes.slice(1).forEach((outcome, i) => {
    expect(
      normalizeForComparison([outcome.compared] as any),
      `${DIFFERENTIAL_FRONT_ENDS[i + 1]} front-end vs redux front-end`
    ).toEqual(reference);
  });
}

/**
 * Runs `commands` through the fixed middleware (Redux) and the frozen v4.2.0
 * middleware in lockstep, and returns the bug classes whose precondition was
 * met on an entity when its projections first differed; `[]` when they never
 * differ. Throws ("unexpected") when an entity's projections differ with no
 * precondition met on that entity.
 */
async function classifyAgainstLegacy(
  commands: Command[],
  onPreconditionFree?: () => void
): Promise<string[]> {
  const fixed = await runSequence("redux", commands);
  const legacy = await runSequence("legacy", commands, false);
  const last = fixed.preconditions.length - 1;
  if (
    fixed.preconditions[last].length === 0 &&
    legacy.preconditions[last].length === 0
  ) {
    // No precondition met at all: must agree at every step (checked below).
    onPreconditionFree?.();
  }
  const classes = new Set<string>();
  for (const en of [0, 1]) {
    // Normalized per entity: the placeholders of one entity's values do not
    // depend on the other entity's.
    const a = normalizeForComparison(
      fixed.projections.map((p) => p[en]) as any
    ) as unknown[];
    const b = normalizeForComparison(
      legacy.projections.map((p) => p[en]) as any
    ) as unknown[];
    const first = a.findIndex(
      (p, i) => JSON.stringify(p) !== JSON.stringify(b[i])
    );
    if (first < 0) continue;
    const met = [
      ...new Set(
        [...fixed.preconditions[first], ...legacy.preconditions[first]]
          .filter((c) => c.endsWith(`@${en}`))
          .map((c) => c.slice(0, c.lastIndexOf("@")))
      ),
    ];
    if (met.length === 0) {
      const at = first < commands.length ? `step ${first}` : "draining";
      const [fx, lg] = [a[first], b[first]] as Record<string, unknown>[];
      const differing = Object.keys(fx)
        .filter((key) => JSON.stringify(fx[key]) !== JSON.stringify(lg[key]))
        .map(
          (key) =>
            `${key}: legacy ${JSON.stringify(lg[key])}, fixed ${JSON.stringify(
              fx[key]
            )}`
        );
      expect(
        lg,
        `unexpected divergence of entity ${en} from the v4.2.0 middleware at ${at} (no known bug class's precondition met on it): ${differing.join(
          "; "
        )}`
      ).toEqual(fx);
    }
    for (const c of met) classes.add(c);
  }
  return [...classes].sort();
}

describe("random operation sequences: the v4.2.0 middleware differs only in known bug classes", () => {
  it("hand-written sequences: agreement, and divergences with their class", async () => {
    // No precondition: the same entities, server and network at every step.
    expect(
      await classifyAgainstLegacy([
        { t: "commit", e: 0 },
        { t: "push", e: 0 },
        { t: "deliver", e: 0, k: 0 },
        { t: "foreign", e: 1 },
        { t: "pull", e: 1 },
        { t: "deliver", e: 1, k: 0 },
        { t: "commitAndPush", e: 1 },
        { t: "fail", e: 1, k: 0 },
      ])
    ).toEqual([]);
    // A push queued behind a pull reads the commits made meanwhile.
    expect(
      await classifyAgainstLegacy([
        { t: "pull", e: 0 },
        { t: "push", e: 0 },
        { t: "commit", e: 0 },
        { t: "deliver", e: 0, k: 0 },
      ])
    ).toEqual(["H3/H4/H11"]);
    // H2: legacy patch moves the versionId only.
    expect(
      await classifyAgainstLegacy([
        { t: "foreign", e: 0 },
        { t: "patch", e: 0, k: 0 },
      ])
    ).toEqual(["H2"]);
    // Per entity: entity 1 diverges (H2) while entity 0 meets no
    // precondition and must agree.
    expect(
      await classifyAgainstLegacy([
        { t: "foreign", e: 1 },
        { t: "patch", e: 1, k: 0 },
        { t: "commitAndPush", e: 0 },
        { t: "deliver", e: 0, k: 0 },
      ])
    ).toEqual(["H2"]);
    // N4: a re-follow drops the entity's unreachedCommits entry.
    expect(
      await classifyAgainstLegacy([
        { t: "commitAndPush", e: 0 },
        { t: "fail", e: 0, k: 0 },
        { t: "follow", e: 0, k: 0 },
      ])
    ).toEqual(["H8"]);
  });

  it(
    `random sequences (${NUM_RUNS} runs)`,
    async () => {
      const histogram: Record<string, number> = {};
      let preconditionFree = 0;
      await fc.assert(
        fc.asyncProperty(sequenceArb(true), async (commands) => {
          const classes = await classifyAgainstLegacy(commands, () => {
            preconditionFree += 1;
          });
          const key = classes.length === 0 ? "agree" : classes.join("+");
          histogram[key] = (histogram[key] ?? 0) + 1;
        }),
        { numRuns: NUM_RUNS, seed: SEED }
      );
      // eslint-disable-next-line no-console
      console.log(
        `legacy (seed ${SEED}): ${preconditionFree} of ${NUM_RUNS} sequences met no precondition (and agreed at every step); first divergences: ${JSON.stringify(
          histogram
        )}`
      );
      expect(preconditionFree).toBeGreaterThan(0);
    },
    TIMEOUT
  );
});

/**
 * The minimum number of times the random run must reach each branch
 * (non-vacuity), per 100 runs, summed over the three front-ends (so 3 is
 * one sequence). Measured over 40 seeds at 100 runs (lowest: held push 36,
 * patch applied 39, follow older 21, overlap 438, lost-after-apply 12,
 * unknown-result 15; means: 58, 58, 45, 565, 34, 32, and 14 failed
 * old-lineage pushes, about as many pulls), these are about half of the
 * lowest, or one sequence.
 */
const MINIMUM_PER_100_RUNS: Record<string, number> = {
  "held push": 15,
  "patch applied": 15,
  "follow older": 9,
  overlap: 200,
  "lost-after-apply push": 3,
  "unknown-result push": 3,
  "failed old-lineage request": 3,
};

describe("random operation sequences: front-ends agree and the invariants hold", () => {
  it("hand-written sequences reach every branch", async () => {
    resetReached();
    const examples: Command[][] = [
      // A commit while its push is held on the server; a foreign update; then answers.
      [
        { t: "commit", e: 0 },
        { t: "push", e: 0 },
        { t: "execute", e: 0, k: 0 },
        { t: "commit", e: 0 },
        { t: "foreign", e: 0 },
        { t: "pull", e: 0 },
        { t: "deliver", e: 0, k: 0 },
        { t: "deliver", e: 0, k: 0 },
        { t: "follow", e: 1, k: 0 },
      ],
      // A failed push, repush; a pull executed on the server, then lost.
      [
        { t: "commitAndPush", e: 1 },
        { t: "fail", e: 1, k: 0 },
        { t: "repush" },
        { t: "pull", e: 0 },
        { t: "execute", e: 0, k: 0 },
        { t: "fail", e: 0, k: 0 },
        { t: "deliver", e: 1, k: 0 },
      ],
      // Patch with the server's VersionDiff; re-follow older; unfollow.
      [
        { t: "foreign", e: 0 },
        { t: "patch", e: 0, k: 0 },
        { t: "commit", e: 0 },
        { t: "pushAndCommit", e: 0 },
        { t: "follow", e: 0, k: 0 },
        { t: "deliver", e: 0, k: 0 },
        { t: "unfollow", e: 1 },
        { t: "commit", e: 1 },
      ],
      // A push made stale by a patch while in flight (found by mutating
      // sync-core's stale-push check).
      [
        { t: "foreign", e: 0 },
        { t: "commitAndPush", e: 0 },
        { t: "patch", e: 0, k: 0 },
        { t: "deliver", e: 0, k: 0 },
      ],
      // A pull made stale by a patch while in flight (found by mutating
      // sync-core's stale-pull check).
      [
        { t: "foreign", e: 1 },
        { t: "pull", e: 1 },
        { t: "patch", e: 1, k: 0 },
        { t: "commit", e: 0 },
      ],
      // A push failed after a re-follow (older lineage): no error, no
      // unreachedCommits entry (found by making isSameLineage ignore the
      // generation).
      [
        { t: "commitAndPush", e: 0 },
        { t: "follow", e: 0, k: 0 },
        { t: "commit", e: 0 },
        { t: "fail", e: 0, k: 0 },
      ],
      // H7: a push applied on the server whose response is lost; repush
      // sends it again.
      [
        { t: "commitAndPush", e: 1 },
        { t: "lose", e: 1, k: 0, unknown: false },
        { t: "repush" },
        { t: "deliver", e: 1, k: 0 },
      ],
      // A result-unknown push: verified by a pull (applied: still unknown),
      // pushes refused, then resolveUnknown.
      [
        { t: "commitAndPush", e: 0 },
        { t: "execute", e: 0, k: 0 },
        { t: "lose", e: 0, k: 0, unknown: true },
        { t: "deliver", e: 0, k: 0 },
        { t: "commitAndPush", e: 0 },
        { t: "resolveUnknown", e: 0, retry: false },
        { t: "deliver", e: 0, k: 0 },
        { t: "pushAndCommit", e: 0 },
      ],
    ];
    for (const commands of examples) await checkSequence(commands);
    for (const branch of [
      "delivered push",
      "delivered pull",
      "held push",
      "failed push",
      "lost pull response",
      "foreign update",
      "patch applied",
      "follow older",
      "follow latest",
      "failed old-lineage push",
      "lost-after-apply push",
      "unknown-result push",
      "resolveUnknown after unknown",
    ]) {
      expect(
        reached[branch] ?? 0,
        `branch "${branch}" never reached`
      ).toBeGreaterThan(0);
    }
  });

  it(
    `random sequences (${NUM_RUNS} runs)`,
    async () => {
      // eslint-disable-next-line no-console
      console.log(
        `random-operation-sequences: seed ${SEED}, ${NUM_RUNS} runs (PHENYL_PROPERTY_SEED / PHENYL_PROPERTY_RUNS)`
      );
      resetReached();
      try {
        await fc.assert(
          fc.asyncProperty(sequenceArb(false), (commands) =>
            checkSequence(commands)
          ),
          {
            numRuns: NUM_RUNS,
            seed: SEED,
          }
        );
        // Below 100 runs the counts are too small for minimums.
        const minimums = NUM_RUNS >= 100 ? MINIMUM_PER_100_RUNS : {};
        for (const [branch, minimum] of Object.entries(minimums)) {
          expect(
            reached[branch] ?? 0,
            `branch "${branch}" reached fewer than ${minimum} times per 100 runs (seed ${SEED}): ${JSON.stringify(
              reached
            )}`
          ).toBeGreaterThanOrEqual(Math.ceil((minimum * NUM_RUNS) / 100));
        }
      } finally {
        // eslint-disable-next-line no-console
        console.log(`branches reached: ${JSON.stringify(reached)}`);
      }
    },
    TIMEOUT
  );
});

/**
 * Non-vacuity of the dedup mode, per 100 runs (summed over the three
 * front-ends): the H7 branches, and resends the server deduplicated.
 */
const DEDUP_MINIMUM_PER_100_RUNS: Record<string, number> = {
  "lost-after-apply push": 3,
  "unknown-result push": 3,
  "deduplicated push": 3,
};

describe("random operation sequences with server-side deduplication (ADR-0012): every token reaches the server at most once", () => {
  // The same harness with operation ids on the wire ("auto"): the H7
  // exemption is removed (a push lost after it was applied does not raise
  // the bound of its tokens), so a token on the server twice fails, and
  // after draining every token is on the server exactly once (unless
  // dropped or discarded, as without dedup).
  it("hand-written sequences: lost after apply, unknown result, resolveUnknown retry", async () => {
    resetReached();
    const examples: Command[][] = [
      // H7: lost after apply, then repush (deduplicated).
      [
        { t: "commitAndPush", e: 1 },
        { t: "lose", e: 1, k: 0, unknown: false },
        { t: "repush" },
        { t: "deliver", e: 1, k: 0 },
      ],
      // H7 with a commit on top: the resend applies only the new commit.
      [
        { t: "commitAndPush", e: 0 },
        { t: "lose", e: 0, k: 0, unknown: false },
        { t: "commit", e: 0 },
        { t: "push", e: 0 },
        { t: "deliver", e: 0, k: 0 },
      ],
      // Dedup proven, then a result-unknown push: the next push resends it.
      [
        { t: "commitAndPush", e: 0 },
        { t: "deliver", e: 0, k: 0 },
        { t: "commitAndPush", e: 0 },
        { t: "lose", e: 0, k: 0, unknown: true },
        { t: "deliver", e: 0, k: 0 },
        { t: "commitAndPush", e: 0 },
        { t: "deliver", e: 0, k: 0 },
      ],
      // Not proven yet: blocked; resolveUnknown "retry" resends (deduplicated).
      [
        { t: "commitAndPush", e: 1 },
        { t: "lose", e: 1, k: 0, unknown: true },
        { t: "deliver", e: 1, k: 0 },
        { t: "resolveUnknown", e: 1, retry: true },
        { t: "push", e: 1 },
        { t: "deliver", e: 1, k: 0 },
      ],
    ];
    for (const commands of examples) {
      await checkSequence(commands, { dedup: true });
    }
    for (const branch of [
      "lost-after-apply push",
      "unknown-result push",
      "deduplicated push",
    ]) {
      expect(
        reached[branch] ?? 0,
        `branch "${branch}" never reached`
      ).toBeGreaterThan(0);
    }
  });

  it(
    `random sequences (${NUM_RUNS} runs)`,
    async () => {
      // eslint-disable-next-line no-console
      console.log(
        `random-operation-sequences (dedup): seed ${SEED}, ${NUM_RUNS} runs (PHENYL_PROPERTY_SEED / PHENYL_PROPERTY_RUNS)`
      );
      resetReached();
      try {
        await fc.assert(
          fc.asyncProperty(sequenceArb(false), (commands) =>
            checkSequence(commands, { dedup: true })
          ),
          { numRuns: NUM_RUNS, seed: SEED }
        );
        const minimums =
          NUM_RUNS >= 100
            ? { ...MINIMUM_PER_100_RUNS, ...DEDUP_MINIMUM_PER_100_RUNS }
            : {};
        for (const [branch, minimum] of Object.entries(minimums)) {
          expect(
            reached[branch] ?? 0,
            `branch "${branch}" reached fewer than ${minimum} times per 100 runs (seed ${SEED}): ${JSON.stringify(
              reached
            )}`
          ).toBeGreaterThanOrEqual(Math.ceil((minimum * NUM_RUNS) / 100));
        }
      } finally {
        // eslint-disable-next-line no-console
        console.log(`branches reached (dedup): ${JSON.stringify(reached)}`);
      }
    },
    TIMEOUT
  );
});
