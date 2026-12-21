import {
  CommitAction,
  CommitBatchActionPayload,
  CommitBatchCommit,
  PatchAction,
  GeneralTypeMap,
  UnfollowAction,
  UserEntityNameOf,
  EntityNameOf,
  DeleteActionOf,
  LoginActionOf,
  LogoutActionOf,
  PushAndCommitActionOf,
  SetSessionActionOf,
  LocalStateOf,
  UseEntitiesActionOf,
  CommitAndPushActionOf,
  PushActionPayloadOf,
  FollowActionOf,
  FollowAllActionOf,
  PullActionOf,
  ResponseEntityOf,
  Session,
  UnreachedCommit,
} from "@phenylene/interfaces";
import { GeneralUpdateOperation, update } from "sp2";
import { createError } from "@phenylene/utils";
import {
  applyPullResult,
  applyPushResult,
  classifyRebase,
  commitIdsOf,
  overlappingPaths,
  removeOwnOperations,
  confirmedCommitIds,
  EntitySyncState,
  isTrustedOperationId,
  planPush,
  PullResult,
  PushResult,
  removeCommitsByIds,
  SentPush,
} from "@phenylene/sync-core";
import { LocalStateUpdater } from "./local-state-updater.js";
import { LocalStateFinder } from "./local-state-finder.js";
import { entityKey, fromEntityKey, KeyedQueue } from "./keyed-queue.js";
import {
  entityInfoToOperation,
  originChangeToOperation,
  toSyncState,
  toVersionDiffInput,
} from "./sync-core-adapter.js";
import { Lineages, SessionMark } from "./lineage.js";
import {
  addUnreachedCommitIds,
  commitWithId,
  ConfirmedOperations,
  defaultCreateOperationId,
  readWithIds,
} from "./operation-ids.js";
import {
  FollowUpPullOutcome,
  PushTask,
  withPushedOperation,
} from "./push-task.js";
import {
  deleteLateFailureError,
  deleteTimedOutError,
  isDeleteResultUnknownError,
  isPushResultUnknownError,
  FOLLOW_UP_PULL_ERROR_PREFIX,
  isServerError,
  provenNotAppliedError,
  isServerRejection,
  isUnknownServerFailure,
  deleteServerFailureUnknownError,
  pushServerFailureUnknownError,
  pushLateFailureError,
  pushMalformedResponseError,
  pushRefusedError,
  pushResultWriteUnknownError,
  pushTimedOutError,
  followUpPullError,
  MAX_STALE_PUSH_PULL_ATTEMPTS,
  raceTimeout,
  requestTimeoutError,
  settle,
  Settled,
  settleSync,
  TIMED_OUT,
  toError,
} from "./settle.js";
import { blocksPush, UnknownPush, UnknownPushes } from "./unknown-pushes.js";
import { SyncEngineOptions, SyncTransport, SyncWriter } from "./types.js";
import {
  hasStrongDefaultOperationIds,
  isWeakOperationId,
} from "./operation-id-generator.js";
import { OperationOutcome } from "./outcome.js";
import {
  TransactionAbortedError,
  TransactionWriteError,
} from "./transaction.js";
import {
  failureEvent,
  rebaseEvent,
  summarizeSyncError,
  SyncConflict,
  SyncEvent,
  SyncEventHub,
} from "./sync-events.js";
import {
  DevtoolsEvent,
  DevtoolsHub,
  DevtoolsOperationName,
  DevtoolsRequestEvent,
  DevtoolsSnapshot,
  summarizeResult,
} from "./devtools-events.js";

/**
 * The sync engine: performs the requests of the sync operations through a
 * `SyncTransport` and writes their results to the LocalState through a
 * `SyncWriter`. It holds no state of its own besides the per-entity queue,
 * the lineage bookkeeping and the registry of operation ids the server is
 * known to have applied (`dropConfirmedCommits`); the LocalState is read
 * with `getState()`.
 * Framework-independent: `@phenylene/redux` is a thin adapter over it.
 *
 * Every write is computed from the state read in the same synchronous
 * stretch (no await between reading the state and the write), so nothing
 * written meanwhile (e.g. by a re-entrant operation) is overwritten.
 *
 * Network operations on the same entity (push, commitAndPush, pushAndCommit,
 * repush, pull, delete) are serialized per entity: an operation starts only
 * after the previous one on the same entity has finished (including the
 * follow-up pull of a stale push response). With nothing in progress for the
 * entity, it starts synchronously in the call, as before. Local operations
 * (commit, follow, patch, ...) are never queued.
 *
 * Lineage (generation) rule: the engine keeps a private generation per
 * entity, changed whenever the application replaces or removes the entity
 * info (follow, followAll, setSession / login with a user whose info is
 * replaced, see `sessionOps`, unfollow, delete success, logout, reset). A
 * network task captures the generation when it reads the commits it sends. If the generation has changed when the
 * response (or failure) arrives, the response belongs to an older lineage and
 * is discarded: no commit is confirmed or removed, origin is not touched and
 * no error / offline / unreachedCommits entry is recorded; the network request
 * tag is removed. When a *successful* push response is discarded and the
 * entity is still followed and no logout / reset happened since the push was
 * sent (re-followed with a possibly older snapshot), the entity is caught up by pulls in the new lineage within
 * the same queued task (see `catchUpAfterDiscardedPush`). `@phenylene/sync-core` relies on this:
 * its stale path matches the sent operations against the current commits by
 * deep equality, which is only sound within one lineage.
 *
 * Writer exceptions (e.g. a Redux store subscriber that throws: `dispatch`
 * throws it after the reducer has run). Whether the write was applied is
 * decided by the write's own effect (the network request tag it adds or
 * removes; see `writeOrWrap`), not by any state change: a Redux middleware
 * downstream of the engine may change the state with another action and
 * then throw before the write reaches the reducer. A write that was applied:
 * the operation goes on, nothing is recorded in `state.error` (in particular
 * not for a push response the server applied, which an application could
 * otherwise re-commit), and the operation's promise rejects with that
 * exception, as is, once the operation has finished (the first one if
 * several). (A push result write after the tag was already gone in the
 * same session, e.g. `phenyl/replace`, cannot be told apart and is taken as
 * not applied, see `assignPushResult`.) A write that was not applied:
 * before the request, the operation
 * fails with the exception (nothing is sent); for a push response, it is
 * recorded with the push tag as before (the commits stay local although the
 * server applied them; the error tells the application). Their operation
 * ids were recorded as confirmed before the write, so the next push removes
 * them and pulls instead of sending them again (`dropConfirmedCommits`;
 * in memory only: not after a restart of the application).
 * No writer exception becomes an unhandled rejection.
 *
 * So a rejection of push / commitAndPush / pushAndCommit / repush with a
 * writer exception does not mean "not applied": it tells nothing about the
 * push. The request may not have been sent (the tag write did not land), or
 * it was sent and confirmed (no `state.error` for the tag, commits removed),
 * or sent and failed (`state.error.actionTag` is the tag, commits kept); a
 * push failure itself never rejects. Applications recognize such a
 * rejection by the error's identity (their own subscriber's / middleware's
 * exception) and decide on retries from the LocalState (unconfirmed commits
 * stay in `commits`: push them, never re-commit).
 */
export class SyncEngine<TM extends GeneralTypeMap, W> {
  readonly getState: () => LocalStateOf<TM>;
  readonly transport: SyncTransport<TM>;
  readonly writer: SyncWriter<W>;
  /** Generates the operation ids of commits (ADR-0007). */
  readonly createOperationId: () => string;
  private entityQueue = new KeyedQueue();
  /**
   * Sync events and current conflicts (ADR-0015; see `syncEvents`). Not
   * part of the LocalState.
   */
  readonly syncEvents: SyncEventHub;
  /**
   * Developer-tool events (ADR-0016; `onDevtoolsEvent`). Observation
   * only: nothing is built while nothing listens.
   */
  readonly devtools: DevtoolsHub;
  /** Generations and epoch (see the class comment). A renewed lineage drops the entity's conflicts. */
  private lineages = new Lineages((entityName, id) => {
    if (this.devtools.active) {
      this.devtools.queue(
        entityName === undefined || id === undefined
          ? { type: "lineage" }
          : { type: "lineage", entityName, id }
      );
    }
    return entityName === undefined || id === undefined
      ? this.syncEvents.queueClearAll()
      : this.syncEvents.queueClear(entityName, id);
  });
  /**
   * The push in flight per entity (`entityKey`), so that a VersionDiff of
   * it is not taken for a concurrent change (`ownAndUnsent`). Pushes of an
   * entity are serialized, so there is at most one.
   */
  private inFlight = new Map<
    string,
    { generation: string; sent: SentPush; commitCount: number }
  >();
  /**
   * Trusted operation ids (with their operations) of the pushes the server
   * applied, per entity (see `dropConfirmedCommits`). Not reset by logout /
   * reset: see `ConfirmedOperations`. Bounded in entities; an entity with
   * commits in the LocalState is never forgotten (`hasCommits`).
   */
  private confirmed = new ConfirmedOperations(undefined, undefined, (key) =>
    this.hasCommits(key)
  );
  /**
   * The entity (`entityKey`) whose drop-pull failure was recorded with a
   * tag (`dropConfirmedCommits`), so that only a push of that entity with
   * that tag clears it (repush uses one tag for every entry). An entry is
   * forgotten once the operation of that tag has finished with the entity
   * (`forgetDropPullFailure`; for repush, once every entry has been pushed:
   * a later entry of the same entity may still clear it), and on logout /
   * reset.
   */
  private dropPullFailures = new Map<string, string>();
  /**
   * The entities (`entityKey`) whose unknown pushes were given up by
   * `resolveUnknown(..., "retry")`: their next push may resend operations
   * the server already applied after its base, which its result then
   * reports among the server's operations (`echoableOwnOf`). Holds the
   * lineage (generation) of the retry: a renewed lineage (follow,
   * unfollow, delete) ends it. Forgotten by a confirmed push of the
   * entity, by a pull applied to it (its base then includes what the
   * server applied), on unfollow, and on logout / reset.
   */
  private retriedUnknown = new Map<string, string>();
  /**
   * Per-request timeout of the queued requests (`requestTimeoutMs`); none
   * when undefined.
   */
  readonly requestTimeoutMs: number | undefined;
  /**
   * Pushes / deletes whose result is unknown (timed out and not answered
   * yet, or answered without telling: see `UnknownPush`): the entity is
   * not pushed meanwhile (`pushBlocker`, ADR-0009). An entry is removed by
   * a response that resolves it, a pull that verifies it
   * (`verifyAnswered`), or `resolveUnknown`.
   */
  private unknownPushes = new UnknownPushes(
    (key, unknown) => this.stillBlocks(key, unknown),
    (change, key, unknown) => {
      if (!this.devtools.active) return;
      this.devtools.queue({
        type: "unknownBlock",
        change,
        ...unknownBlockOf(key, unknown),
        ...(change === "cleared" && unknown.resolvedByResend
          ? { resolvedByResend: true }
          : {}),
      });
    }
  );

  /**
   * Whether pushes carry `operationIds` (ADR-0012; `operationIdDedup`, and
   * the strength of the id generator): see `operationIdsToSend`.
   */
  readonly sendsOperationIds: boolean;
  /**
   * `operationIdDedup` is `"auto"`: ids made by the `Math.random()`
   * fallback (`isWeakOperationId`) are not sent.
   */
  private readonly skipsWeakOperationIds: boolean;
  /**
   * Whether the server has proven that it deduplicates pushes by operation
   * id: the latest push result for a push with `operationIds` reported
   * them (`appliedOperationIds` / `duplicateOperationIds`). Revoked by a
   * result without them (e.g. a node of an older server). Only then is a
   * push of unknown result resent (`pushBlockerFor`).
   */
  private serverDeduplicates = false;

  /**
   * The outcomes of the operations whose tag is tracked (`trackOutcome`);
   * `undefined` until one is reported.
   */
  private outcomes = new Map<
    string,
    { outcome: OperationOutcome; final: boolean } | undefined
  >();

  constructor(options: SyncEngineOptions<TM, W>) {
    this.getState = options.getState;
    this.transport = options.transport;
    this.syncEvents = new SyncEventHub(options.onSyncListenerError, (event) =>
      this.devtools.queue({ type: "sync", event })
    );
    this.devtools = new DevtoolsHub(options.onSyncListenerError);
    // The queued sync events (and developer-tool events) are delivered
    // right after each write (see `SyncEventHub`), also when the writer
    // throws.
    const writer = options.writer;
    this.writer = {
      apply: (ops) => {
        try {
          return writer.apply(ops);
        } finally {
          this.syncEvents.flush();
          this.devtools.flush();
        }
      },
      reset: () => {
        try {
          return writer.reset();
        } finally {
          this.syncEvents.flush();
          this.devtools.flush();
        }
      },
    };
    this.createOperationId =
      options.createOperationId ?? defaultCreateOperationId;
    const ms = options.requestTimeoutMs;
    if (ms !== undefined && !(Number.isFinite(ms) && ms > 0)) {
      throw new RangeError(
        `requestTimeoutMs must be a positive finite number, got ${ms}`
      );
    }
    this.requestTimeoutMs = ms;
    const dedup = options.operationIdDedup ?? "auto";
    if (dedup !== "auto" && dedup !== "on" && dedup !== "off") {
      throw new RangeError(
        `operationIdDedup must be "auto", "on" or "off", got ${String(dedup)}`
      );
    }
    this.skipsWeakOperationIds = dedup === "auto";
    this.sendsOperationIds =
      dedup === "on" ||
      (dedup === "auto" &&
        options.createOperationId === undefined &&
        hasStrongDefaultOperationIds());
  }

  /**
   * The `operationIds` a push of `sent` carries (ADR-0012), or `undefined`
   * (none sent): ids are sent only when the engine sends ids at all
   * (`sendsOperationIds`) and every sent operation has a trusted id (all or
   * nothing: a legacy id may be shared by two commits, e.g. the output of
   * the public `LocalStateUpdater.commit` dispatched twice, and the server
   * would then skip one of them), unique and of at most 128 characters,
   * not made by the `Math.random()` fallback under `"auto"`
   * (`skipsWeakOperationIds`: they may collide across clients), and none
   * of them is confirmed already: confirmed commits are dropped
   * before a push (`dropConfirmedCommits`), so a confirmed id among the
   * sent ones is on another operation (the ids are misaligned, e.g. the
   * application rewrote the commits): the server would skip that
   * operation (or refuse the push) by its id.
   */
  private operationIdsToSend(
    entityName: EntityNameOf<TM>,
    id: string,
    sent: SentPush | null
  ): string[] | undefined {
    if (!this.sendsOperationIds || sent == null) return undefined;
    const { ids, operations } = sent;
    if (
      ids === undefined ||
      operations.length === 0 ||
      ids.length !== operations.length ||
      new Set(ids).size !== ids.length ||
      !ids.every(
        (opId) =>
          isTrustedOperationId(opId) &&
          opId.length <= 128 &&
          !(this.skipsWeakOperationIds && isWeakOperationId(opId))
      )
    ) {
      return undefined;
    }
    const confirmed = this.confirmedOf(entityName, id);
    if (ids.some((opId) => confirmed.has(opId))) return undefined;
    return ids;
  }

  /**
   * `pushBlocker`, except that once the server has proven that it
   * deduplicates (`serverDeduplicates`), a push that resends every unknown
   * push blocking the entity is not blocked (ADR-0012): each of them
   * `isResendable` by this push (`sent`): it sent its ids on the wire while
   * the server had proven dedup, has no operation outside the commits (not
   * a pushAndCommit) and only trusted ids, all of which this push sends
   * again with ids, from the same base versionId. The server skips what it
   * already applied; a successful result then resolves them
   * (`noteDeduplication`). Any other blocker (a delete, a push sent without
   * ids or before the proof, an entity whose versionId has moved since)
   * blocks as before.
   */
  private pushBlockerFor(
    entityName: EntityNameOf<TM>,
    id: string,
    sent: SentPush | null
  ): UnknownPush | undefined {
    const blocker = this.pushBlocker(entityName, id);
    if (blocker === undefined || !this.serverDeduplicates) return blocker;
    const ids = this.operationIdsToSend(entityName, id, sent);
    if (ids === undefined) return blocker;
    const sending = new Set(ids);
    return this.unknownPushes
      .allBlocking(
        entityKey(entityName, id),
        this.lineages.generationOf(entityName, id),
        commitIdsOf(
          LocalStateFinder.getEntityInfo(this.state, { entityName, id })
        ) ?? []
      )
      .find((unknown) => !isResendable(unknown, sending, sent!.baseVersionId));
  }

  /**
   * After a successful push result of a push that carried `operationIds`:
   * the server proves (or no longer proves) that it deduplicates, and the
   * unknown pushes of the entity that this push resent (every id among the
   * sent ones) are resolved (ADR-0012). With the ids in the result, their
   * operations are applied exactly once. Without them (the push reached a
   * node that does not report them, e.g. an old node of a mixed fleet),
   * they are applied at least once, maybe twice: they are resolved all the
   * same, since their operations are confirmed and will not be sent again
   * (keeping them would block the entity for good, the pull check cannot
   * tell once the version moved). The rollout procedure of the server
   * (`respondWithOperationIds`) keeps clients from resending then.
   */
  private noteDeduplication<EN extends EntityNameOf<TM>>(
    task: PushTask<TM, EN>,
    result: unknown
  ): void {
    const sentIds = task.command.operationIds;
    if (sentIds === undefined) return;
    const { appliedOperationIds: applied, duplicateOperationIds: duplicates } =
      result as {
        appliedOperationIds?: unknown;
        duplicateOperationIds?: unknown;
      };
    this.serverDeduplicates =
      isStringArray(applied) &&
      isStringArray(duplicates) &&
      duplicates.length + applied.length === sentIds.length &&
      [...duplicates, ...applied].every((opId, i) => opId === sentIds[i]);
    const covered = new Set(sentIds);
    const key = entityKey(task.entityName, task.id);
    for (const unknown of [...this.unknownPushes.entriesOf(key)]) {
      // Only a push that resent it is sent while it is registered: it
      // blocks every other push of its lineage (`pushBlockerFor`).
      if (coversUnknownPush(unknown, covered)) {
        unknown.resolvedByResend = true;
        this.unknownPushes.remove(key, unknown);
      }
    }
  }

  /**
   * Records the outcome of the operation of `tag` (push, commitAndPush,
   * pushAndCommit, delete, login; see `OperationOutcome`), to be read with
   * `takeOutcome` once the operation's promise has settled. Call it before
   * the operation. Untracked tags (e.g. those of the Redux adapter) record
   * nothing.
   */
  trackOutcome(tag: string): void {
    this.outcomes.set(tag, undefined);
  }

  /**
   * The outcome of the operation of a tracked `tag` (`nothing` when none
   * was reported: no request was sent), and stops tracking it: a late
   * response does not change it.
   */
  takeOutcome(tag: string): OperationOutcome {
    const reported = this.outcomes.get(tag);
    this.outcomes.delete(tag);
    return reported?.outcome ?? { status: "nothing", tag };
  }

  /**
   * Reports the outcome of the operation of `tag`, if tracked. The last
   * report wins (e.g. "confirmed", then "confirmed" with a follow-up
   * error), unless a report was `final` (a timed-out push: its late
   * response, handled like a timely one, must not change the outcome even
   * if it arrives before `takeOutcome`).
   */
  private report(
    tag: string,
    status: OperationOutcome["status"],
    fields: { error?: unknown; followUpError?: unknown } = {},
    final = false
  ): void {
    if (this.devtools.active) {
      this.instrument(() => {
        const error = summarizeSyncError(fields.error);
        const followUpError = summarizeSyncError(fields.followUpError);
        this.devtools.queue({
          type: "outcome",
          tag,
          status,
          ...(error ? { error } : {}),
          ...(followUpError ? { followUpError } : {}),
        });
      });
    }
    if (!this.outcomes.has(tag) || this.outcomes.get(tag)?.final) return;
    this.outcomes.set(tag, { outcome: { status, tag, ...fields }, final });
  }

  /**
   * Runs a queued network operation on the entity (`entityQueue`), with
   * its developer-tool events (ADR-0016): `start` now, `run` when the task
   * starts, `end` when it has settled (from the queue's own `finally`: no
   * extra tick). Without a listener, exactly `entityQueue.run`.
   */
  private enqueue<T>(
    operation: DevtoolsOperationName,
    entityName: string,
    id: string,
    tag: string | undefined,
    task: () => Promise<T>
  ): Promise<T> {
    const key = entityKey(entityName, id);
    const devtools = this.devtools;
    if (!devtools.active) return this.entityQueue.run(key, task);
    const event = {
      type: "operation" as const,
      operationId: devtools.operationId(),
      operation,
      entityName,
      id,
      ...(tag === undefined ? {} : { tag }),
    };
    this.instrument(() =>
      devtools.queue({
        ...event,
        phase: "start",
        queued: this.entityQueue.isBusy(key),
      })
    );
    return this.entityQueue.run(
      key,
      () => {
        this.instrument(() => devtools.queue({ ...event, phase: "run" }));
        return task();
      },
      (failed) => {
        this.instrument(() => {
          devtools.queue({ ...event, phase: "end", failed });
          devtools.flush();
        });
      }
    );
  }

  /**
   * Runs developer-tool instrumentation: whatever it throws is reported
   * (`onSyncListenerError`) and never reaches the engine (ADR-0016).
   */
  private instrument(fn: () => void): void {
    try {
      fn();
    } catch (error) {
      this.devtools.reportError(error);
    }
  }

  /**
   * Calls the transport (`send`) with the developer-tool events of the
   * request (ADR-0016): `sent` now, `settled` when its promise settles.
   * The promise returned is the transport's, unchanged, and `send` is
   * called exactly once. The settlement is observed on a branch of its own
   * (`Promise.prototype.then`, every error caught) only when the transport
   * returned a native promise: calling `then` of another thenable may
   * start its work again (a lazy thenable), so it gets no `settled` event.
   * Without a listener, exactly `send()`. `lastRequestId` is the id of
   * this request once it returns.
   */
  private traced<T>(
    describe: () => RequestDescription,
    send: () => Promise<T>
  ): Promise<T> {
    const devtools = this.devtools;
    this.lastRequestId = undefined;
    if (!devtools.active) return send();
    let settled: ((event: Partial<DevtoolsRequestEvent>) => void) | undefined;
    let withData = false;
    this.instrument(() => {
      const request = describe();
      const requestId = devtools.requestId();
      const { method, entityName, id, tag } = request;
      const base = {
        type: "request" as const,
        requestId,
        method,
        ...(entityName === undefined ? {} : { entityName, id }),
        ...(tag === undefined ? {} : { tag }),
      };
      devtools.queue({ ...base, ...request, phase: "sent" });
      this.lastRequestId = requestId;
      withData = method === "push" || method === "pull";
      settled = (event) => {
        devtools.queue({
          ...base,
          ...event,
          phase: "settled",
        } as DevtoolsEvent);
        devtools.flush();
      };
    });
    const observe = settled;
    let promise: Promise<T>;
    try {
      promise = send();
    } catch (error) {
      if (observe !== undefined) {
        this.instrument(() =>
          observe({ ok: false, error: summarizeSyncError(toError(error)) })
        );
      }
      throw error;
    }
    if (observe !== undefined && isPlainNativePromise(promise)) {
      Promise.prototype.then
        .call(
          promise,
          (result: T) =>
            this.instrument(() =>
              observe({
                ok: true,
                ...(withData
                  ? { result: summarizeResult(result), data: result }
                  : {}),
              })
            ),
          (error: unknown) =>
            this.instrument(() =>
              observe({ ok: false, error: summarizeSyncError(error) })
            )
        )
        .catch(() => {});
    }
    return promise;
  }

  /** The id of the request `traced` sent last (none without a listener). */
  private lastRequestId: number | undefined;

  /** The developer-tool event of a request that timed out. */
  private tracedTimeout(
    requestId: number | undefined,
    describe: () => RequestDescription,
    timeoutMs: number
  ): void {
    if (requestId === undefined || !this.devtools.active) return;
    this.instrument(() => {
      const { method, entityName, id, tag } = describe();
      this.devtools.queue({
        type: "request",
        phase: "timeout",
        requestId,
        method,
        ...(entityName === undefined ? {} : { entityName, id }),
        ...(tag === undefined ? {} : { tag }),
        timeoutMs,
      });
    });
  }

  /** Listens to the developer-tool events (ADR-0016). */
  onDevtoolsEvent(listener: (event: DevtoolsEvent) => void): () => void {
    return this.devtools.subscribe(listener);
  }

  /** A read-only view of the in-memory records (ADR-0016). */
  getDevtoolsSnapshot(): DevtoolsSnapshot {
    return {
      unknownBlocks: this.unknownPushes
        .all()
        .map(([key, unknown]) => unknownBlockOf(key, unknown)),
      inFlight: [...this.inFlight].map(([key, { commitCount }]) => ({
        ...fromEntityKey(key),
        commitCount,
      })),
      serverDeduplicates: this.serverDeduplicates,
    };
  }

  /**
   * Sends a queued pull with the request timeout, if any: a pull that times
   * out rejects with a `requestTimeoutError` (its late response is
   * ignored). Without a timeout, the transport is called exactly as before.
   */
  private tracedPull(query: {
    id: string;
    entityName: EntityNameOf<TM>;
    versionId: string | null | undefined;
  }): Promise<unknown> {
    return this.traced(
      () => pullRequestOf(query),
      () => this.transport.pull(query as any, this.sessionId)
    );
  }

  private sendPull<EN extends EntityNameOf<TM>>(query: {
    id: string;
    entityName: EN;
    versionId: string | null | undefined;
  }): Promise<unknown> {
    const ms = this.requestTimeoutMs;
    const send = () => this.tracedPull(query);
    if (ms === undefined) return send();
    const sent = settle(send);
    const requestId = this.lastRequestId;
    return raceTimeout(sent, ms).then((raced) => {
      if (raced === TIMED_OUT) {
        this.tracedTimeout(requestId, () => pullRequestOf(query), ms);
        throw requestTimeoutError("pull", ms);
      }
      if (!raced.ok) throw raced.error;
      return raced.result;
    });
  }

  /**
   * Whether a push of the entity must not be sent because an earlier push
   * timed out and its response has not arrived (ADR-0009): in the same
   * lineage (a push always sends the commits from the first one, and a
   * pushAndCommit's operation is not in the commits), or when the commits
   * still carry the operation ids it sent (e.g. restored after a reset).
   */
  private pushBlocker(
    entityName: EntityNameOf<TM>,
    id: string
  ): UnknownPush | undefined {
    if (!this.isFollowed(entityName, id)) return undefined;
    return this.unknownPushes.blocking(
      entityKey(entityName, id),
      this.lineages.generationOf(entityName, id),
      commitIdsOf(
        LocalStateFinder.getEntityInfo(this.state, { entityName, id })
      ) ?? []
    );
  }

  /** Whether an unknown push / delete still blocks its entity (`pushBlocker`). */
  private stillBlocks(key: string, unknown: UnknownPush): boolean {
    const { entityName, id } = fromEntityKey(key);
    const name = entityName as EntityNameOf<TM>;
    if (!this.isFollowed(name, id)) return false;
    return blocksPush(
      unknown,
      this.lineages.generationOf(name, id),
      commitIdsOf(
        LocalStateFinder.getEntityInfo(this.state, { entityName: name, id })
      ) ?? []
    );
  }

  /**
   * The error of a push refused because of `blocker` (recorded with `tag`,
   * which is remembered for the entity so that the error is cleared once
   * nothing blocks it any more: `clearResolvedUnknownErrors`).
   */
  private refusedPushError(
    entityName: EntityNameOf<TM>,
    id: string,
    blocker: UnknownPush,
    tag: string
  ): GeneralUpdateOperation {
    this.unknownPushes.setTag(entityKey(entityName, id), tag);
    const error = pushRefusedError(blocker.kind);
    this.report(tag, "unknown", { error });
    return this.errorOf(entityName, id, "push", error, tag);
  }

  /**
   * The writes of a result-unknown error about the entity (`error`, with
   * `tag`), whose tag is remembered (`clearResolvedUnknownErrors`).
   */
  private unknownResultError(
    entityName: EntityNameOf<TM>,
    id: string,
    error: Error,
    tag: string
  ): GeneralUpdateOperation {
    this.unknownPushes.setTag(entityKey(entityName, id), tag);
    return this.errorOf(
      entityName,
      id,
      isDeleteResultUnknownError(error) ? "delete" : "push",
      error,
      tag
    );
  }

  /**
   * `LocalStateUpdater.error(error, tag)` for an error about the entity,
   * also queueing its conflict (`failureEvent`, ADR-0015), delivered with
   * the write. Only for a followed entity: the conflicts of an entity that
   * is not followed would never be cleared (no push, pull or lineage of it
   * follows); its error is still recorded.
   */
  private errorOf(
    entityName: EntityNameOf<TM>,
    id: string,
    source: "push" | "delete",
    error: unknown,
    tag: string
  ): GeneralUpdateOperation {
    if (this.isFollowed(entityName, id)) {
      const event = failureEvent(entityName, id, source, error, tag);
      if (event !== undefined) this.syncEvents.queue(event);
    }
    return LocalStateUpdater.error(error as any, tag);
  }

  /** The push of `task` is no longer in flight (`inFlight`). */
  private landed<EN extends EntityNameOf<TM>>(task: PushTask<TM, EN>): void {
    const key = entityKey(task.entityName, task.id);
    if (this.inFlight.get(key)?.sent === task.sent) this.inFlight.delete(key);
  }

  /**
   * The client's own operations that the result of `task` may report among
   * the server's operations (`result.operations`: those applied between
   * the push's base versionId and the push, ADR-0015). Normally none: the
   * base is the version the client last caught up with, which includes
   * every operation of its own that it knows to be applied. Only a push
   * that may resend operations already applied after its base can see them
   * there:
   * - the entity has pushes of unknown result (a resend of them to a
   *   deduplicating server, `pushBlockerFor`: a skipped duplicate makes the
   *   result the full entity, but a node that does not deduplicate applies
   *   them again), or they were given up by `resolveUnknown(..., "retry")`
   *   (`retriedUnknown`): the sent operations;
   * - the confirmed commits dropped before this push without the pull that
   *   catches the origin up (`dropConfirmedCommits` failed): their
   *   operations.
   * A push that resends after a lost response the client took for a
   * failure (e.g. NetworkFailed) on a server that does not deduplicate is
   * not recognized: the echo is reported as a concurrent change (the
   * operation was applied twice, H7).
   */
  private echoableOwnOf<EN extends EntityNameOf<TM>>(
    task: PushTask<TM, EN>
  ): GeneralUpdateOperation[] {
    const key = entityKey(task.entityName, task.id);
    const own: GeneralUpdateOperation[] = [];
    if (this.dropPullFailures.get(task.tag) === key) {
      own.push(...this.confirmedOf(task.entityName, task.id).values());
    }
    if (
      this.retriedUnknown.get(key) ===
        this.lineages.generationOf(task.entityName, task.id) ||
      this.unknownPushes.entriesOf(key).some((u) => u.kind === "push")
    ) {
      own.push(...task.sent.operations);
    }
    return own;
  }

  /**
   * The commits of `s` split for conflict detection (ADR-0015):
   * - `own`: the operations the client has sent that the server may report
   *   back as its own (the push in flight, pushes of unknown result, pushes
   *   known to be applied whose commits are still there), in order;
   * - `unsent`: the commits not sent yet.
   *
   * A push sends the commits from the first one, and none is removed in its
   * lineage while it is in flight or blocks the entity, so the sent commits
   * of the current lineage are a prefix; those of an older lineage (commits
   * kept by a re-follow) are found by their trusted ids.
   */
  private ownAndUnsent(
    entityName: EntityNameOf<TM>,
    id: string,
    s: EntitySyncState<unknown>
  ): { own: GeneralUpdateOperation[]; unsent: GeneralUpdateOperation[] } {
    const key = entityKey(entityName, id);
    const generation = this.lineages.generationOf(entityName, id);
    const sentIds = new Set<string>(this.confirmedOf(entityName, id).keys());
    let sentPrefix = 0;
    let extra: GeneralUpdateOperation[] = [];
    const flight = this.inFlight.get(key);
    if (flight !== undefined && flight.generation === generation) {
      sentPrefix = flight.commitCount;
      extra = flight.sent.operations.slice(flight.commitCount);
    }
    for (const unknown of this.unknownPushes.entriesOf(key)) {
      if (unknown.kind !== "push") continue;
      for (const sentId of unknown.ids) sentIds.add(sentId);
      if (unknown.generation === generation) {
        sentPrefix = Math.max(sentPrefix, unknown.sentCommitCount);
      }
    }
    const ids = commitIdsOf(s);
    const own: GeneralUpdateOperation[] = [];
    const unsent: GeneralUpdateOperation[] = [];
    s.commits.forEach((commit, i) => {
      const sent = i < sentPrefix || (ids !== undefined && sentIds.has(ids[i]));
      (sent ? own : unsent).push(commit);
    });
    return { own: [...own, ...extra], unsent };
  }

  /**
   * Queues `samePath` / `rebased` for operations of others that came from
   * the server (`incoming`, without the client's `own` operations echoed
   * back, `removeOwnOperations`) under the local operations: `sent` (sent,
   * and applied by the server or of unknown result) and `pending` (commits
   * still to push). A `samePath` that involves `pending` suggests
   * `keepLocal` / `discardLocal`; one of `sent` alone (a push the server
   * applied after the others') only `dismiss` (`rebaseEvent`).
   */
  private queueRebase(
    entityName: EntityNameOf<TM>,
    id: string,
    source: SyncEvent["source"],
    input: {
      sent: readonly GeneralUpdateOperation[];
      pending: readonly GeneralUpdateOperation[];
      incoming: readonly GeneralUpdateOperation[] | undefined;
      own: readonly GeneralUpdateOperation[];
    },
    tag?: string
  ): void {
    // A full entity carries no operations: nothing can be told.
    if (input.incoming === undefined) return;
    try {
      const foreign = removeOwnOperations(input.incoming, input.own);
      const found = classifyRebase({
        local: [...input.sent, ...input.pending],
        incoming: foreign,
      });
      if (found === undefined) return;
      const pendingAffected =
        found.kind === "samePath" &&
        overlappingPaths(input.pending, foreign).length > 0;
      this.syncEvents.queue(
        rebaseEvent(entityName, id, source, found, tag, pendingAffected)
      );
    } catch {
      // Never let a notification break the sync.
    }
  }

  /**
   * Calls `listener` with every sync event (ADR-0015): the conflicts
   * (`samePath`, `deleted`, `unauthorized`, `invalid`, `unknown`) and the
   * informational `rebased`, right after the write that goes with it.
   * Returns the unsubscribe function.
   */
  onSyncEvent(listener: (event: SyncEvent) => void): () => void {
    return this.syncEvents.onSyncEvent(listener);
  }

  /** Calls `listener` whenever the current conflicts change. */
  subscribeConflicts(listener: () => void): () => void {
    return this.syncEvents.subscribeConflicts(listener);
  }

  /**
   * The current conflicts (all, of an entity name, or of one entity): the
   * same frozen array until they change.
   */
  getConflicts(entityName?: string, id?: string): readonly SyncConflict[] {
    return this.syncEvents.getConflicts(entityName, id);
  }

  /**
   * Forgets the entity's conflicts (of `kind`, or all). Changes nothing
   * else: the commits, `state.error` and any block stay.
   */
  dismissConflict(
    payload: { entityName: string; id: string },
    kind?: SyncConflict["kind"]
  ): void {
    this.syncEvents.dismiss(
      payload.entityName,
      payload.id,
      kind === undefined ? undefined : (c) => c.kind === kind
    );
  }

  /**
   * Once no unknown push / delete blocks the entity any more (`pushBlocker`;
   * none for an entity that is not followed): clears `state.error` when it
   * is the latest result-unknown error recorded about the entity (by its
   * tag, `UnknownPushes.setTag`), and forgets that tag. Any other error
   * is kept. While the entity is still blocked, nothing changes. Called
   * after a late response resolved an unknown push / delete and after every
   * push response handled in time (a push that was sent proves that nothing
   * blocked the entity).
   */
  private clearResolvedUnknownErrors(
    entityName: EntityNameOf<TM>,
    id: string
  ): GeneralUpdateOperation[] {
    if (this.pushBlocker(entityName, id) !== undefined) return [];
    // Nothing blocks the entity: its result-unknown conflicts no longer hold.
    this.syncEvents.queueClear(entityName, id, isUnknownResultConflict);
    const tag = this.unknownPushes.takeTag(entityKey(entityName, id));
    const error = this.state.error as { actionTag?: unknown } | undefined;
    if (
      tag === undefined ||
      error == null ||
      error.actionTag !== tag ||
      !(isPushResultUnknownError(error) || isDeleteResultUnknownError(error))
    ) {
      return [];
    }
    return [LocalStateUpdater.resolveError()];
  }

  /**
   * `written` (the operation's result, unchanged), after clearing the
   * result-unknown errors that no longer hold (`clearResolvedUnknownErrors`).
   */
  private async clearResolvedAfter(
    entityName: EntityNameOf<TM>,
    id: string,
    written: W
  ): Promise<W> {
    const clear = this.clearResolvedUnknownErrors(entityName, id);
    if (clear.length > 0) await this.assignToState(...clear);
    // After the write: delivers what was queued without a write of its own.
    else this.syncEvents.flush();
    return written;
  }

  /**
   * The entity info with known operation ids (legacy ids assigned when the
   * LocalState has none, see `ensureCommitIds`), and the operations that
   * persist them (to be written with the next write of the operation).
   */
  private readEntity<EN extends EntityNameOf<TM>>(entityName: EN, id: string) {
    return readWithIds(
      toSyncState(
        LocalStateFinder.getEntityInfo(this.state, { entityName, id })
      ) as EntitySyncState<ResponseEntityOf<TM, EN>>,
      entityName,
      id,
      this.createOperationId
    );
  }

  /**
   * Records the trusted ids (with their operations) of a push the server
   * applied to the entity. The ids of the entity's current commits are
   * never evicted (see `ConfirmedOperations`).
   */
  private recordConfirmed(
    entityName: EntityNameOf<TM>,
    id: string,
    sent: SentPush
  ): void {
    const { ids, operations } = sent;
    if (ids === undefined || ids.length !== operations.length) return;
    const trusted = ids
      .map((opId, i) => [opId, operations[i]] as const)
      .filter(([opId]) => isTrustedOperationId(opId));
    const info = this.isFollowed(entityName, id)
      ? LocalStateFinder.getEntityInfo(this.state, { entityName, id })
      : undefined;
    this.confirmed.add(
      entityKey(entityName, id),
      trusted.map(([opId]) => opId),
      trusted.map(([, op]) => op),
      info?.commitIds ?? []
    );
    if (this.devtools.active && trusted.length > 0) {
      this.devtools.queue({
        type: "registry",
        entityName,
        id,
        operationIds: trusted.map(([opId]) => opId),
      });
    }
  }

  /** Whether the entity (`entityKey`) is followed and has commits. */
  private hasCommits(key: string): boolean {
    const { entityName, id } = fromEntityKey(key);
    return (
      this.isFollowed(entityName as EntityNameOf<TM>, id) &&
      LocalStateFinder.getEntityInfo(this.state, {
        entityName: entityName as EntityNameOf<TM>,
        id,
      }).commits.length > 0
    );
  }

  /**
   * Forgets the drop-pull failure recorded with `tag` for the entity: the
   * operation of that tag has finished with the entity, so no push of it can
   * clear the error any more (`clearFollowUpPullErrorOf`).
   */
  private forgetDropPullFailure(
    tag: string,
    entityName: EntityNameOf<TM>,
    id: string
  ): void {
    if (this.dropPullFailures.get(tag) === entityKey(entityName, id)) {
      this.dropPullFailures.delete(tag);
    }
  }

  /** The confirmed operations of the entity (operation id -> operation). */
  private confirmedOf(
    entityName: EntityNameOf<TM>,
    id: string
  ): ReadonlyMap<string, GeneralUpdateOperation> {
    return this.confirmed.of(entityKey(entityName, id));
  }

  /**
   * The commits of the entity that the server is known to have applied: ids
   * in the registry of the entity on the same operation (none when an id is
   * on another operation: the ids are misaligned, see `confirmedCommitIds`).
   */
  private confirmedCommitIdsOf<EN extends EntityNameOf<TM>>(
    entityName: EN,
    id: string
  ): Set<string> {
    return confirmedCommitIds(
      toSyncState(
        LocalStateFinder.getEntityInfo(this.state, { entityName, id })
      ),
      this.confirmedOf(entityName, id)
    );
  }

  /**
   * Called by every push (push, commitAndPush, pushAndCommit, repush) in its
   * queued task, before it reads the commits to send. Local commits whose
   * operation id the server is known to have applied (a push response that
   * could not be brought into the LocalState: discarded across a reset that
   * was followed by `phenyl/replace` of a saved state (N3), or a response
   * write that did not land (F1)) must not be sent again. They are removed
   * and the entity is pulled (`pullUntilApplied`, as after a stale push
   * response), in a single assign after the pull. If the pull fails, the
   * commits are still removed and the failure is recorded with `tag` (a
   * "push succeeded, but the follow-up pull failed" error). A writer
   * exception is held (returned) and rethrown by the operation once it has
   * finished; the operation does not send commits that are still confirmed
   * (`hasConfirmedCommits`).
   */
  private async dropConfirmedCommits<EN extends EntityNameOf<TM>>(
    entityName: EN,
    id: string,
    tag: string
  ): Promise<HeldWriteError> {
    if (this.confirmedCommitIdsOf(entityName, id).size === 0) return undefined;
    const base = () =>
      removeCommitsByIds(
        toSyncState(
          LocalStateFinder.getEntityInfo(this.state, { entityName, id })
        ) as EntitySyncState<ResponseEntityOf<TM, EN>>,
        this.confirmedOf(entityName, id)
      );
    try {
      await this.pullUntilApplied(
        entityName,
        id,
        this.lineages.generationOf(entityName, id),
        base,
        (outcome) => {
          switch (outcome.type) {
            case "discarded":
              // Re-followed, unfollowed or reset meanwhile: the operation
              // reads the new state (and checks it again).
              return undefined;
            case "applied":
              // The dropped commits are confirmed (the push that follows,
              // if any, reports its own outcome over this one).
              this.report(tag, "confirmed");
              return this.writer.apply([
                entityInfoToOperation(entityName, id, outcome.state),
              ]);
            case "failed": {
              this.dropPullFailures.set(tag, entityKey(entityName, id));
              const followUpError = followUpPullError(outcome.error);
              this.report(tag, "confirmed", { followUpError });
              return this.writer.apply([
                entityInfoToOperation(entityName, id, outcome.state),
                this.errorOf(entityName, id, "push", followUpError, tag),
              ]);
            }
          }
        }
      );
      return undefined;
    } catch (error) {
      return { error };
    }
  }

  /**
   * The start of every push planner: when the entity has confirmed commits
   * and the planner did not drop them yet (`afterDrop`), drops them
   * (`dropConfirmedCommits`) and then runs the planner again (`again`, with
   * `afterDrop`); a held writer exception is rethrown once it has finished.
   * Otherwise returns `undefined` and the planner goes on synchronously, as
   * before (so a push still starts synchronously in the call).
   * `forgetAfter`: forget the drop-pull failure of the entity once `again`
   * has settled (`forgetDropPullFailure`); false for repush, which forgets
   * when all its entries have been pushed.
   */
  private dropConfirmedThen<EN extends EntityNameOf<TM>>(
    entityName: EN,
    id: string,
    tag: string,
    afterDrop: boolean,
    again: () => Promise<W>,
    forgetAfter = true
  ): Promise<W> | undefined {
    if (afterDrop || !this.hasConfirmedCommits(entityName, id)) {
      return undefined;
    }
    const dropped = this.dropConfirmedCommits(entityName, id, tag).then(
      (held) => this.rethrowAfter(held, again())
    );
    // Repush forgets once every entry has been pushed (`repush`).
    return forgetAfter
      ? dropped.finally(() => this.forgetDropPullFailure(tag, entityName, id))
      : dropped;
  }

  /**
   * Whether the entity (followed) has a commit the server is known to have
   * applied. Checked again after `dropConfirmedCommits`: if its write did not
   * land, such a push is not sent.
   */
  private hasConfirmedCommits<EN extends EntityNameOf<TM>>(
    entityName: EN,
    id: string
  ): boolean {
    return (
      this.isFollowed(entityName, id) &&
      this.confirmedCommitIdsOf(entityName, id).size > 0
    );
  }

  /** `LocalStateUpdater.commit` with a new operation id. */
  private commitOperation<EN extends EntityNameOf<TM>>(
    payload: CommitAction<EN>["payload"]
  ): GeneralUpdateOperation {
    return commitWithId(
      this.state,
      payload,
      this.createOperationId(),
      this.createOperationId
    );
  }

  get state(): LocalStateOf<TM> {
    return this.getState();
  }

  /**
   * Write 1: Assign operation(s) to state.
   */
  async assignToState(...ops: GeneralUpdateOperation[]): Promise<W> {
    return this.writer.apply(ops);
  }

  /**
   * Write 2: Reset state.
   */
  async resetState(): Promise<W> {
    this.lineages.reset();
    this.dropPullFailures.clear();
    this.retriedUnknown.clear();
    this.unknownPushes.clearTags();
    return this.writer.reset();
  }

  /**
   * Calls the writer. When it throws, whether the write was applied is
   * decided by the write's own effect on the network request tag, as read
   * from the state afterwards (`landed`, see `tagAdded` / `tagRemoved`).
   * Every write classified here changes the tag's occurrences in
   * `network.requests`, and a write is a single assign (all its operations
   * land or none do). A reference change alone does not tell: a Redux
   * middleware downstream of the engine may dispatch another action, which
   * changes the state, and then throw before the write reaches the reducer.
   * Applied (e.g. a Redux store subscriber threw after the reducer ran): an
   * `AppliedWriteError` wrapping the exception is thrown. Not applied: the
   * exception is thrown as is.
   */
  private writeOrWrap(
    ops: GeneralUpdateOperation[],
    landed: (before: LocalStateOf<TM>, after: LocalStateOf<TM>) => boolean
  ): W {
    const before = this.getState();
    try {
      return this.writer.apply(ops);
    } catch (error) {
      if (landed(before, this.getState())) throw new AppliedWriteError(error);
      throw error;
    }
  }

  /**
   * A write in the middle of an operation (e.g. registering the network
   * request tag before the request is sent), synchronous like
   * `assignToState`. A writer exception thrown after the write was applied
   * does not stop the operation: it is returned, and the operation rethrows
   * it as is once it has finished (`rethrowAfter`). An exception thrown
   * before applying is thrown (the operation fails).
   */
  private writeAhead(
    tag: string,
    ...ops: GeneralUpdateOperation[]
  ): HeldWriteError {
    try {
      this.writeOrWrap(ops, tagAdded(tag));
      return undefined;
    } catch (e) {
      if (e instanceof AppliedWriteError) return { error: e.error };
      throw e;
    }
  }

  /** `writeAhead`, awaited where the operation awaited `assignToState`. */
  private async writeAheadAsync(
    tag: string,
    ...ops: GeneralUpdateOperation[]
  ): Promise<HeldWriteError> {
    return this.writeAhead(tag, ...ops);
  }

  /**
   * `result` unchanged when nothing is held; otherwise a promise that, once
   * `result` has settled, rejects with the held writer exception.
   */
  private rethrowAfter<T>(
    held: HeldWriteError,
    result: Promise<T>
  ): Promise<T> {
    if (!held) return result;
    const rethrow = (): never => {
      throw held.error;
    };
    return result.then(rethrow, rethrow);
  }

  /**
   * `assignToState` for the writes that apply a push response (in
   * `runPush`; each removes the push tag): a writer exception thrown after
   * the write was applied is thrown as an `AppliedWriteError`, so that
   * `runPush` does not record it as a failure of the push.
   *
   * When the tag was already gone before the write, its effect cannot be
   * observed. After a logout / reset since the push was sent (`session`),
   * nothing would be recorded for the push anyway: the write is taken as
   * applied, so the exception is rethrown rather than lost. Otherwise (the
   * application replaced the LocalState, e.g. `phenyl/replace`) it is taken
   * as not applied and thrown as an `UnobservableWriteError`: `runPush`
   * records it with the tag as a `pushResultWriteUnknownError` (the commits,
   * if kept, are confirmed by their ids on the next push; the application
   * must not re-commit them).
   */
  private async assignPushResult(
    tag: string,
    session: SessionMark,
    ...ops: GeneralUpdateOperation[]
  ): Promise<W> {
    let unobservable = false;
    try {
      return this.writeOrWrap(
        ops,
        tagRemoved(tag, () => {
          if (!this.lineages.isSameSession(session)) return true;
          unobservable = true;
          return false;
        })
      );
    } catch (e) {
      if (unobservable) throw new UnobservableWriteError(e);
      throw e;
    }
  }

  get sessionId(): string | undefined | null {
    const { session } = this.state;
    return session ? session.id : null;
  }

  /**
   * Initialize entity fields with an empty map object if not exists.
   */
  async useEntities(entityNames: UseEntitiesActionOf<TM>["payload"]) {
    const ops = entityNames
      .filter(
        (entityName) => !LocalStateFinder.hasEntityField(this.state, entityName)
      )
      .map((entityName) =>
        LocalStateUpdater.initialize(this.state, entityName)
      );
    return this.assignToState(...ops);
  }

  /**
   * Commit to LocalState and then Push to the CentralState.
   * If succeeded, unreached commits for entity are cleared
   * If failed, the commit is still applied.
   * In such cases, pull the entity first.
   * Only when Authorization Error occurred, it will be rollbacked.
   */
  async commitAndPush<EN extends EntityNameOf<TM>>(
    payload: CommitAndPushActionOf<TM, EN>["payload"],
    tag: string
  ) {
    const { id, entityName } = payload;

    // The local commit is applied immediately, even when a network operation
    // on the entity is in progress; only the push waits for it.
    const held = this.writeAhead(
      tag,
      this.commitOperation(payload),
      LocalStateUpdater.networkRequest(this.state, tag)
    );
    return this.rethrowAfter(
      held,
      this.enqueue("commitAndPush", entityName, id, tag, () =>
        this.pushCommitsNow(payload, tag)
      )
    );
  }

  /**
   * The push part of commitAndPush. Pushes all commits as they are when the
   * queued task starts (commits already pushed by a previous queued push are
   * not sent again).
   */
  private async pushCommitsNow<EN extends EntityNameOf<TM>>(
    payload: CommitAndPushActionOf<TM, EN>["payload"],
    tag: string,
    afterDrop = false
  ): Promise<W> {
    const { id, entityName } = payload;
    if (!this.isFollowed(entityName, id)) {
      // Unfollowed or reset (logout) while waiting.
      return this.assignToState(
        LocalStateUpdater.removeNetworkRequest(this.state, tag)
      );
    }
    const dropping = this.dropConfirmedThen(
      entityName,
      id,
      tag,
      afterDrop,
      () => this.pushCommitsNow(payload, tag, true)
    );
    if (dropping) return dropping;
    if (afterDrop && !this.isFollowed(entityName, id)) {
      // Unfollowed or reset during the pull.
      return this.assignToState(
        LocalStateUpdater.removeNetworkRequest(this.state, tag)
      );
    }
    const generation = this.lineages.generationOf(entityName, id);
    // The ids are not persisted here (no write before the request): legacy
    // ids only arise when the LocalState was replaced since the commit.
    const { state } = this.readEntity(entityName, id);
    const plan = planPush(state);
    const blocker = this.pushBlockerFor(entityName, id, plan);
    if (blocker !== undefined) {
      // An earlier push's result is unknown (ADR-0009): nothing is sent.
      return this.assignToState(
        this.refusedPushError(entityName, id, blocker, tag),
        LocalStateUpdater.removeNetworkRequest(this.state, tag)
      );
    }
    if (plan == null || this.hasConfirmedCommits(entityName, id)) {
      // Already pushed by a previous queued push (or confirmed commits that
      // could not be removed: not sent again).
      return this.assignToState(
        LocalStateUpdater.removeNetworkRequest(this.state, tag)
      );
    }
    const { operations: commits } = plan;
    return this.runPush({
      entityName,
      id,
      tag,
      generation,
      command: {
        id,
        operations: commits,
        entityName,
        versionId: plan.baseVersionId as string | null,
      },
      sent: plan,
      onSuccess: () => [
        // The unreached commits of the entity were pushed with all commits.
        LocalStateUpdater.clearUnreachedCommitsByEntityInfo(
          this.state,
          entityName,
          id
        ),
      ],
      onFailure: (e) => this.networkFailureOps(e, entityName, id, plan),
    });
  }

  /**
   * Commit to LocalState.
   */
  async commit<EN extends EntityNameOf<TM>>(
    payload: CommitAction<EN>["payload"]
  ) {
    return this.assignToState(this.commitOperation(payload));
  }

  /**
   * Commits a batch (a local transaction, ADR-0020): every commit of
   * `payload.commits`, in order, in **one** write, or none of them.
   *
   * Planned and written in one synchronous stretch: each commit is planned
   * on the state left by the previous ones (`commitWithId` on a scratch
   * state), then all their operations go to one `writer.apply` (one
   * `phenyl/assign` in Redux, one notification of a `LocalStore`).
   * Refused (rejects with `TransactionAbortedError`, nothing written) when
   * `payload.lineage` does not match (a logout / reset since it was
   * captured, or a renewed lineage of an entity in it: `"lineage"`), or a
   * commit cannot be planned (entity not followed, sp2 throws, an operation
   * id that is not a non-empty string, repeated, or already among the
   * entity's ids: `"invalid"`). A writer exception rejects with
   * `TransactionWriteError` (`applied`: whether the write landed, decided
   * by the batch's operation ids in the state afterwards).
   *
   * An empty batch writes nothing and returns `nothing()` (the Redux
   * adapter passes the action on). A given `operationId` must also not be
   * among the ids the server is known to have applied (`confirmedOf`).
   *
   * Like `commit`: not queued, allowed while a push of the entity is in
   * flight or blocked as unknown; nothing is pushed.
   */
  async commitBatch<EN extends EntityNameOf<TM>>(
    payload: CommitBatchActionPayload<EN>,
    nothing: () => W = () => undefined as W
  ): Promise<W> {
    const commits = payload?.commits;
    if (!Array.isArray(commits)) {
      throw this.abortBatch(
        [],
        new TransactionAbortedError(
          "invalid",
          "commitBatch: payload.commits must be an array"
        )
      );
    }
    const lineage = payload.lineage;
    if (lineage !== undefined) {
      const renewed =
        !this.lineages.isSameSession(lineage.session) ||
        !Array.isArray(lineage.entities) ||
        lineage.entities.some(
          ({ entityName, id, generation }) =>
            this.lineages.generationOf(entityName, id) !== generation
        );
      if (renewed) {
        throw this.abortBatch(
          commits,
          new TransactionAbortedError(
            "lineage",
            "commitBatch: the LocalState was reset, or an entity of the transaction was followed again, unfollowed or deleted, since the transaction started; nothing was committed"
          )
        );
      }
    }
    if (commits.length === 0) {
      // Nothing to commit: no write (Redux: the action is passed on).
      return nothing();
    }
    let scratch = this.state;
    const ops: GeneralUpdateOperation[] = [];
    const planned: { entityName: EN; id: string; operationId: string }[] = [];
    const used = new Set<string>();
    try {
      for (const commit of commits) {
        const { entityName, id, operation } = commit;
        const operationId =
          commit.operationId === undefined
            ? this.createOperationId()
            : commit.operationId;
        if (typeof operationId !== "string" || operationId === "") {
          throw new Error("an operation id must be a non-empty string");
        }
        if (used.has(operationId)) {
          throw new Error(`the operation id "${operationId}" is repeated`);
        }
        const info = LocalStateFinder.findEntityInfo(scratch, {
          entityName,
          id,
        });
        if (info?.commitIds?.includes(operationId)) {
          throw new Error(
            `the operation id "${operationId}" is already in the entity's commits`
          );
        }
        // An id the server is known to have applied (ADR-0007) would make
        // the next push drop this commit as confirmed, or the server skip
        // it as a duplicate (ADR-0012).
        if (this.confirmedOf(entityName, id).has(operationId)) {
          throw new Error(
            `the operation id "${operationId}" was already applied by the server`
          );
        }
        used.add(operationId);
        const op = commitWithId(
          scratch,
          { entityName, id, operation },
          operationId,
          this.createOperationId
        );
        scratch = update(scratch, op) as LocalStateOf<TM>;
        ops.push(op);
        planned.push({ entityName, id, operationId });
      }
    } catch (error) {
      throw this.abortBatch(
        commits,
        new TransactionAbortedError(
          "invalid",
          `commitBatch: a commit cannot be applied (${
            error instanceof Error ? error.message : String(error)
          }); nothing was committed`,
          error
        )
      );
    }
    const reportApplied = () => {
      if (!this.devtools.active) return;
      this.instrument(() => {
        this.devtools.queue({
          type: "transaction",
          phase: "applied",
          commits: planned,
          data: commits.map((c) => c.operation),
        });
        this.devtools.flush();
      });
    };
    let written: W;
    try {
      written = this.writer.apply(ops);
    } catch (error) {
      const state = this.state;
      const applied =
        planned.length > 0 &&
        planned.every(({ entityName, id, operationId }) =>
          (
            LocalStateFinder.findEntityInfo(state, { entityName, id })
              ?.commitIds ?? []
          ).includes(operationId)
        );
      // The batch landed: it is reported as applied like any other.
      if (applied) reportApplied();
      throw new TransactionWriteError(applied, error, planned);
    }
    reportApplied();
    return written;
  }

  /** Reports a refused batch to the devtools and returns `error`. */
  private abortBatch(
    commits: readonly CommitBatchCommit<string>[],
    error: TransactionAbortedError
  ): TransactionAbortedError {
    if (this.devtools.active) {
      this.instrument(() => {
        const summary = summarizeSyncError(error.cause ?? error);
        this.devtools.queue({
          type: "transaction",
          phase: "aborted",
          reason: error.reason,
          commits: (Array.isArray(commits) ? commits : []).map(
            ({ entityName, id, operationId }) => ({
              entityName,
              id,
              ...(operationId === undefined ? {} : { operationId }),
            })
          ),
          ...(summary ? { error: summary } : {}),
          data: (Array.isArray(commits) ? commits : []).map((c) => c.operation),
        });
        this.devtools.flush();
      });
    }
    return error;
  }

  /**
   * The current session (epoch), captured by a transaction when it starts
   * (ADR-0020; `commitBatch`'s `lineage.session`).
   */
  transactionSession(): number {
    return this.lineages.currentSession();
  }

  /**
   * The current lineage (generation) of the entity, captured by a
   * transaction when it first touches the entity (ADR-0020;
   * `commitBatch`'s `lineage.entities`).
   */
  lineageOf(entityName: string, id: string): string {
    return this.lineages.generationOf(entityName, id);
  }

  /**
   * Push to the CentralState.
   * If all local commits are pushed, unreached commits for entity are cleared
   * If failed, the commit is still applied.
   * In such cases, pull the entity first.
   * Only when Authorization Error occurred, it will be rollbacked.
   *
   * When there is nothing to push (no commit to push, or the entity was
   * unfollowed / reset while waiting), nothing is written by the engine:
   * `notPushed()` is called instead, at that point, and its result is the
   * result of the push (the Redux adapter forwards the push action to the
   * next middleware there).
   *
   * `until`: push only the first `until` commits; omitted or negative, all
   * of them. Counted on the commits as the push reads them, after the
   * commits the server is known to have applied were dropped
   * (`dropConfirmedCommits`): those are not commits to push. At most
   * `until` commits are sent. (`@phenylene/redux`'s action creator still puts `until: -1` in the
   * `phenyl/push` action payload, whose type requires it.)
   */
  async push<EN extends EntityNameOf<TM>>(
    payload: PushActionPayloadOf<TM, EN>,
    tag: string,
    notPushed: () => W
  ) {
    const { id, entityName } = payload;
    const followed = this.isFollowed(entityName, id);
    return this.enqueue("push", entityName, id, tag, () =>
      followed && !this.isFollowed(entityName, id)
        ? // Unfollowed or reset (logout) while waiting: nothing to push.
          Promise.resolve(notPushed())
        : this.pushNow(payload, tag, notPushed)
    );
  }

  /**
   * The commits to push are read when the queued task starts.
   */
  private async pushNow<EN extends EntityNameOf<TM>>(
    payload: PushActionPayloadOf<TM, EN>,
    tag: string,
    notPushed: () => W,
    afterDrop = false
  ): Promise<W> {
    const { id, entityName, until = -1 } = payload;
    // `until` counts the commits left after the confirmed ones are dropped.
    const dropping = this.dropConfirmedThen(
      entityName,
      id,
      tag,
      afterDrop,
      () => this.pushNow(payload, tag, notPushed, true)
    );
    if (dropping) return dropping;
    if (
      afterDrop &&
      (!this.isFollowed(entityName, id) ||
        this.hasConfirmedCommits(entityName, id))
    ) {
      // Unfollowed or reset during the pull, or confirmed commits that could
      // not be removed (not sent again).
      return notPushed();
    }
    const generation = this.lineages.generationOf(entityName, id);
    const { state, persistIds } = this.readEntity(entityName, id);
    const plan = planPush(state, until);

    if (plan == null) {
      return notPushed();
    }
    const blocker = this.pushBlockerFor(entityName, id, plan);
    if (blocker !== undefined) {
      // An earlier push's result is unknown (ADR-0009): nothing is sent.
      return this.assignToState(
        this.refusedPushError(entityName, id, blocker, tag)
      );
    }

    const held = this.writeAhead(
      tag,
      ...persistIds,
      LocalStateUpdater.networkRequest(this.state, tag)
    );
    const commitsToPush = plan.operations;
    const pushesAll = commitsToPush.length === state.commits.length;
    return this.rethrowAfter(
      held,
      this.runPush({
        entityName,
        id,
        tag,
        generation,
        command: {
          id,
          operations: commitsToPush,
          entityName,
          versionId: plan.baseVersionId as string | null,
        },
        sent: plan,
        onSuccess: () =>
          // When pushing all local commits, the unreached commits of the entity
          // were pushed as well.
          pushesAll
            ? [
                LocalStateUpdater.clearUnreachedCommitsByEntityInfo(
                  this.state,
                  entityName,
                  id
                ),
              ]
            : [],
        onFailure: (e) => this.networkFailureOps(e, entityName, id, plan),
      })
    );
  }

  /**
   * Push unreached commits to the CentralState.
   * If failed, the commit is still applied.
   * Only when Authorization Error occurred, it will be rollbacked.
   *
   * Entries whose entity is no longer in the LocalState, or whose commits
   * were already pushed meanwhile, are removed without a request. An entry
   * that rejects does not stop the others: repush rejects with the first
   * such exception after the last entry.
   */
  async repush(tag: string) {
    // An entry that rejects (a writer exception, see the class comment) does
    // not stop the other entries; the first exception is rethrown at the end.
    let held: HeldWriteError;
    try {
      for (let unreachedCommit of this.state.unreachedCommits) {
        const { entityName, id } = unreachedCommit;
        try {
          await this.enqueue("repush", entityName, id, tag, () =>
            this.repushEntryNow(unreachedCommit, tag)
          );
        } catch (error) {
          held ??= { error };
        }
      }
    } finally {
      // Every entry has been pushed: no push of this tag can clear a
      // drop-pull failure any more (entries of the same entity share it).
      this.dropPullFailures.delete(tag);
    }

    return this.rethrowAfter(held, this.assignToState());
  }

  /**
   * Push the commits of one unreachedCommits entry.
   * The commits are read when the queued task starts.
   */
  private async repushEntryNow(
    unreachedCommit: UnreachedCommit<EntityNameOf<TM>>,
    tag: string,
    afterDrop = false
  ): Promise<W> {
    const { entityName, id } = unreachedCommit;
    if (!this.isFollowed(entityName, id)) {
      // The commits of an entity that is not in the LocalState cannot be
      // pushed (e.g. an entry restored without its entity): drop the entry.
      return this.assignToState(
        LocalStateUpdater.removeUnreachedCommits(this.state, unreachedCommit)
      );
    }
    const dropping = this.dropConfirmedThen(
      entityName,
      id,
      tag,
      afterDrop,
      () => this.repushEntryNow(unreachedCommit, tag, true),
      false
    );
    if (dropping) return dropping;
    if (afterDrop && this.hasConfirmedCommits(entityName, id)) {
      // Confirmed commits that could not be removed: not sent again.
      return this.assignToState();
    }
    const generation = this.lineages.generationOf(entityName, id);
    const { state, persistIds } = this.readEntity(entityName, id);
    const plan = this.planRepush(state, unreachedCommit, persistIds.length > 0);
    if (plan == null) {
      // Already pushed meanwhile (e.g. by a commitAndPush queued before), or
      // (by id, with aligned trusted ids) none of its commits is left.
      return this.assignToState(
        LocalStateUpdater.removeUnreachedCommits(this.state, unreachedCommit)
      );
    }
    const blocker = this.pushBlockerFor(entityName, id, plan);
    if (blocker !== undefined) {
      // An earlier push's result is unknown (ADR-0009): the entry is kept
      // and nothing is sent.
      return this.assignToState(
        this.refusedPushError(entityName, id, blocker, tag)
      );
    }
    const { operations } = plan;
    const held = this.writeAhead(
      tag,
      ...persistIds,
      LocalStateUpdater.networkRequest(this.state, tag)
    );
    return this.rethrowAfter(
      held,
      this.runPush({
        entityName,
        id,
        tag,
        generation,
        command: {
          id,
          operations,
          entityName,
          versionId: plan.baseVersionId as string | null,
        },
        sent: plan,
        onSuccess: () => [
          LocalStateUpdater.removeUnreachedCommits(this.state, unreachedCommit),
        ],
        onFailure: () => [],
      })
    );
  }

  /**
   * Delete the entity in the CentralState, then unfollow the entity in LocalState.
   */
  async delete<EN extends EntityNameOf<TM>>(
    payload: DeleteActionOf<TM, EN>["payload"],
    tag: string
  ) {
    const { entityName, id } = payload;
    return this.enqueue("delete", entityName, id, tag, () =>
      this.deleteNow(payload, tag)
    );
  }

  private async deleteNow<EN extends EntityNameOf<TM>>(
    payload: DeleteActionOf<TM, EN>["payload"],
    tag: string
  ) {
    const { entityName, id } = payload;
    const held = this.writeAhead(
      tag,
      LocalStateUpdater.networkRequest(this.state, tag)
    );
    const generation = this.lineages.generationOf(entityName, id);
    const key = entityKey(entityName, id);
    // The base of the verification by a pull (`verifyAnswered`).
    const baseVersionId = this.isFollowed(entityName, id)
      ? LocalStateFinder.getEntityInfo(this.state, { entityName, id }).versionId
      : undefined;
    const ms = this.requestTimeoutMs;
    const deleteRequest = (): RequestDescription => ({
      method: "delete",
      entityName,
      id,
      tag,
      ...(baseVersionId === undefined ? {} : { baseVersionId }),
    });
    const send = () =>
      this.traced(deleteRequest, () =>
        this.transport.delete(payload, this.sessionId)
      );
    if (ms === undefined) {
      const response = await settle(send);
      const ops = await this.timelyDeleteOps(
        response,
        entityName,
        id,
        generation,
        baseVersionId,
        tag
      );
      return this.rethrowAfter(
        held,
        this.assignToState(
          ...ops,
          LocalStateUpdater.removeNetworkRequest(this.state, tag)
        )
      );
    }
    const late = settle(send);
    const requestId = this.lastRequestId;
    const raced = await raceTimeout(late, ms);
    if (raced === TIMED_OUT) this.tracedTimeout(requestId, deleteRequest, ms);
    if (raced !== TIMED_OUT) {
      const ops = await this.timelyDeleteOps(
        raced,
        entityName,
        id,
        generation,
        baseVersionId,
        tag
      );
      return this.rethrowAfter(
        held,
        this.assignToState(
          ...ops,
          LocalStateUpdater.removeNetworkRequest(this.state, tag)
        )
      );
    }
    // Result unknown (ADR-0009): the server may have deleted the entity.
    // Until a response tells (a success, or an error the server sent), the
    // pushes of the entity in this lineage are refused (`pushBlocker`). The
    // late response is processed in the entity's queue like a timely one.
    const unknown = this.unknownPushes.add(key, generation, [], "delete", {
      baseVersionId,
    });
    void late
      .then((response) =>
        this.entityQueue.run(key, async () => {
          if (!(response.ok || isServerRejection(response.error))) {
            // A failure made on the client, or an unknown server failure:
            // still unknown, the block stays. Recorded unless the entity
            // was replaced, unfollowed or reset meanwhile (also for an
            // entity that was never followed, as a timely failure).
            const answered = isUnknownServerFailure(response.error);
            if (this.lineages.generationOf(entityName, id) === generation) {
              await this.assignToState(
                this.unknownResultError(
                  entityName,
                  id,
                  answered
                    ? deleteServerFailureUnknownError(response.error)
                    : deleteLateFailureError(response.error),
                  tag
                )
              );
            }
            if (!answered) return undefined;
            // The server answered: verified by a pull (`verifyAnswered`).
            unknown.answered = true;
            const verdict = await this.verifyAnswered(entityName, id, unknown);
            if (verdict === "unknown") return undefined;
            this.unknownPushes.remove(key, unknown);
            const ops =
              verdict === "deleted"
                ? this.deleteResponseOps(
                    { ok: true, result: undefined },
                    entityName,
                    id,
                    generation,
                    tag
                  )
                : this.deleteResponseOps(
                    response,
                    entityName,
                    id,
                    generation,
                    tag
                  );
            return this.clearResolvedAfter(
              entityName,
              id,
              await this.assignToState(...ops)
            );
          }
          this.unknownPushes.remove(key, unknown);
          const ops = this.deleteResponseOps(
            response,
            entityName,
            id,
            generation,
            tag
          );
          // After a success (whose ops bumped the lineage above); a failure
          // records its own error in place of the result-unknown one.
          const clear = response.ok
            ? this.clearResolvedUnknownErrors(entityName, id)
            : [];
          return ops.length + clear.length > 0
            ? this.assignToState(...ops, ...clear)
            : undefined;
        })
      )
      .catch(() => {
        // A writer exception: nobody awaits the late response.
      });
    const recorded = this.lineages.generationOf(entityName, id) === generation;
    const timedOut = deleteTimedOutError(ms);
    this.report(tag, "unknown", { error: timedOut });
    return this.rethrowAfter(
      held,
      this.assignToState(
        ...(recorded
          ? [this.unknownResultError(entityName, id, timedOut, tag)]
          : []),
        LocalStateUpdater.removeNetworkRequest(this.state, tag)
      )
    );
  }

  /**
   * The writes for a delete response that arrived in time. An unknown
   * server failure (`isUnknownServerFailure`) leaves the result unknown
   * (ADR-0009): the delete is registered as unknown (the pushes of the
   * entity in this lineage are refused) and verified by a pull
   * (`verifyAnswered`): NotFound means deleted (`confirmed`, handled as a
   * success), the base versionId means not deleted (`failed`, the server
   * error is recorded); otherwise the block stays (`unknown`) until a later
   * pull of the entity tells, `resolveUnknown`, or the entity is followed
   * again. Otherwise `deleteResponseOps`.
   */
  private async timelyDeleteOps(
    response: Settled<unknown>,
    entityName: EntityNameOf<TM>,
    id: string,
    generation: string,
    baseVersionId: string | null | undefined,
    tag: string
  ): Promise<GeneralUpdateOperation[]> {
    if (response.ok || !isUnknownServerFailure(response.error)) {
      if (response.ok) this.report(tag, "confirmed");
      else this.report(tag, "failed", { error: response.error });
      return this.deleteResponseOps(response, entityName, id, generation, tag);
    }
    const key = entityKey(entityName, id);
    const unknown = this.unknownPushes.add(key, generation, [], "delete", {
      baseVersionId,
      answered: true,
    });
    if (this.lineages.generationOf(entityName, id) !== generation) {
      // Replaced, unfollowed or reset meanwhile: nothing is recorded, and
      // it is not verified now (as a push of an older lineage).
      this.report(tag, "unknown", {
        error: deleteServerFailureUnknownError(response.error),
      });
      return [];
    }
    const verdict = await this.verifyAnswered(entityName, id, unknown);
    if (verdict !== "unknown") {
      this.unknownPushes.remove(key, unknown);
      if (verdict === "deleted") {
        this.report(tag, "confirmed");
        return [
          ...this.deleteResponseOps(
            { ok: true, result: undefined },
            entityName,
            id,
            generation,
            tag
          ),
          ...this.clearResolvedUnknownErrors(entityName, id),
        ];
      }
      const failure = provenNotAppliedError(response.error);
      this.report(tag, "failed", { error: failure });
      return this.deleteResponseOps(
        { ok: false, error: failure },
        entityName,
        id,
        generation,
        tag
      );
    }
    const error = deleteServerFailureUnknownError(response.error);
    this.report(tag, "unknown", { error });
    if (this.lineages.generationOf(entityName, id) !== generation) return [];
    return [this.unknownResultError(entityName, id, error, tag)];
  }

  /**
   * The writes for a settled delete request (timely or late). Only in the
   * lineage the delete was sent in (`generation`): a success unfollows the
   * entity (bumping its lineage), a failure records the error with the tag
   * (also when the entity is not followed).
   * An entity followed again (or unfollowed, reset) meanwhile is left as it
   * is, success included: the application replaced it, and its commits
   * since then must not be dropped (ADR-0009).
   */
  private deleteResponseOps(
    response: Settled<unknown>,
    entityName: EntityNameOf<TM>,
    id: string,
    generation: string,
    tag: string
  ): GeneralUpdateOperation[] {
    if (!response.ok) {
      // Recorded unless the entity was replaced, unfollowed or reset
      // meanwhile (also for an entity that was never followed).
      return this.lineages.generationOf(entityName, id) === generation
        ? [this.errorOf(entityName, id, "delete", response.error, tag)]
        : [];
    }
    if (!this.isSameLineage(entityName, id, generation)) return [];
    this.lineages.bump(entityName, id);
    return [
      LocalStateUpdater.unfollow(this.state, entityName, id),
      ...this.clearUnreachedOpsIfAny(entityName, id),
    ];
  }

  /**
   * Register the given entity. A result-unknown error about it that no
   * longer holds (the new lineage is not blocked) is cleared once the
   * follow is written (`clearResolvedAfter`).
   */
  async follow<EN extends EntityNameOf<TM>>(
    payload: FollowActionOf<TM, EN>["payload"]
  ) {
    const { entityName, entity, versionId } = payload;
    this.lineages.bump(entityName, entity.id);
    const written = await this.assignToState(
      LocalStateUpdater.follow(this.state, entityName, entity, versionId),
      // N4: the commits of the entries were replaced.
      ...this.clearUnreachedOpsIfAny(entityName, entity.id)
    );
    return this.clearResolvedAfter(entityName, entity.id, written);
  }

  /**
   * Register all the given entities.
   */
  async followAll<EN extends EntityNameOf<TM>>(
    payload: FollowAllActionOf<TM, EN>["payload"]
  ) {
    const { entityName, entities, versionsById } = payload;
    for (const entity of entities) {
      this.lineages.bump(entityName, entity.id);
    }
    const written = await this.assignToState(
      LocalStateUpdater.followAll(
        this.state,
        entityName,
        entities,
        versionsById
      ),
      ...entities.flatMap((entity) =>
        this.clearUnreachedOpsIfAny(entityName, entity.id)
      )
    );
    // As `follow`: result-unknown errors that no longer hold are cleared.
    const clear = entities.flatMap((entity) =>
      this.clearResolvedUnknownErrors(entityName, entity.id)
    );
    if (clear.length > 0) await this.assignToState(clear[0]);
    return written;
  }

  /**
   * Login with credentials, then register the user.
   */
  async login<UN extends UserEntityNameOf<TM>>(
    command: LoginActionOf<TM, UN>["payload"],
    tag: string
  ) {
    const held = await this.writeAheadAsync(
      tag,
      LocalStateUpdater.networkRequest(this.state, tag)
    );
    let ops: GeneralUpdateOperation[] = [];

    // Neither the command (credentials) nor the result (session) is in
    // the developer-tool events.
    const response = await settle(() =>
      this.traced(
        () => ({ method: "login", tag }),
        () => this.transport.login(command, this.sessionId)
      )
    );
    if (!response.ok) {
      this.report(tag, "failed", { error: response.error });
      ops.push(LocalStateUpdater.error(response.error, tag));
    } else {
      // The server logged in: the outcome is `confirmed` whatever happens
      // next. A failure to build the writes of its result (e.g. a malformed
      // response) is recorded and reported as its `followUpError`, never
      // as `failed` (as for a push the server applied).
      const result = response.result as any;
      try {
        ops.push(
          ...this.sessionOps(
            result.session,
            result.user as ResponseEntityOf<TM, UN> | undefined, // TODO Remove "as"
            result.versionId
          )
        );
        this.report(tag, "confirmed");
      } catch (e: any) {
        const followUpError = toError(e);
        this.report(tag, "confirmed", { followUpError });
        ops = [LocalStateUpdater.error(followUpError, tag)];
      }
    }
    ops.push(LocalStateUpdater.removeNetworkRequest(this.state, tag));

    return this.rethrowAfter(held, this.assignToState(...ops));
  }

  /**
   * Remove the session in CentralState and reset the LocalState.
   */
  async logout<UN extends UserEntityNameOf<TM>>(
    command: LogoutActionOf<TM, UN>["payload"]
  ) {
    await this.traced(
      () => ({ method: "logout" }),
      () => this.transport.logout(command, this.sessionId)
    );
    return this.resetState();
  }

  /**
   * The application resets the LocalState itself (Redux: "phenyl/reset"
   * dispatched by the application): every entity is dropped, so responses of
   * requests sent before belong to an older lineage. Synchronous. `write`
   * performs the reset and its result is returned; it defaults to
   * `writer.reset()` (the Redux adapter forwards the application's own action
   * instead).
   */
  reset(write: () => W = () => this.writer.reset()): W {
    this.lineages.reset();
    this.dropPullFailures.clear();
    this.retriedUnknown.clear();
    this.unknownPushes.clearTags();
    try {
      return write();
    } finally {
      // A custom `write` (the Redux adapter's) does not go through `writer`.
      this.syncEvents.flush();
    }
  }

  /**
   * Apply the VersionDiff (see `applyVersionDiff` of `@phenylene/sync-core`).
   * The diff is applied only when it carries an operation and starts at the
   * local versionId; otherwise the state is left unchanged (no automatic pull).
   * A diff for an entity that is not followed is ignored (no state change).
   */
  async patch<EN extends EntityNameOf<TM>>(
    versionDiff: PatchAction<EN>["payload"]
  ) {
    const { entityName, id } = versionDiff;
    if (!LocalStateFinder.hasEntity(this.state, { entityName, id })) {
      return this.assignToState();
    }
    const op = LocalStateUpdater.patch(this.state, versionDiff);
    const { operation } = toVersionDiffInput(versionDiff);
    if (Object.keys(op).length > 0 && operation != null) {
      // Applied: the diff's operation is under the local commits.
      const { own, unsent } = this.ownAndUnsent(
        entityName,
        id,
        toSyncState(
          LocalStateFinder.getEntityInfo(this.state, { entityName, id })
        )
      );
      this.queueRebase(entityName, id, "patch", {
        sent: own,
        pending: unsent,
        incoming: [operation],
        own,
      });
    }
    return this.assignToState(op);
  }

  /**
   * Push to the CentralState, then commit to LocalState.
   * If succeeded, unreached commits for entity are cleared
   * If push failed, the commit is not applied.
   */
  async pushAndCommit<EN extends EntityNameOf<TM>>(
    payload: PushAndCommitActionOf<TM, EN>["payload"],
    tag: string
  ) {
    const { id, entityName } = payload;
    const followed = this.isFollowed(entityName, id);
    return this.enqueue("pushAndCommit", entityName, id, tag, () =>
      followed && !this.isFollowed(entityName, id)
        ? // Unfollowed or reset (logout) while waiting: not pushed.
          this.assignToState()
        : this.pushAndCommitNow(payload, tag)
    );
  }

  /**
   * The local commits pushed together with the operation are read right
   * before sending. The operation is validated (as a commit on the current
   * head, result discarded) before the network request tag is registered, so
   * an entity that was never followed rejects without leaking the tag.
   */
  private async pushAndCommitNow<EN extends EntityNameOf<TM>>(
    payload: PushAndCommitActionOf<TM, EN>["payload"],
    tag: string
  ) {
    const { id, entityName } = payload;
    return this.pushAndCommitAfterDrop(payload, tag).finally(() =>
      this.forgetDropPullFailure(tag, entityName, id)
    );
  }

  /** `pushAndCommitNow` (whose drop-pull failure is forgotten after it). */
  private async pushAndCommitAfterDrop<EN extends EntityNameOf<TM>>(
    payload: PushAndCommitActionOf<TM, EN>["payload"],
    tag: string
  ) {
    const { operation, id, entityName } = payload;
    // Throws for an entity that is not followed or an inapplicable operation.
    LocalStateUpdater.commit(this.state, payload);
    let held = await this.writeAheadAsync(
      tag,
      LocalStateUpdater.networkRequest(this.state, tag)
    );
    if (this.hasConfirmedCommits(entityName, id)) {
      const dropHeld = await this.dropConfirmedCommits(entityName, id, tag);
      held ??= dropHeld;
    }
    if (
      !this.isFollowed(entityName, id) ||
      this.hasConfirmedCommits(entityName, id)
    ) {
      // Unfollowed or reset while the tag was being registered (or during
      // the pull of `dropConfirmedCommits`), or confirmed commits that could
      // not be removed (not sent again).
      return this.rethrowAfter(
        held,
        this.assignToState(
          LocalStateUpdater.removeNetworkRequest(this.state, tag)
        )
      );
    }
    // Read in the same synchronous stretch as the request is sent.
    const generation = this.lineages.generationOf(entityName, id);
    // Legacy ids are not persisted here (the tag write is done): they only
    // arise for a LocalState without ids, and fall back to deep equality.
    const { state } = this.readEntity(entityName, id);
    const { versionId, commits } = state;
    const idsAtSend = state.commitIds ?? [];
    const operationId = this.createOperationId();
    const operations = [...commits, operation];
    const blocker = this.pushBlockerFor(entityName, id, {
      baseVersionId: versionId,
      operations,
      ids: [...idsAtSend, operationId],
    });
    if (blocker !== undefined) {
      // An earlier push's result is unknown (ADR-0009): the operation is
      // neither sent nor committed.
      return this.rethrowAfter(
        held,
        this.assignToState(
          this.refusedPushError(entityName, id, blocker, tag),
          LocalStateUpdater.removeNetworkRequest(this.state, tag)
        )
      );
    }
    return this.rethrowAfter(
      held,
      this.runPush({
        entityName,
        id,
        tag,
        generation,
        command: {
          id,
          operations,
          entityName,
          versionId: versionId as string | null,
        },
        sent: {
          baseVersionId: versionId,
          operations,
          ids: [...idsAtSend, operationId],
        },
        toBase: (current) =>
          withPushedOperation(
            current,
            { commits, ids: idsAtSend },
            { operation, id: operationId }
          ),
        onSuccess: () => [
          LocalStateUpdater.clearUnreachedCommitsByEntityInfo(
            this.state,
            entityName,
            id
          ),
        ],
        onFailure: () => [],
      })
    );
  }

  /**
   * Whether the entity is in the LocalState.
   * Queued operations check it at the call and when they start: an entity
   * that was followed at the call but is gone when the operation starts
   * (unfollowed, or reset by logout) is skipped silently. An entity that was
   * never followed still makes the operation reject, as before.
   */
  private isFollowed(entityName: EntityNameOf<TM>, id: string): boolean {
    return LocalStateFinder.hasEntity(this.state, { entityName, id });
  }

  /**
   * Whether a response to a request sent at `generation` may be applied:
   * the entity is still followed and was not replaced meanwhile.
   */
  private isSameLineage(
    entityName: EntityNameOf<TM>,
    id: string,
    generation: string
  ): boolean {
    return (
      this.isFollowed(entityName, id) &&
      this.lineages.generationOf(entityName, id) === generation
    );
  }

  /**
   * Removes the unreachedCommits entries of an entity that is unfollowed or
   * followed again (its commits are replaced, N4). Empty when there is none,
   * so that the assign payload is unchanged.
   */
  private clearUnreachedOpsIfAny(
    entityName: string,
    id: string
  ): GeneralUpdateOperation[] {
    const has = this.state.unreachedCommits.some(
      (c) => c.entityName === entityName && c.id === id
    );
    return has
      ? [
          LocalStateUpdater.clearUnreachedCommitsByEntityInfo(
            this.state,
            entityName,
            id
          ),
        ]
      : [];
  }

  /**
   * The writes of setSession / login: the session, and the follow of the
   * user when both the user and its versionId are given (as
   * `LocalStateUpdater.setSession`). Bumps the user's generation when its
   * entity info is replaced.
   *
   * The user entity's local commits are never dropped (they may be the
   * only copy, e.g. restored after a restart without a session, ADR-0014):
   * - No commits (or not followed): followed as before (`follow`), its
   *   unreachedCommits entries cleared.
   * - Commits, nothing of the entity in flight or queued, and no push of
   *   unknown result blocking it: rebased onto the user
   *   (`LocalStateUpdater.rebaseFollowed`: origin and versionId replaced,
   *   commits and commitIds kept, so are its unreachedCommits entries),
   *   in a new lineage.
   * - Otherwise (a request in flight or queued, a blocking push of unknown
   *   result, or commits that cannot be applied to the user): the entity
   *   info is kept as it is, in the same lineage, and only the session is
   *   set. A new lineage would discard the response in flight (its commits
   *   would be sent again: without operation ids, or on a server that
   *   ignores them, applied twice) or unblock the unknown push (ADR-0009).
   *   With a request in flight or queued, its response or the next push /
   *   pull brings the entity up to date. Commits that cannot be applied to
   *   the user are a conflict: push / pull do not resolve it, the
   *   application has to follow the entity again (dropping the commits).
   */
  private sessionOps<UN extends UserEntityNameOf<TM>>(
    session: Session<UN>,
    user: ResponseEntityOf<TM, UN> | undefined | null,
    versionId: string | undefined | null
  ): GeneralUpdateOperation[] {
    const sessionOnly = LocalStateUpdater.setSession(this.state, session, null);
    if (user == null || versionId == null) return [sessionOnly];
    const entityName = session.entityName as EntityNameOf<TM>;
    const { id } = user;
    const info = this.isFollowed(entityName, id)
      ? LocalStateFinder.getEntityInfo(this.state, { entityName, id })
      : undefined;
    if (info === undefined || info.commits.length === 0) {
      this.lineages.bump(entityName, id);
      return [
        LocalStateUpdater.setSession(this.state, session, user, versionId),
        ...this.clearUnreachedOpsIfAny(entityName, id),
      ];
    }
    const key = entityKey(entityName, id);
    if (
      this.entityQueue.isBusy(key) ||
      this.unknownPushes.blocks(
        key,
        this.lineages.generationOf(entityName, id),
        commitIdsOf(info) ?? []
      )
    ) {
      return [sessionOnly];
    }
    const rebase = LocalStateUpdater.rebaseFollowed(
      this.state,
      entityName,
      user as ResponseEntityOf<TM, EntityNameOf<TM>>,
      versionId
    );
    if (rebase === undefined) return [sessionOnly];
    this.lineages.bump(entityName, id);
    return [sessionOnly, rebase];
  }

  /**
   * unreachedCommits / offline bookkeeping for a failed push. The entry
   * records the operation ids of the sent commits (H8: repush then sends
   * those commits by id), when they are those of the LocalState (not legacy
   * ids that were never persisted) and the entity has no count-only entry
   * (written by an older version); otherwise the count-only entry as before.
   */
  private networkFailureOps(
    e: any,
    entityName: EntityNameOf<TM>,
    id: string,
    sent: SentPush
  ): GeneralUpdateOperation[] {
    if (e == null || e.type !== "NetworkFailed") return [];
    const stateIds = new Set(
      commitIdsOf(
        LocalStateFinder.getEntityInfo(this.state, { entityName, id })
      ) ?? []
    );
    const hasCountOnlyEntry = this.state.unreachedCommits.some(
      (c) => c.entityName === entityName && c.id === id && c.commitIds == null
    );
    const byIds =
      sent.ids !== undefined &&
      sent.ids.length === sent.operations.length &&
      !hasCountOnlyEntry &&
      sent.ids.every((commitId) => stateIds.has(commitId));
    return [
      byIds
        ? addUnreachedCommitIds(this.state, entityName, id, sent.ids!)
        : LocalStateUpdater.addUnreachedCommits(this.state, {
            id,
            entityName,
            commitCount: sent.operations.length,
          }),
      LocalStateUpdater.offline(),
    ];
  }

  /**
   * The push of an unreachedCommits entry. With `commitIds`: the commits of
   * the entry still in the LocalState (by id), sent as the prefix of the
   * commits up to the last of them (a push is always a prefix). When none
   * of them is found, `null` (the entry is dropped) only if the ids of the
   * state are its own (not `relabelled` by `ensureCommitIds` in this read,
   * and no legacy id among them): otherwise the commits of the entry may
   * be there under legacy ids (e.g. a commit by the public
   * `LocalStateUpdater`, which adds a legacy id or unsets `commitIds`, or an
   * older version wrote the state), so the first `commitCount` commits are sent,
   * as for an entry without `commitIds` (written by an older version).
   */
  private planRepush<E>(
    state: EntitySyncState<E>,
    unreachedCommit: UnreachedCommit<EntityNameOf<TM>>,
    relabelled: boolean
  ) {
    const { commitIds, commitCount } = unreachedCommit;
    if (commitIds == null) return planPush(state, commitCount);
    const stateIds = state.commitIds ?? [];
    const wanted = new Set(commitIds);
    const last = stateIds.reduce(
      (found, commitId, i) => (wanted.has(commitId) ? i : found),
      -1
    );
    if (last >= 0) return planPush(state, last + 1);
    const trusted =
      !relabelled &&
      stateIds.every((commitId) => isTrustedOperationId(commitId));
    return trusted ? null : planPush(state, commitCount);
  }

  /**
   * Send a push and apply its response (shared by push, commitAndPush,
   * pushAndCommit and repush).
   *
   * - Response of an older lineage (see the class comment): nothing is
   *   confirmed. After a successful response, an entity that is still
   *   followed, with no logout / reset since the push was sent, is caught up by pulls in its new lineage
   *   (`catchUpAfterDiscardedPush`); then the tag is removed.
   * - Failure: `error` + `task.onFailure(e)`.
   * - Normal response: the result of `applyPushResult` is assigned.
   * - Stale response (`@phenylene/sync-core` reports `needsPull`): the entity is
   *   pulled first (`pullUntilApplied`: a stale pull response is retried from
   *   the current versionId, at most `MAX_STALE_PUSH_PULL_ATTEMPTS` pulls),
   *   and only then the confirmed commits are removed and the pull result is
   *   applied, in a single assign, so that no subscriber ever sees the state
   *   without the pushed operations. If the pulls fail or every attempt is
   *   stale, the confirmed commits are still removed (the server has applied
   *   them) and a `followUpPullError` is recorded with the push tag; origin
   *   then lacks those operations until the next successful pull.
   *
   * Nothing is pulled or recorded for a push sent before a session boundary
   * (logout / reset; see `Lineages.isSameSession`).
   * Everything derived from the state is computed right before the assign.
   */
  private async runPush<EN extends EntityNameOf<TM>>(
    pushTask: PushTask<TM, EN>
  ): Promise<W> {
    // The ids go on the wire with the command (ADR-0012), when sendable.
    const operationIds = this.operationIdsToSend(
      pushTask.entityName,
      pushTask.id,
      pushTask.sent
    );
    // Whether the server had proven dedup when the push is sent: a push of
    // unknown result is resent only then (`isResendable`).
    const withIds: PushTask<TM, EN> =
      operationIds === undefined
        ? pushTask
        : {
            ...pushTask,
            command: { ...pushTask.command, operationIds },
            dedupProvenAtSend: this.serverDeduplicates,
          };
    const task: PushTask<TM, EN> = {
      ...withIds,
      echoableOwn: this.echoableOwnOf(withIds),
    };
    const { generation } = task;
    this.inFlight.set(entityKey(task.entityName, task.id), {
      generation,
      sent: task.sent,
      // A pushAndCommit sends its operation after the commits.
      commitCount: task.sent.operations.length - (task.toBase ? 1 : 0),
    });

    // The epoch the lineage was captured in, so a matching lineage implies
    // that no logout / reset happened since.
    const session = this.lineages.sessionOf(generation);
    const ms = this.requestTimeoutMs;
    if (ms === undefined) {
      // Without a timeout: no timer and no race, the transport is called as
      // before (the response is handled by `handlePushResponse`).
      const response = await settle(() =>
        this.traced(
          () => pushRequestOf(task),
          () => this.transport.push(task.command, this.sessionId)
        )
      );
      return this.handleTimelyPushResponse(task, session, response);
    }
    const late = settle(() =>
      this.traced(
        () => pushRequestOf(task),
        () => this.transport.push(task.command, this.sessionId)
      )
    );
    const requestId = this.lastRequestId;
    const raced = await raceTimeout(late, ms);
    if (raced === TIMED_OUT) {
      this.tracedTimeout(requestId, () => pushRequestOf(task), ms);
      return this.pushTimedOut(task, session, late, ms);
    }
    return this.handleTimelyPushResponse(task, session, raced);
  }

  /**
   * `handlePushResponse` for a response that arrived in time, then the
   * result-unknown errors of the entity that no longer hold are cleared
   * (`clearResolvedUnknownErrors`: the push was sent, so nothing blocked
   * the entity; e.g. a delete-unknown error of an older lineage).
   */
  private async handleTimelyPushResponse<EN extends EntityNameOf<TM>>(
    task: PushTask<TM, EN>,
    session: SessionMark,
    response: Settled<unknown>
  ): Promise<W> {
    const written = await this.handlePushResponse(task, session, response);
    return this.clearResolvedAfter(task.entityName, task.id, written);
  }

  /**
   * A push request that did not settle within `requestTimeoutMs` (ADR-0009).
   * Its result is unknown: the server may have applied it. The operation
   * finishes now (the entity's queue is released): the tag is removed and a
   * `pushTimedOutError` is recorded (unless the lineage changed), the
   * commits are kept, and nothing is added to unreachedCommits (repush must
   * not re-send them). Until the late response is processed, the entity is
   * not pushed (`pushBlocker`). The late response is processed in the
   * entity's queue exactly as a timely one would be (`handlePushResponse`)
   * when it resolves the result (`resolvesUnknownPush`): success confirms
   * the sent commits (by id; stale path / N2 catch-up included), an error
   * that proves it was not applied (`isServerRejection`) records the error
   * and the commits become pushable again. Any other late response keeps
   * the block (`lateUnresolvedPush`; a server answer is then verified by a
   * pull).
   */
  private async pushTimedOut<EN extends EntityNameOf<TM>>(
    task: PushTask<TM, EN>,
    session: SessionMark,
    late: Promise<Settled<unknown>>,
    ms: number
  ): Promise<W> {
    const { entityName, id, tag, generation } = task;
    const key = entityKey(entityName, id);
    const unknown = this.addUnknownPush(task);
    // Tracked as unknown from now on (`ownAndUnsent`).
    this.landed(task);
    void late
      .then((response) =>
        this.entityQueue.run(key, async () => {
          if (unknown.resolvedByResend) {
            // A resend with the same ids was answered by a deduplicating
            // server (ADR-0012): the result is known, whatever this says.
            return undefined;
          }
          if (!resolvesUnknownPush(response)) {
            // The response tells nothing about the push (a failure made on
            // the client, e.g. NetworkFailed or an undecodable body, or a
            // malformed result): the server may have applied it. The block
            // stays (escape: follow the entity again), and nothing is added
            // to unreachedCommits (repush must not re-send the commits).
            return this.lateUnresolvedPush(task, unknown, response);
          }
          this.unknownPushes.remove(key, unknown);
          const written = await this.handlePushResponse(
            task,
            session,
            response
          );
          // The result is known: the result-unknown errors recorded about
          // this push (the timeout, refused pushes) no longer hold, unless
          // another one still blocks the entity. Any other error is kept
          // (e.g. the server error just recorded).
          return this.clearResolvedAfter(entityName, id, written);
        })
      )
      .catch(() => {
        // A writer exception thrown after the write was applied: nobody
        // awaits the late response (see the class comment).
      });
    const discarded = !this.isSameLineage(entityName, id, generation);
    const timedOut = pushTimedOutError(ms);
    this.report(tag, "unknown", { error: timedOut }, true);
    return this.assignToState(
      ...(discarded
        ? []
        : [this.unknownResultError(entityName, id, timedOut, tag)]),
      LocalStateUpdater.removeNetworkRequest(this.state, tag)
    );
  }

  /**
   * Registers the push of `task` as of unknown result (`pushBlocker`);
   * `answered`: the server answered it (see `UnknownPush.answered`).
   */
  private addUnknownPush<EN extends EntityNameOf<TM>>(
    task: PushTask<TM, EN>,
    answered = false
  ): UnknownPush {
    const { ids, operations } = task.sent;
    const usable =
      ids !== undefined && ids.length === operations.length ? ids : [];
    const trusted = usable.filter((opId) => isTrustedOperationId(opId));
    return this.unknownPushes.add(
      entityKey(task.entityName, task.id),
      task.generation,
      trusted,
      "push",
      {
        idsCoverSent:
          operations.length > 0 && trusted.length === operations.length,
        baseVersionId: task.command.versionId,
        answered,
        // A pushAndCommit (`toBase`) also sent its operation, which is not
        // in the commits.
        sentCommitCount: operations.length - (task.toBase ? 1 : 0),
        operationIdsSent: task.command.operationIds !== undefined,
        dedupProvenAtSend: task.dedupProvenAtSend === true,
        extraOperation: task.toBase !== undefined,
      }
    );
  }

  /**
   * Verifies an unknown push / delete that the server has answered
   * (`unknown.answered`) by a pull of the entity (ADR-0009). Each operation
   * the server applies adds a version, so:
   * - `notApplied`: a push: the pull found the request's base versionId
   *   (nothing was applied since it was sent; this needs the client to
   *   have been at the server's version when it pushed); a delete: the pull
   *   found the entity, whatever its versionId;
   * - `deleted`: a delete, and the pull answered NotFound;
   * - `unknown`: anything else (another versionId, which may also come from
   *   another client's write: conservative; a failed pull; no base).
   * Sends the pull only; nothing is written. Not queued: called from inside
   * the entity's queued task.
   */
  private async verifyAnswered(
    entityName: EntityNameOf<TM>,
    id: string,
    unknown: UnknownPush
  ): Promise<"notApplied" | "deleted" | "unknown"> {
    const { baseVersionId } = unknown;
    if (baseVersionId === undefined) return "unknown";
    const pulled = await settle(() =>
      this.sendPull({ entityName, id, versionId: baseVersionId })
    );
    return verdictOf(unknown, pulled);
  }

  /**
   * After a pull of the entity (sent when the entries `answered` were
   * already answered) settled with `pulled`: the entries it proves not
   * applied are removed, and so are the deletes it proves applied.
   * `deleted`: one of those deletes was sent in the lineage `generation`
   * (the entity must be unfollowed; a delete of an older lineage never
   * unfollows the entity followed again since, as a delete response).
   */
  private settleAnsweredByPull(
    key: string,
    answered: readonly UnknownPush[],
    pulled: Settled<unknown>,
    generation: string
  ): { deleted: boolean } {
    let deleted = false;
    for (const unknown of answered) {
      const verdict = verdictOf(unknown, pulled);
      if (verdict === "unknown") continue;
      this.unknownPushes.remove(key, unknown);
      if (verdict === "deleted" && unknown.generation === generation) {
        deleted = true;
      }
    }
    return { deleted };
  }

  /**
   * A late push response that does not resolve the unknown result
   * (`resolvesUnknownPush`): the error is recorded with the tag unless the
   * lineage changed; the commits and the block are kept. When the server
   * answered (an unknown server failure, a malformed response), the push is
   * then verified by a pull (`verifyAnswered`): if it was not applied, the
   * block is removed and the server error (or the malformed-response
   * error) is recorded in place of the result-unknown one.
   */
  private async lateUnresolvedPush<EN extends EntityNameOf<TM>>(
    task: PushTask<TM, EN>,
    unknown: UnknownPush,
    response: Settled<unknown>
  ): Promise<W | undefined> {
    const { entityName, id, tag, generation } = task;
    const answered = response.ok || isUnknownServerFailure(response.error);
    const error = answered
      ? unknownAnswerError("push", response)
      : pushLateFailureError(response.error);
    if (this.isSameLineage(entityName, id, generation)) {
      await this.assignToState(
        this.unknownResultError(entityName, id, error, tag)
      );
    }
    if (!answered) return undefined;
    unknown.answered = true;
    const verdict = await this.verifyAnswered(entityName, id, unknown);
    if (verdict !== "notApplied") return undefined;
    this.unknownPushes.remove(entityKey(entityName, id), unknown);
    const failure = response.ok
      ? malformedNotAppliedError()
      : provenNotAppliedError(response.error);
    return this.clearResolvedAfter(
      entityName,
      id,
      await (this.isSameLineage(entityName, id, generation)
        ? this.assignToState(this.errorOf(entityName, id, "push", failure, tag))
        : this.assignToState())
    );
  }

  /**
   * A push the server answered in time without telling whether it applied
   * it (`unknownAnswerError`). It is registered as unknown (`pushBlocker`)
   * and verified by a pull (`verifyAnswered`): when the pull proves that it
   * was not applied, it is handled as a failed push (`failed`, the server
   * error, or the malformed-response error, is recorded; the commits may be
   * pushed again); otherwise its result stays unknown (`unknown`, the
   * entity's pushes are refused until a later pull of the entity proves it,
   * `resolveUnknown`, or the entity is followed again).
   */
  private async timelyAnsweredPush<EN extends EntityNameOf<TM>>(
    task: PushTask<TM, EN>,
    response: Settled<unknown>
  ): Promise<W> {
    const { entityName, id, tag, generation } = task;
    const key = entityKey(entityName, id);
    const unknown = this.addUnknownPush(task, true);
    const error = unknownAnswerError("push", response);
    if (!this.isSameLineage(entityName, id, generation)) {
      // A response of an older lineage records nothing and is not verified
      // now (the entry blocks only commits that carry its ids; a later
      // pull of the entity may verify it).
      this.report(tag, "unknown", { error });
      return this.assignToState(
        LocalStateUpdater.removeNetworkRequest(this.state, tag)
      );
    }
    const verdict = await this.verifyAnswered(entityName, id, unknown);
    const discarded = !this.isSameLineage(entityName, id, generation);
    const removeTag = LocalStateUpdater.removeNetworkRequest(this.state, tag);
    const failure = response.ok
      ? malformedNotAppliedError()
      : provenNotAppliedError(response.error);
    if (verdict === "notApplied") {
      this.unknownPushes.remove(key, unknown);
      this.report(tag, "failed", { error: failure });
      return discarded
        ? this.assignToState(removeTag)
        : this.assignToState(
            this.errorOf(entityName, id, "push", failure, tag),
            ...task.onFailure(failure),
            removeTag
          );
    }
    this.report(tag, "unknown", { error });
    return this.assignToState(
      ...(discarded
        ? []
        : [this.unknownResultError(entityName, id, error, tag)]),
      removeTag
    );
  }

  /**
   * The part of `runPush` after the push request settled (also used for a
   * response that arrives after the timeout, `pushTimedOut`; the tag is
   * then already gone).
   */
  private async handlePushResponse<EN extends EntityNameOf<TM>>(
    task: PushTask<TM, EN>,
    session: SessionMark,
    response: Settled<unknown>
  ): Promise<W> {
    const { entityName, id, tag, generation } = task;
    this.landed(task);
    const removeTag = () =>
      LocalStateUpdater.removeNetworkRequest(this.state, tag);
    // Re-followed, unfollowed or reset while the request was in flight.
    const discarded = !this.isSameLineage(entityName, id, generation);
    if (
      (!response.ok && isUnknownServerFailure(response.error)) ||
      (response.ok && !isPushResult(response.result))
    ) {
      // The server answered without telling whether it applied the push
      // (ADR-0009): an error marked "unknown", an unmarked InternalServer,
      // or a malformed response. Verified by a pull. Not reached for a late
      // response (`resolvesUnknownPush`).
      return this.timelyAnsweredPush(task, response);
    }
    if (!response.ok) {
      // A failed request confirms nothing and needs no catch-up.
      this.report(tag, "failed", { error: response.error });
      return discarded
        ? this.assignToState(removeTag())
        : this.assignToState(
            this.errorOf(entityName, id, "push", response.error, tag),
            ...task.onFailure(response.error),
            removeTag()
          );
    }
    // A successful response of the expected shape: the server applied the
    // sent operations (`SyncTransport`), whether or not it can be brought
    // into the LocalState.
    this.noteDeduplication(task, response.result);
    if (discarded) this.recordConfirmed(entityName, id, task.sent);
    // The server took the push: the entity exists and the session may
    // push it (delivered with the result's write).
    else this.syncEvents.queueClear(entityName, id, isClearedByConfirmedPush);
    // The resend after `resolveUnknown(..., "retry")` has been applied.
    if (!discarded) this.retriedUnknown.delete(entityKey(entityName, id));
    // Overwritten with a `followUpError` where one is recorded below.
    this.report(tag, "confirmed");
    try {
      return await (discarded
        ? this.catchUpAfterDiscardedPush(
            entityName,
            id,
            tag,
            session,
            removeTag
          )
        : this.applyPushResponse(
            task,
            session,
            response.result as PushResult<ResponseEntityOf<TM, EN>>,
            removeTag
          ));
    } catch (e: any) {
      // The response was written, but the writer threw afterwards (e.g. a
      // Redux store subscriber): not a failure of the push (the server
      // applied it and so did the LocalState, tag removal included). Thrown
      // as is, as Redux's `dispatch` would.
      if (e instanceof AppliedWriteError) throw e.error;
      if (e instanceof UnobservableWriteError) {
        // Same session by construction (`assignPushResult`).
        const followUpError = pushResultWriteUnknownError(e.error);
        this.report(tag, "confirmed", { followUpError });
        return this.assignToState(
          this.errorOf(entityName, id, "push", followUpError, tag),
          removeTag()
        );
      }
      // e.g. a malformed follow-up pull response or an internal error:
      // recorded like a failed request, but not after a logout / reset (reachable: the
      // catch-up path and the follow-up pulls await, so a boundary may have
      // passed when this throws). The tag is always removed.
      this.report(tag, "confirmed", { followUpError: toError(e) });
      return this.assignToState(
        ...(this.lineages.isSameSession(session)
          ? [LocalStateUpdater.error(toError(e), tag)]
          : []),
        removeTag()
      );
    }
  }

  /** The part of `runPush` after a successful push request. */
  private async applyPushResponse<EN extends EntityNameOf<TM>>(
    task: PushTask<TM, EN>,
    session: SessionMark,
    result: PushResult<ResponseEntityOf<TM, EN>>,
    removeTag: () => GeneralUpdateOperation
  ) {
    const { entityName, id, tag, generation } = task;
    const applyToCurrent = () => {
      const current = toSyncState(
        LocalStateFinder.getEntityInfo(this.state, { entityName, id })
      ) as EntitySyncState<ResponseEntityOf<TM, EN>>;
      const base = task.toBase ? task.toBase(current) : current;
      return applyPushResult(base, task.sent, result);
    };

    const pushed = applyToCurrent();
    // The response has the expected shape (`isPushResult`, checked in
    // `runPush`): the server applied the sent operations. Recorded before
    // any write, so that it holds even if the write does not land (F1).
    this.recordConfirmed(entityName, id, task.sent);
    if (pushed.outcome.type !== "stale") {
      // The server's operations before the push (`result.operations`) are
      // those the sent ones were rebased over (ADR-0015).
      this.queueRebase(
        entityName,
        id,
        "push",
        {
          sent: task.sent.operations,
          // Commits made while the push was in flight, rebased over the
          // same operations.
          pending: pushed.state.commits,
          incoming: result.hasEntity ? undefined : result.operations,
          // The server's operations between the push's base and its own
          // application: the client's own operations only when this push
          // may resend some (`echoableOwnOf`). Otherwise a foreign
          // operation identical to a sent one is a concurrent change.
          own: task.echoableOwn ?? [],
        },
        tag
      );
      return this.assignPushResult(
        tag,
        session,
        ...task.onSuccess(),
        ...this.clearFollowUpPullErrorOf(tag, entityName, id),
        entityInfoToOperation(entityName, id, pushed.state),
        removeTag()
      );
    }

    // Stale: pull before assigning anything. The pull result is applied to
    // the state with the confirmed commits removed, recomputed after each
    // response (commits may have been added while the pull was in flight).
    return this.pullUntilApplied(
      entityName,
      id,
      generation,
      () => applyToCurrent().state,
      (outcome) => {
        switch (outcome.type) {
          case "discarded":
            // The push succeeded, but its lineage was replaced meanwhile.
            return this.catchUpAfterDiscardedPush(
              entityName,
              id,
              tag,
              session,
              removeTag
            );
          case "applied": {
            // The pull brings the server's operations since the local
            // versionId, the pushed ones among them.
            const { own, unsent } = this.ownAndUnsent(
              entityName,
              id,
              outcome.state
            );
            this.queueRebase(
              entityName,
              id,
              "push",
              {
                sent: task.sent.operations,
                pending: [...own, ...unsent],
                incoming: outcome.operations,
                own: [...own, ...task.sent.operations],
              },
              tag
            );
            return this.assignPushResult(
              tag,
              session,
              ...task.onSuccess(),
              ...this.clearFollowUpPullErrorOf(tag, entityName, id),
              entityInfoToOperation(entityName, id, outcome.state),
              removeTag()
            );
          }
          case "failed": {
            // The confirmed commits are still removed (the server has them).
            const followUpError = followUpPullError(outcome.error);
            this.report(tag, "confirmed", { followUpError });
            return this.assignPushResult(
              tag,
              session,
              ...task.onSuccess(),
              entityInfoToOperation(entityName, id, outcome.state),
              this.errorOf(entityName, id, "push", followUpError, tag),
              removeTag()
            );
          }
        }
      }
    );
  }

  /**
   * Clears `state.error` when it is the follow-up pull error recorded with
   * `tag` for this entity by `dropConfirmedCommits` (whose pull failed): the
   * push of the same tag and entity has been applied, and its result caught
   * origin up. Any other error is kept (e.g. that of another entry of the
   * same repush). Empty otherwise.
   */
  private clearFollowUpPullErrorOf(
    tag: string,
    entityName: EntityNameOf<TM>,
    id: string
  ): GeneralUpdateOperation[] {
    if (this.dropPullFailures.get(tag) !== entityKey(entityName, id)) {
      return [];
    }
    this.dropPullFailures.delete(tag);
    // `LocalStateUpdater.error` stores the tag next to the error fields.
    const error = this.state.error as
      { actionTag?: string; message?: unknown } | undefined;
    return error != null &&
      error.actionTag === tag &&
      typeof error.message === "string" &&
      error.message.startsWith(FOLLOW_UP_PULL_ERROR_PREFIX)
      ? [LocalStateUpdater.resolveError()]
      : [];
  }

  /**
   * A successful push response was discarded because the lineage changed
   * while it was in flight. If the entity is still followed and no logout /
   * reset happened since the push was sent (re-followed by follow /
   * followAll / setSession, possibly with an older snapshot), its new
   * lineage may be older than the server (which has the pushed operations),
   * so it is caught up with `pullUntilApplied` (base
   * version checked, local commits kept, stale responses retried). Nothing is
   * pulled or recorded after logout / reset, or when the
   * entity is unfollowed. If the lineage changes again during the catch-up,
   * its response or failure is discarded. Not queued: called from inside the
   * entity's queued task. The push tag is removed in the same assign.
   */
  private async catchUpAfterDiscardedPush<EN extends EntityNameOf<TM>>(
    entityName: EN,
    id: string,
    tag: string,
    session: SessionMark,
    removeTag: () => GeneralUpdateOperation
  ) {
    if (
      !this.lineages.isSameSession(session) ||
      !this.isFollowed(entityName, id)
    ) {
      // Logout / reset, or unfollowed: nothing to catch up.
      return this.assignPushResult(tag, session, removeTag());
    }
    return this.pullUntilApplied(
      entityName,
      id,
      this.lineages.generationOf(entityName, id),
      () =>
        toSyncState(
          LocalStateFinder.getEntityInfo(this.state, { entityName, id })
        ) as EntitySyncState<ResponseEntityOf<TM, EN>>,
      (outcome) => {
        switch (outcome.type) {
          case "discarded":
            return this.assignPushResult(tag, session, removeTag());
          case "applied":
            return this.assignPushResult(
              tag,
              session,
              originChangeToOperation(entityName, id, outcome.state),
              removeTag()
            );
          case "failed": {
            const followUpError = followUpPullError(outcome.error);
            this.report(tag, "confirmed", { followUpError });
            return this.assignPushResult(
              tag,
              session,
              this.errorOf(entityName, id, "push", followUpError, tag),
              removeTag()
            );
          }
        }
      }
    );
  }

  /**
   * Pulls the entity after a successful push (N1 follow-up pull and N2
   * catch-up). A stale pull response (the versionId moved meanwhile, e.g. by
   * a VersionDiff) is retried from the then-current versionId, at most
   * `MAX_STALE_PUSH_PULL_ATTEMPTS` pulls in total; nothing is assigned
   * between attempts. `finish` is called exactly once, in the same
   * synchronous stretch as the last response is read (so nothing written
   * meanwhile is overwritten), with:
   * - `discarded`: the lineage `generation` was replaced while a pull was in
   *   flight. A logout / reset replaces every lineage (the generation
   *   contains the epoch), so it is covered too. Callers start this
   *   synchronously after checking the lineage / session, and a retry follows
   *   a passed lineage check, so no boundary can pass before a pull is sent;
   * - `applied`: the pull result applied to `base()`;
   * - `failed`: `base()` and the pull error (or an exhaustion error).
   */
  private async pullUntilApplied<EN extends EntityNameOf<TM>, R>(
    entityName: EN,
    id: string,
    generation: string,
    base: () => EntitySyncState<ResponseEntityOf<TM, EN>>,
    finish: (outcome: FollowUpPullOutcome<ResponseEntityOf<TM, EN>>) => R
  ): Promise<R> {
    for (let attempt = 1; ; attempt++) {
      const { versionId: pullBaseVersionId } = LocalStateFinder.getEntityInfo(
        this.state,
        { entityName, id }
      );
      const query = { id, entityName, versionId: pullBaseVersionId };
      const pulled = await settle(() =>
        this.requestTimeoutMs === undefined
          ? this.tracedPull(query)
          : this.sendPull(query)
      );
      if (!this.isSameLineage(entityName, id, generation)) {
        return finish({ type: "discarded" });
      }
      const state = base();
      // A malformed response is handled like a failed pull.
      const afterPull = pulled.ok
        ? settleSync(() =>
            applyPullResult(
              state,
              { baseVersionId: pullBaseVersionId },
              pulled.result as PullResult<ResponseEntityOf<TM, EN>>
            )
          )
        : pulled;
      let outcome: FollowUpPullOutcome<ResponseEntityOf<TM, EN>>;
      if (!afterPull.ok) {
        outcome = { type: "failed", state, error: afterPull.error };
      } else if (afterPull.result.outcome.type === "applied") {
        outcome = {
          type: "applied",
          state: afterPull.result.state,
          operations: pulled.ok ? pulledOperationsOf(pulled.result) : undefined,
        };
      } else if (attempt < MAX_STALE_PUSH_PULL_ATTEMPTS) {
        // Stale pull response: retry from the current versionId.
        continue;
      } else {
        outcome = {
          type: "failed",
          state,
          error: createError(
            `the local state could not catch up (${attempt} pull responses were stale)`,
            "InvalidData"
          ),
        };
      }
      // Outside any try: an error thrown by `finish` is not a pull failure.
      return finish(outcome);
    }
  }

  /**
   * Request a pull for the entity and apply the response. Not queued: callers
   * are queued themselves.
   * Rejects when the request fails or when the entity is not followed at the
   * time of the request. A response for an entity that was re-followed,
   * unfollowed or reset meanwhile is ignored.
   */
  private async pullEntity<EN extends EntityNameOf<TM>>(
    entityName: EN,
    id: string
  ) {
    const generation = this.lineages.generationOf(entityName, id);
    const { versionId } = LocalStateFinder.getEntityInfo(this.state, {
      entityName,
      id,
    });
    const pullQuery = {
      id,
      entityName,
      versionId,
    };
    // The unknown pushes / deletes the server has already answered: this
    // pull may verify them (`verifyAnswered`).
    const key = entityKey(entityName, id);
    const answered = this.unknownPushes
      .entriesOf(key)
      .filter((unknown) => unknown.answered);
    const pulled = await settle(() =>
      this.requestTimeoutMs === undefined
        ? this.tracedPull(pullQuery)
        : this.sendPull(pullQuery)
    );
    const { deleted } = this.settleAnsweredByPull(
      key,
      answered,
      pulled,
      generation
    );
    if (deleted && this.isSameLineage(entityName, id, generation)) {
      // An unknown delete was applied (NotFound): the entity is unfollowed,
      // as after a successful delete.
      this.lineages.bump(entityName, id);
      return this.clearResolvedAfter(
        entityName,
        id,
        await this.assignToState(
          LocalStateUpdater.unfollow(this.state, entityName, id),
          ...this.clearUnreachedOpsIfAny(entityName, id)
        )
      );
    }
    if (!pulled.ok) {
      if (this.isSameLineage(entityName, id, generation)) {
        // Not recorded in the LocalState (a pull rejects), so delivered now.
        const event = failureEvent(entityName, id, "pull", pulled.error);
        if (event !== undefined) {
          this.syncEvents.queue(event);
          this.syncEvents.flush();
        }
      }
      throw pulled.error;
    }
    const result = pulled.result;

    // Computed and assigned in the same synchronous stretch, so that nothing
    // written meanwhile is overwritten.
    if (!this.isSameLineage(entityName, id, generation)) {
      return this.assignToState();
    }
    // Result-unknown errors that the pull resolved (`settleAnsweredByPull`).
    const clear =
      answered.length > 0
        ? this.clearResolvedUnknownErrors(entityName, id)
        : [];
    const current = toSyncState(
      LocalStateFinder.getEntityInfo(this.state, { entityName, id })
    );
    const { state, outcome } = applyPullResult(
      current,
      { baseVersionId: versionId },
      result as PullResult<ResponseEntityOf<TM, EN>>
    );
    // The server has the entity (ADR-0015); an applied response also
    // caught the LocalState up.
    this.syncEvents.queueClear(
      entityName,
      id,
      outcome.type === "applied"
        ? isPullResolvedConflict
        : (c) => c.kind === "deleted"
    );
    if (outcome.type === "applied") {
      // The local versionId now includes what the server applied.
      this.retriedUnknown.delete(key);
      const { own, unsent } = this.ownAndUnsent(entityName, id, current);
      this.queueRebase(entityName, id, "pull", {
        sent: own,
        pending: unsent,
        incoming: pulledOperationsOf(result),
        own,
      });
    }
    if (outcome.type !== "applied") {
      // The versionId moved while the request was in flight: the response
      // is stale and must not roll the state back.
      return this.assignToState(...clear);
    }
    // Commits the server is known to have applied (a push result write that
    // did not land, F1) are in the pulled origin: removed, so that head does
    // not count them twice.
    const withoutConfirmed = removeCommitsByIds(
      state,
      this.confirmedOf(entityName, id)
    );
    return this.assignToState(
      withoutConfirmed === state
        ? originChangeToOperation(entityName, id, state)
        : entityInfoToOperation(entityName, id, withoutConfirmed),
      ...clear
    );
  }

  /**
   * Unset error.
   */
  async resolveError() {
    return this.assignToState(LocalStateUpdater.resolveError());
  }

  /**
   * The application's explicit exit from an unknown push / delete of the
   * entity (ADR-0009), queued with the entity's other network operations:
   *
   * - `"retry"`: every unknown push / delete of the entity is forgotten
   *   and its result-unknown error cleared; the commits stay and may be
   *   pushed again. The application accepts that they may be applied twice.
   * - `"discard"`: the same, and the commits those pushes sent are removed
   *   (by operation id; when the ids do not cover every commit sent, e.g.
   *   legacy ids mixed with trusted ones, the first commits of the lineage
   *   they were sent in), then the entity is pulled (rejects like
   *   `pull` when the pull fails; the commits are removed all the same).
   *   The application accepts that they may never be applied.
   *
   * The entity's lineage is renewed, so a late response of a request still
   * outstanding is handled as one of an older lineage: a success records
   * its commits as confirmed (they are removed, not sent again, by the
   * next push) and is caught up by a pull. With nothing unknown about the
   * entity, only the error (if any) is cleared: the lineage is not renewed
   * and nothing is pulled.
   */
  async resolveUnknown<EN extends EntityNameOf<TM>>(
    payload: { entityName: EN; id: string },
    mode: "retry" | "discard"
  ) {
    const { entityName, id } = payload;
    if (mode !== "retry" && mode !== "discard") {
      throw new TypeError(
        `resolveUnknown: mode must be "retry" or "discard", got ${String(mode)}`
      );
    }
    return this.enqueue("resolveUnknown", entityName, id, undefined, () =>
      this.resolveUnknownNow(entityName, id, mode)
    );
  }

  private async resolveUnknownNow<EN extends EntityNameOf<TM>>(
    entityName: EN,
    id: string,
    mode: "retry" | "discard"
  ): Promise<W> {
    const key = entityKey(entityName, id);
    const entries = this.unknownPushes.entriesOf(key);
    const generation = this.lineages.generationOf(entityName, id);
    for (const unknown of entries) this.unknownPushes.remove(key, unknown);
    const tag = this.unknownPushes.takeTag(key);
    const error = this.state.error as { actionTag?: unknown } | undefined;
    const ops: GeneralUpdateOperation[] = [];
    if (
      tag !== undefined &&
      error != null &&
      error.actionTag === tag &&
      (isPushResultUnknownError(error) || isDeleteResultUnknownError(error))
    ) {
      ops.push(LocalStateUpdater.resolveError());
    }
    const followed = this.isFollowed(entityName, id);
    // Nothing unknown: no lineage to renew, nothing to discard.
    if (!followed || entries.length === 0) return this.assignToState(...ops);
    this.lineages.bump(entityName, id);
    if (mode === "retry" && entries.some((u) => u.kind === "push")) {
      this.retriedUnknown.set(key, this.lineages.generationOf(entityName, id));
    }
    if (mode === "discard") {
      const { state, persistIds } = this.readEntity(entityName, id);
      let next = state;
      for (const unknown of entries) {
        if (unknown.kind !== "push") continue;
        // Its ids do not cover every commit it sent (legacy ids mixed with
        // trusted ones): by count in its lineage.
        if (
          !unknown.idsCoverSent &&
          unknown.generation === generation &&
          unknown.sentCommitCount > 0
        ) {
          // A push sends the commits from the first one, and none is
          // removed in its lineage while it blocks the entity.
          next = removeCommitsByIds(
            next,
            new Set((commitIdsOf(next) ?? []).slice(0, unknown.sentCommitCount))
          );
        } else if (unknown.ids.size > 0) {
          next = removeCommitsByIds(next, unknown.ids);
        }
      }
      if (next !== state) {
        ops.push(entityInfoToOperation(entityName, id, next));
      } else {
        ops.push(...persistIds);
      }
      await this.assignToState(...ops);
      return this.pullEntity(entityName, id);
    }
    return this.assignToState(...ops);
  }

  /**
   * Pull the differences from CentralState, then rebase the local commits on
   * them (see `applyPullResult` of `@phenylene/sync-core`). Local commits are
   * kept for both diff and full-entity responses.
   *
   * A response is ignored (no state change) when the entity is no longer
   * followed, was re-followed, or when its versionId has moved since the
   * request was sent.
   *
   * Unlike the other network operations, a failing pull is not recorded in
   * `state.error`: the returned promise rejects (kept for compatibility).
   */
  async pull<EN extends EntityNameOf<TM>>(
    payload: PullActionOf<TM, EN>["payload"]
  ) {
    const { id, entityName } = payload;
    const followed = this.isFollowed(entityName, id);
    return this.enqueue("pull", entityName, id, undefined, () =>
      followed && !this.isFollowed(entityName, id)
        ? // Unfollowed or reset (logout) while waiting: nothing to pull.
          this.assignToState()
        : this.pullEntity(entityName, id)
    );
  }

  /**
   * Set session info. Register user if exists.
   */
  async setSession<UN extends UserEntityNameOf<TM>>(
    payload: SetSessionActionOf<TM, UN>["payload"]
  ) {
    const { user, versionId, session } = payload;
    return this.assignToState(...this.sessionOps(session, user, versionId));
  }

  /**
   * Unregister the entity and drop its unreachedCommits entries.
   */
  async unfollow<EN extends EntityNameOf<TM>>(
    payload: UnfollowAction<EN>["payload"]
  ) {
    const { entityName, id } = payload;
    this.lineages.bump(entityName, id);
    this.retriedUnknown.delete(entityKey(entityName, id));
    return this.assignToState(
      LocalStateUpdater.unfollow(this.state, entityName, id),
      ...this.clearUnreachedOpsIfAny(entityName, id)
    );
  }

  /**
   * Unset session info. It doesn't remove the user info.
   */
  async unsetSession() {
    return this.assignToState(LocalStateUpdater.unsetSession());
  }

  /**
   * Mark as online.
   */
  async online() {
    return this.assignToState(LocalStateUpdater.online());
  }

  /**
   * Mark as offline.
   */
  async offline() {
    return this.assignToState(LocalStateUpdater.offline());
  }
}

/**
 * A writer exception thrown after the write was applied (see
 * `SyncEngine.writeOrWrap`). Internal: never leaves the engine.
 */
class AppliedWriteError {
  constructor(readonly error: unknown) {}
}

/**
 * A push result write that threw when its effect could not be observed (the
 * tag was already gone, same session; see `SyncEngine.assignPushResult`).
 * Internal: never leaves the engine.
 */
class UnobservableWriteError {
  constructor(readonly error: unknown) {}
}

type WithRequests = { network: { requests: string[] } };

/** Occurrences of `tag` in `network.requests`. */
function tagCount(state: WithRequests, tag: string) {
  return state.network.requests.filter((t) => t === tag).length;
}

/** A write that registers the network request tag landed: one more tag. */
function tagAdded(tag: string) {
  return (before: WithRequests, after: WithRequests): boolean =>
    tagCount(after, tag) > tagCount(before, tag);
}

/**
 * A write that removes the network request tag landed: one tag fewer than
 * before the write. When the tag was already gone before the write, its
 * effect cannot be observed: `whenGone` decides.
 */
function tagRemoved(tag: string, whenGone: () => boolean) {
  return (before: WithRequests, after: WithRequests): boolean => {
    const countBefore = tagCount(before, tag);
    if (countBefore === 0) return whenGone();
    return tagCount(after, tag) < countBefore;
  };
}

/**
 * Whether a push response has the shape of a `PushResult` (the wire format
 * uses `1` / `0` for `hasEntity`; booleans are accepted as well): a full
 * entity with `entity`, or a diff with `operations`; `versionId` a string
 * or null. Only such a response tells that the server applied the push.
 */
function isPushResult(result: unknown): boolean {
  if (result == null || typeof result !== "object") return false;
  const { hasEntity, versionId } = result as Record<string, unknown>;
  if (versionId !== null && typeof versionId !== "string") return false;
  if (hasEntity === 1 || hasEntity === true) {
    const { entity } = result as { entity?: unknown };
    return entity != null && typeof entity === "object";
  }
  if (hasEntity === 0 || hasEntity === false) {
    return Array.isArray((result as { operations?: unknown }).operations);
  }
  return false;
}

/** A writer exception held until the operation has finished. */
type HeldWriteError = { error: unknown } | undefined;

/**
 * Whether the late response of a timed-out push resolves its unknown
 * result (ADR-0009): a successful response of the expected shape (the
 * server applied it), or an error that the server sent (it did not).
 */
function resolvesUnknownPush(response: Settled<unknown>): boolean {
  return response.ok
    ? isPushResult(response.result)
    : isServerRejection(response.error);
}

/**
 * The result-unknown error of a request the server answered without telling
 * whether it applied it: a malformed push response (`response.ok`), or an
 * unknown server failure (`isUnknownServerFailure`).
 */
function unknownAnswerError(
  kind: "push" | "delete",
  response: Settled<unknown>
): Error {
  if (response.ok) return pushMalformedResponseError();
  return kind === "push"
    ? pushServerFailureUnknownError(response.error)
    : deleteServerFailureUnknownError(response.error);
}

/**
 * What a pull of the entity (settled with `pulled`, sent after `unknown`
 * was answered) proves about `unknown` (see `SyncEngine.verifyAnswered`).
 */
function verdictOf(
  unknown: UnknownPush,
  pulled: Settled<unknown>
): "notApplied" | "deleted" | "unknown" {
  if (!unknown.answered || unknown.baseVersionId === undefined) {
    return "unknown";
  }
  if (!pulled.ok) {
    return unknown.kind === "delete" &&
      isServerError(pulled.error) &&
      (pulled.error as { type: unknown }).type === "NotFound"
      ? "deleted"
      : "unknown";
  }
  const { result } = pulled;
  const versionId =
    result != null && typeof result === "object"
      ? (result as { versionId?: unknown }).versionId
      : undefined;
  if (unknown.kind === "delete") {
    // The entity is still there (a pull result with a versionId): a delete
    // was not applied, whatever its versionId (another client may have
    // written since the delete was based). A malformed result tells nothing.
    return typeof versionId === "string" ? "notApplied" : "unknown";
  }
  return versionId === unknown.baseVersionId ? "notApplied" : "unknown";
}

/**
 * The error recorded when a push response was malformed and a pull then
 * showed that the push was not applied (`failed`: the commits may be pushed
 * again).
 */
function malformedNotAppliedError(): Error {
  return createError(
    "The push response is malformed; a pull showed that the push was not applied.",
    "InvalidData"
  );
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

/**
 * Whether the ids `sending` cover `unknown` (ADR-0012): a push that carried
 * its ids on the wire, every sent operation with a trusted id, none outside
 * the commits, all of them among `sending`.
 */
function coversUnknownPush(
  unknown: UnknownPush,
  sending: ReadonlySet<string>
): boolean {
  return (
    unknown.kind === "push" &&
    unknown.operationIdsSent &&
    !unknown.extraOperation &&
    unknown.idsCoverSent &&
    unknown.ids.size > 0 &&
    [...unknown.ids].every((opId) => sending.has(opId))
  );
}

/**
 * Whether a push of the ids `sending` from the base `baseVersionId` may
 * resend `unknown` to a server that has proven dedup (ADR-0012): the ids
 * cover it (`coversUnknownPush`), and
 * - it was sent while the server had proven dedup (`dedupProvenAtSend`):
 *   one sent before may have reached a server that stores no id;
 * - the base is still the one it was sent from: every version after a
 *   stored base is stored too (the server keeps the latest 100), so the
 *   server finds its ids if it applied it, or refuses the push when the
 *   base was trimmed. From a later base (the entity was pulled since),
 *   its versions may have been trimmed while the new base is stored: the
 *   server would apply it again.
 */
function isResendable(
  unknown: UnknownPush,
  sending: ReadonlySet<string>,
  baseVersionId: string | null | undefined
): boolean {
  return (
    coversUnknownPush(unknown, sending) &&
    unknown.dedupProvenAtSend &&
    typeof baseVersionId === "string" &&
    unknown.baseVersionId === baseVersionId
  );
}

/**
 * Whether `value` is a native promise of the `Promise` class itself, which
 * the developer-tool observation can branch from safely. Not a subclass:
 * `Promise.prototype.then` derives the branch through the subclass's
 * constructor (its species), which may start the request again or throw
 * (a lazy subclass whose constructor ignores the executor), and a subclass
 * that overrides `then` may never settle itself. Never throws (a proxy).
 */
function isPlainNativePromise(value: unknown): boolean {
  try {
    return (
      value instanceof Promise &&
      Object.getPrototypeOf(value) === Promise.prototype
    );
  } catch {
    return false;
  }
}

/** A result-unknown conflict of a push / delete (ADR-0009, ADR-0015). */
function isUnknownResultConflict(conflict: SyncConflict): boolean {
  return (
    conflict.kind === "unknown" &&
    (conflict.reason === "pushResult" || conflict.reason === "deleteResult")
  );
}

/**
 * The conflicts that a confirmed push of the entity makes obsolete: the
 * failures, and the `samePath` notifications about commits still to push
 * (those suggesting `keepLocal`: the push sent them). A `samePath` about a
 * push the server already applied stays until dismissed or the lineage is
 * renewed.
 */
function isClearedByConfirmedPush(conflict: SyncConflict): boolean {
  return (
    conflict.kind !== "samePath" || conflict.resolutions.includes("keepLocal")
  );
}

/**
 * The conflicts that a successful pull of the entity proves gone: the
 * entity exists (`deleted`), the server let it be pulled (`unauthorized` /
 * `invalid` of a pull), and the pulls the LocalState needed have
 * happened (`unknown` of a follow-up pull, a timed-out pull, a push result
 * write that may not have landed).
 */
function isPullResolvedConflict(conflict: SyncConflict): boolean {
  return (
    conflict.kind === "deleted" ||
    // A failure of a pull, which this pull's success makes obsolete.
    (conflict.source === "pull" &&
      (conflict.kind === "unauthorized" || conflict.kind === "invalid")) ||
    (conflict.kind === "unknown" &&
      (conflict.reason === "followUpPull" ||
        conflict.reason === "pullTimeout" ||
        conflict.reason === "pushResultWrite"))
  );
}

/** The operations of a pull result, when it is a diff (`pulled: 1`). */
function pulledOperationsOf(
  result: unknown
): GeneralUpdateOperation[] | undefined {
  if (result == null || typeof result !== "object") return undefined;
  const r = result as { pulled?: unknown; operations?: unknown };
  return r.pulled && Array.isArray(r.operations)
    ? (r.operations as GeneralUpdateOperation[])
    : undefined;
}

/** The developer-tool view of an unknown push (ADR-0016). */
function unknownBlockOf(key: string, unknown: UnknownPush) {
  return {
    ...fromEntityKey(key),
    kind: unknown.kind,
    answered: unknown.answered,
    sentCommitCount: unknown.sentCommitCount,
    operationIds: [...unknown.ids],
    ...(unknown.baseVersionId === undefined
      ? {}
      : { baseVersionId: unknown.baseVersionId }),
  };
}

/** What `SyncEngine.traced` puts in the events of a request. */
type RequestDescription = Omit<
  DevtoolsRequestEvent,
  "type" | "phase" | "requestId"
>;

/** The developer-tool description of a pull request. */
function pullRequestOf(query: {
  id: string;
  entityName: string;
  versionId: string | null | undefined;
}): RequestDescription {
  return {
    method: "pull",
    entityName: query.entityName,
    id: query.id,
    ...(query.versionId === undefined
      ? {}
      : { baseVersionId: query.versionId }),
  };
}

/**
 * The developer-tool description of a push request: the operations go
 * under `data` (dropped by `@phenylene/devtools` unless `includeData`).
 */
function pushRequestOf(task: PushTask<any, any>): RequestDescription {
  const { command, sent, entityName, id, tag } = task;
  return {
    method: "push",
    entityName: entityName as string,
    id,
    tag,
    baseVersionId: command.versionId,
    operationCount: command.operations.length,
    ...(sent.ids === undefined ? {} : { operationIds: [...sent.ids] }),
    operationIdsSent: command.operationIds !== undefined,
    data: { operations: command.operations },
  };
}
