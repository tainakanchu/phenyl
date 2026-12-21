import {
  CommitActionPayload,
  CommitAndPushActionPayloadOf,
  DeleteActionOf,
  EntityNameOf,
  FollowActionOf,
  FollowAllActionOf,
  GeneralTypeMap,
  LocalStateOf,
  LoginActionOf,
  LogoutActionOf,
  PatchAction,
  PullActionPayloadOf,
  PushActionPayloadOf,
  PushAndCommitActionPayloadOf,
  SetSessionActionOf,
  UnfollowAction,
  UserEntityNameOf,
} from "@phenylene/interfaces";
import { randomStringWithTimeStamp } from "@phenylene/utils";
import { SyncEngine } from "./engine.js";
import { createEntityHandles, EntityHandle } from "./entity-handle.js";
import { createLocalStore, LocalStore, Store } from "./store.js";
import { OperationIdDedup, SyncTransport } from "./types.js";
import { OperationOutcome } from "./outcome.js";
import { resumePendingPushes, ResumedPush } from "./resume.js";
import { SyncConflict, SyncEvent } from "./sync-events.js";
import { DevtoolsEvent, DevtoolsSnapshot } from "./devtools-events.js";
import {
  runTransaction,
  Transaction,
  TransactionOptions,
  TransactionResult,
  TransactionTarget,
} from "./transaction.js";
import {
  discardLocal,
  keepLocal,
  retryPush,
  RetryPushOptions,
} from "./conflict-resolution.js";

export type ClientOptions<TM extends GeneralTypeMap> = {
  /** The requests to the server, e.g. a `PhenylHttpClient<TM>`. */
  transport: SyncTransport<TM>;
  /**
   * Where the LocalState is kept. Defaults to a new `createLocalStore<TM>()`
   * (pass your own, e.g. `createLocalStore<TM>(undefined, { onListenerError })`,
   * to choose how listener exceptions are reported). The client must be its
   * only writer: writing to it directly bypasses the engine's bookkeeping
   * (e.g. the lineages that discard responses after a reset).
   */
  store?: LocalStore<TM>;
  /**
   * Generates the network request tags (`network.requests`, `error.actionTag`).
   * Defaults to `randomStringWithTimeStamp` (as `@phenylene/redux`'s action tags).
   * Mainly for tests that need predictable tags.
   */
  createTag?: () => string;
  /**
   * Generates the client-internal operation id of each commit (ADR-0007;
   * kept in `LocalEntityInfo.commitIds`; sent as `PushCommand.operationIds`
   * only as `operationIdDedup` allows, ADR-0012). Ids must
   * be unique. Defaults to `crypto.randomUUID()` when available, else
   * `crypto.getRandomValues()`, else time + counter + `Math.random()`.
   */
  createOperationId?: () => string;
  /**
   * Per-request timeout (ms) of push / pull / delete (opt-in; none by
   * default). A timed-out push has an unknown result: see
   * `SyncEngineOptions.requestTimeoutMs` and ADR-0009.
   */
  requestTimeoutMs?: number;
  /**
   * Sending operation ids for server-side deduplication (ADR-0012; default
   * `"auto"`): see `SyncEngineOptions.operationIdDedup`.
   */
  operationIdDedup?: OperationIdDedup;
  /**
   * When `true`, `online()` also resumes the pending pushes (`resume()`)
   * after marking the state online, and resolves when they have finished.
   * Default `false`. Detecting the network is the application's job (it
   * calls `online()` / `offline()`).
   */
  resumeOnOnline?: boolean;
  /**
   * Called with an exception thrown by a sync event / conflict listener
   * (`onSyncEvent`, `subscribeConflicts`); the operation goes on. Defaults
   * to `reportListenerError` (`console.error`).
   */
  onSyncListenerError?: (error: unknown) => void;
};

/**
 * The framework-independent front-end of the sync engine: the same
 * `SyncEngine` the Redux middleware uses, writing to a `LocalStore`.
 *
 * Every operation returns a promise settled when the operation has finished
 * (including its network request and follow-up pulls). Local writes are
 * applied synchronously, before the method returns. The promises resolve
 * with `undefined`; failures are handled as with `@phenylene/redux`:
 * - push / commitAndPush / pushAndCommit / repush / delete / login record
 *   failures in `state.error` and resolve;
 * - pull and logout reject with the transport's error;
 * - commit / push / pull / commitAndPush / pushAndCommit on an entity that
 *   was never followed reject; `patch` for such an entity is a no-op.
 *
 * Listener exceptions do not make an operation reject: the store reports
 * them separately (see `createLocalStore`; an `onListenerError` that throws
 * is reported too, never thrown to the operation). A custom writer that
 * throws after applying a write (as a Redux store does with a throwing
 * subscriber) does not stop the operation either, but the operation then
 * rejects with that exception once finished: such a rejection of push /
 * commitAndPush / pushAndCommit / repush does not mean "not applied" and
 * tells nothing about the push (it may have been confirmed: retrying by
 * re-committing then applies it twice). Decide from the LocalState; see
 * `SyncEngine`.
 */
export class PhenylClient<TM extends GeneralTypeMap> {
  /**
   * A read-only view of the store the client writes to: a frozen object
   * with only `getState` and `subscribe` (not the `LocalStore` itself), so
   * every write (including resetting the LocalState, `client.reset()`) goes
   * through the client.
   */
  readonly store: Store<LocalStateOf<TM>>;
  private readonly engine: SyncEngine<TM, void>;
  private readonly createTag: () => string;
  private readonly resumeOnOnline: boolean;
  private readonly handles: <EN extends EntityNameOf<TM>>(
    entityName: EN,
    id: string
  ) => EntityHandle<TM, EN>;
  private readonly transactionTarget: TransactionTarget<TM>;

  constructor(options: ClientOptions<TM>) {
    const store = options.store ?? createLocalStore<TM>();
    this.store = Object.freeze({
      getState: () => store.getState(),
      subscribe: (listener: () => void) => store.subscribe(listener),
    });
    this.createTag = options.createTag ?? randomStringWithTimeStamp;
    this.resumeOnOnline = options.resumeOnOnline === true;
    this.engine = new SyncEngine<TM, void>({
      transport: options.transport,
      createOperationId: options.createOperationId,
      requestTimeoutMs: options.requestTimeoutMs,
      operationIdDedup: options.operationIdDedup,
      onSyncListenerError: options.onSyncListenerError,
      getState: () => store.getState(),
      writer: {
        apply: (ops) => {
          store.apply(ops);
        },
        reset: () => {
          store.reset();
        },
      },
    });
    this.handles = createEntityHandles<TM>(this);
    const engine = this.engine;
    this.transactionTarget = {
      getState: () => store.getState(),
      transactionSupport: () => ({
        createOperationId: () => engine.createOperationId(),
        session: () => engine.transactionSession(),
        lineageOf: (entityName, id) => engine.lineageOf(entityName, id),
      }),
      commitBatch: (payload) => engine.commitBatch(payload),
    };
  }

  getState = (): LocalStateOf<TM> => this.store.getState();

  subscribe = (listener: () => void): (() => void) =>
    this.store.subscribe(listener);

  /**
   * The handle on the entity `id` of `entityName`. The same handle is
   * returned for the same entity: it is kept for the client's lifetime
   * (also after unfollow / delete / reset), so the cache grows with the
   * number of distinct entities asked for. A handle is small and holds no
   * state; create one client per session if that number is unbounded.
   */
  entity<EN extends EntityNameOf<TM>>(
    entityName: EN,
    id: string
  ): EntityHandle<TM, EN> {
    return this.handles(entityName, id);
  }

  /** Adds empty maps for the entity names not yet in the state. */
  useEntities(entityNames: EntityNameOf<TM>[]): Promise<void> {
    return this.engine.useEntities(entityNames);
  }

  follow<EN extends EntityNameOf<TM>>(
    payload: FollowActionOf<TM, EN>["payload"]
  ): Promise<void> {
    return this.engine.follow(payload);
  }

  followAll<EN extends EntityNameOf<TM>>(
    payload: FollowAllActionOf<TM, EN>["payload"]
  ): Promise<void> {
    return this.engine.followAll(payload);
  }

  unfollow<EN extends EntityNameOf<TM>>(
    payload: UnfollowAction<EN>["payload"]
  ): Promise<void> {
    return this.engine.unfollow(payload);
  }

  commit<EN extends EntityNameOf<TM>>(
    payload: CommitActionPayload<EN>
  ): Promise<void> {
    return this.engine.commit(payload);
  }

  /**
   * A local transaction (ADR-0020): the commits recorded with `tx.commit`
   * (on any followed entities) are applied together, in one write (one
   * notification), once `fn` has settled; or none of them is applied.
   *
   * - `fn` may be synchronous (applied before `transaction` returns) or
   *   async. `tx.get(entityName, id)` reads the entity with the
   *   transaction's commits applied. `tx` is closed once `fn` has settled.
   * - Resolves with `{ value, commits, entities }`: `fn`'s value, the
   *   commits with their operation ids, and the entities committed to.
   * - Nothing is applied when `fn` throws / rejects (rejects with its
   *   error), when a commit no longer applies at the end, or when a logout /
   *   reset happened, or an entity it touched was followed again /
   *   unfollowed / deleted, meanwhile (`TransactionAbortedError`). A writer
   *   exception rejects with `TransactionWriteError` (see `applied`).
   * - Nothing is pushed (push `result.entities` yourself); the server gives
   *   no atomicity across entities. No nesting: a `transaction` called
   *   inside `fn` is another, independent transaction.
   */
  transaction<R>(
    fn: (tx: Transaction<TM>) => R | PromiseLike<R>,
    options?: TransactionOptions
  ): Promise<TransactionResult<TM, R>> {
    return runTransaction<TM, R>(this.transactionTarget, fn, options);
  }

  /**
   * Pushes the commits (`until`: only the first `until` commits; omitted or
   * negative, all of them).
   */
  push<EN extends EntityNameOf<TM>>(
    payload: PushActionPayloadOf<TM, EN>
  ): Promise<void> {
    return this.engine.push(payload, this.createTag(), () => {});
  }

  pull<EN extends EntityNameOf<TM>>(
    payload: PullActionPayloadOf<TM, EN>
  ): Promise<void> {
    return this.engine.pull(payload);
  }

  commitAndPush<EN extends EntityNameOf<TM>>(
    payload: CommitAndPushActionPayloadOf<TM, EN>
  ): Promise<void> {
    return this.engine.commitAndPush(payload, this.createTag());
  }

  pushAndCommit<EN extends EntityNameOf<TM>>(
    payload: PushAndCommitActionPayloadOf<TM, EN>
  ): Promise<void> {
    return this.engine.pushAndCommit(payload, this.createTag());
  }

  /**
   * `push`, resolving with the outcome of the push (`OperationOutcome`:
   * confirmed / failed / unknown / nothing) instead of `undefined`. The
   * LocalState is written exactly as by `push` (failures are still recorded
   * in `state.error`); rejects when `push` would.
   */
  pushWithOutcome<EN extends EntityNameOf<TM>>(
    payload: PushActionPayloadOf<TM, EN>
  ): Promise<OperationOutcome> {
    return this.withOutcome((tag) => this.engine.push(payload, tag, () => {}));
  }

  /** `commitAndPush` with the outcome of its push (see `pushWithOutcome`). */
  commitAndPushWithOutcome<EN extends EntityNameOf<TM>>(
    payload: CommitAndPushActionPayloadOf<TM, EN>
  ): Promise<OperationOutcome> {
    return this.withOutcome((tag) => this.engine.commitAndPush(payload, tag));
  }

  /**
   * `pushAndCommit` with the outcome of its push (see `pushWithOutcome`;
   * the operation is committed only when `confirmed`).
   */
  pushAndCommitWithOutcome<EN extends EntityNameOf<TM>>(
    payload: PushAndCommitActionPayloadOf<TM, EN>
  ): Promise<OperationOutcome> {
    return this.withOutcome((tag) => this.engine.pushAndCommit(payload, tag));
  }

  /** `delete` with its outcome (see `OperationOutcome`). */
  deleteWithOutcome<EN extends EntityNameOf<TM>>(
    payload: DeleteActionOf<TM, EN>["payload"]
  ): Promise<OperationOutcome> {
    return this.withOutcome((tag) => this.engine.delete(payload, tag));
  }

  /** `login` with its outcome (`confirmed` or `failed`). */
  loginWithOutcome<UN extends UserEntityNameOf<TM>>(
    payload: LoginActionOf<TM, UN>["payload"]
  ): Promise<OperationOutcome> {
    return this.withOutcome((tag) => this.engine.login(payload, tag));
  }

  /** Runs the operation with a new tracked tag, then takes its outcome. */
  private async withOutcome(
    run: (tag: string) => Promise<unknown>
  ): Promise<OperationOutcome> {
    const tag = this.createTag();
    this.engine.trackOutcome(tag);
    try {
      await run(tag);
    } catch (e) {
      this.engine.takeOutcome(tag);
      throw e;
    }
    return this.engine.takeOutcome(tag);
  }

  /** Pushes the commits recorded in `unreachedCommits`. */
  repush(): Promise<void> {
    return this.engine.repush(this.createTag());
  }

  delete<EN extends EntityNameOf<TM>>(
    payload: DeleteActionOf<TM, EN>["payload"]
  ): Promise<void> {
    return this.engine.delete(payload, this.createTag());
  }

  login<UN extends UserEntityNameOf<TM>>(
    payload: LoginActionOf<TM, UN>["payload"]
  ): Promise<void> {
    return this.engine.login(payload, this.createTag());
  }

  /** Logs out on the server, then resets the LocalState. */
  logout<UN extends UserEntityNameOf<TM>>(
    payload: LogoutActionOf<TM, UN>["payload"]
  ): Promise<void> {
    return this.engine.logout(payload);
  }

  setSession<UN extends UserEntityNameOf<TM>>(
    payload: SetSessionActionOf<TM, UN>["payload"]
  ): Promise<void> {
    return this.engine.setSession(payload);
  }

  unsetSession(): Promise<void> {
    return this.engine.unsetSession();
  }

  /** Applies a VersionDiff (e.g. received through WebSocket). */
  patch<EN extends EntityNameOf<TM>>(
    versionDiff: PatchAction<EN>["payload"]
  ): Promise<void> {
    return this.engine.patch(versionDiff);
  }

  resolveError(): Promise<void> {
    return this.engine.resolveError();
  }

  /**
   * The explicit exit from an unknown push / delete of the entity
   * (ADR-0009; see `SyncEngine.resolveUnknown`): `"retry"` unblocks it
   * (its commits may be pushed again, and may then be applied twice);
   * `"discard"` also removes the commits that were sent, then pulls. The
   * block is per process: it does not survive a restart of the
   * application.
   */
  async resolveUnknown<EN extends EntityNameOf<TM>>(
    payload: { entityName: EN; id: string },
    mode: "retry" | "discard"
  ): Promise<void> {
    await this.engine.resolveUnknown(payload, mode);
  }

  /**
   * Calls `listener` with every sync event (ADR-0015): a conflict
   * (`samePath`, `deleted`, `unauthorized`, `invalid`, `unknown`) or the
   * informational `rebased`, right after the LocalState write that goes
   * with it. Returns the unsubscribe function. Events are not persisted.
   */
  onSyncEvent(listener: (event: SyncEvent) => void): () => void {
    return this.engine.onSyncEvent(listener);
  }

  /**
   * Calls `listener` with the developer-tool events of the engine
   * (ADR-0016: queued operations, requests, lineage changes, unknown
   * blocks, the registry of confirmed ids, outcomes, sync events). For
   * tools such as `@phenylene/devtools`; observation only: the engine does
   * the same with or without listeners. No session id; entity bodies and
   * operations only under `data`. Returns the unsubscribe function.
   */
  onDevtoolsEvent(listener: (event: DevtoolsEvent) => void): () => void {
    return this.engine.onDevtoolsEvent(listener);
  }

  /**
   * A read-only view of the engine's in-memory records (ADR-0016): unknown
   * blocks, pushes in flight, the dedup proof.
   */
  getDevtoolsSnapshot(): DevtoolsSnapshot {
    return this.engine.getDevtoolsSnapshot();
  }

  /**
   * The current conflicts (all, of an entity name, or of one entity), in
   * memory only. The same frozen array is returned until they change
   * (`subscribeConflicts`), as `useSyncExternalStore` needs.
   */
  getConflicts = (entityName?: string, id?: string): readonly SyncConflict[] =>
    this.engine.getConflicts(entityName, id);

  /** Calls `listener` whenever the current conflicts change. */
  subscribeConflicts = (listener: () => void): (() => void) =>
    this.engine.subscribeConflicts(listener);

  /**
   * Forgets the entity's conflicts (of `kind`, or all); changes nothing
   * else (commits, `state.error` and blocks stay).
   */
  dismissConflict<EN extends EntityNameOf<TM>>(
    payload: { entityName: EN; id: string },
    kind?: SyncConflict["kind"]
  ): void {
    this.engine.dismissConflict(payload, kind);
  }

  /**
   * Drops the entity's local commits and takes the server's state: follows
   * the entity again with its confirmed origin, then pulls (see
   * `discardLocal` of ADR-0015). Rejects when it is not followed or the
   * pull fails.
   */
  discardLocal<EN extends EntityNameOf<TM>>(payload: {
    entityName: EN;
    id: string;
  }): Promise<void> {
    return discardLocal<TM>(this as any, payload);
  }

  /**
   * For a `samePath` conflict: pushes the commits as they are (the server
   * applies them after the others'); the conflict goes once the push is
   * confirmed. Resolves with the push's outcome.
   */
  keepLocal<EN extends EntityNameOf<TM>>(payload: {
    entityName: EN;
    id: string;
  }): Promise<OperationOutcome> {
    return keepLocal<TM>(this as any, payload);
  }

  /**
   * Pushes the entity's commits again after a failure conflict (e.g. once
   * logged in again). With a push / delete of unknown result, the push is
   * refused (outcome `unknown`) unless the server has proven that it
   * deduplicates, or `options.acceptDoubleApply` gives the unknown result
   * up first (`resolveUnknown(payload, "retry")`: the commits may be
   * applied twice). Resolves with the push's outcome.
   */
  retryPush<EN extends EntityNameOf<TM>>(
    payload: {
      entityName: EN;
      id: string;
    },
    options?: RetryPushOptions
  ): Promise<OperationOutcome> {
    return retryPush<TM>(this as any, payload, options);
  }

  /**
   * Marks the state online; with `resumeOnOnline`, then resumes the
   * pending pushes (see `resume`).
   */
  async online(): Promise<void> {
    await this.engine.online();
    if (this.resumeOnOnline) await this.resume();
  }

  /**
   * Pushes the commits of every entity that has commits (e.g. after
   * restoring a persisted LocalState, or when the network is back), see
   * `resumePendingPushes`: with operation ids when the commits have
   * trusted ones, so that a deduplicating server applies a push that was
   * in flight before a restart exactly once (a server that does not
   * deduplicate may apply it twice, H7). Never rejects.
   */
  resume(): Promise<ResumedPush[]> {
    return resumePendingPushes(this);
  }

  offline(): Promise<void> {
    return this.engine.offline();
  }

  /**
   * Resets the LocalState to the initial state (synchronously). Responses of
   * requests sent before are discarded (see `SyncEngine.reset`).
   */
  reset(): void {
    this.engine.reset();
  }
}

export function createClient<TM extends GeneralTypeMap>(
  options: ClientOptions<TM>
): PhenylClient<TM> {
  return new PhenylClient<TM>(options);
}
