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
import {
  createEntityHandles,
  discardLocal,
  keepLocal,
  resumePendingPushes,
  retryPush,
  runTransaction,
} from "@phenylene/sync-client";
import type {
  DevtoolsEvent,
  DevtoolsSnapshot,
  EntityHandle,
  EntityHandleTarget,
  OperationOutcome,
  ResumedPush,
  RetryPushOptions,
  Store,
  SyncConflict,
  SyncEvent,
  Transaction,
  TransactionOptions,
  TransactionResult,
} from "@phenylene/sync-client";
import { ActionCreator } from "./action-creator.js";
import {
  AMBIGUOUS_CONNECTION,
  closeConnectToken,
  CONNECT_ACTION_TYPE,
  isPhenylReduxConnection,
  openConnectToken,
  resolveStoreKey,
} from "./connection.js";
import type { ConnectAction, PhenylReduxConnectionLike } from "./connection.js";

/**
 * The part of a Redux store the Redux-backed client uses (a `Store` of
 * `redux` satisfies it). `redux` is not a runtime dependency.
 */
export interface ReduxStoreLike {
  getState(): any;
  dispatch(action: any): any;
  subscribe(listener: () => void): () => void;
}

export type ReduxPhenylClientOptions = {
  /**
   * The key of the phenyl state in the Redux state, as given to
   * `createRedux` / `createMiddleware` (default `"phenyl"`; `""` means
   * `"phenyl"`, as for the middleware). The client connects to the phenyl
   * middleware of this key.
   */
  storeKey?: string;
};

/**
 * A client over a Redux store with the phenyl middleware (`createRedux`):
 * the same API as `PhenylClient` of `@phenylene/sync-client` (and so a
 * `PhenylReactClient` for `@phenylene/react`), with the Redux store as the
 * only place the LocalState is kept (ADR-0011).
 *
 * - Reads: `getState()` is `reduxStore.getState()[storeKey]` (the reducer
 *   keeps its reference while no phenyl action changed it). `subscribe`
 *   calls the listener only when that reference changed: actions of other
 *   reducers do not call it. `entity(name, id)` returns the same handle for
 *   the same entity; its `subscribe` is called only when the entity's info
 *   changed.
 * - Writes: every operation dispatches the action of `ActionCreator` to
 *   `reduxStore.dispatch` (so other middleware, logging and Redux DevTools
 *   see it, exactly as when the application dispatches it), and resolves
 *   when the dispatched action's promise has settled. Operations resolve
 *   with `undefined` (not the dispatched result) and fail as the dispatched
 *   actions do (see `PhenylClient`).
 * - The `*WithOutcome` methods dispatch the same action and read its
 *   outcome from the middleware's engine by the action's tag.
 * - Operations need the middleware placed before the phenyl middleware to
 *   pass the action on with its tag and to return what the rest of the
 *   chain returns (as redux-thunk, redux-saga and redux-logger do), and an
 *   enhancer wrapping `dispatch` outside `applyMiddleware` to return the
 *   inner result; otherwise operations resolve before they have finished
 *   and the outcome is `nothing`. Connecting needs less: the probe must be
 *   passed on synchronously, and its return value may be dropped.
 *
 * The sync logic is that of the middleware's engine: this client holds none.
 */
export class ReduxPhenylClient<
  TM extends GeneralTypeMap,
> implements EntityHandleTarget<TM> {
  readonly reduxStore: ReduxStoreLike;
  readonly storeKey: string;
  /**
   * A read-only view of the phenyl state (`getState` / `subscribe`), as
   * `PhenylClient.store`.
   */
  readonly store: Store<LocalStateOf<TM>>;
  private readonly connection: PhenylReduxConnectionLike;
  private readonly actions = new ActionCreator<TM>();
  private readonly handles: <EN extends EntityNameOf<TM>>(
    entityName: EN,
    id: string
  ) => EntityHandle<TM, EN>;

  constructor(
    reduxStore: ReduxStoreLike,
    options: ReduxPhenylClientOptions = {}
  ) {
    const storeKey = resolveStoreKey(options.storeKey);
    const connection = connect(reduxStore, storeKey);
    const slice = reduxStore.getState()?.[storeKey];
    if (
      typeof slice !== "object" ||
      slice === null ||
      typeof slice.entities !== "object" ||
      slice.entities === null
    ) {
      throw new Error(
        `createReduxPhenylClient: the Redux state has no phenyl state at the key "${storeKey}" (mount the reducer of createRedux(...) at "${storeKey}", e.g. combineReducers({ ${JSON.stringify(
          storeKey
        )}: phenylRedux.reducer })).`
      );
    }
    this.reduxStore = reduxStore;
    this.storeKey = storeKey;
    this.connection = connection;
    this.store = Object.freeze({
      getState: () => this.getState(),
      subscribe: (listener: () => void) => this.subscribe(listener),
    });
    this.handles = createEntityHandles<TM>(this);
  }

  getState = (): LocalStateOf<TM> => this.reduxStore.getState()[this.storeKey];

  /** Calls `listener` after each dispatch that replaced the phenyl state. */
  subscribe = (listener: () => void): (() => void) => {
    let last = this.getState();
    return this.reduxStore.subscribe(() => {
      const current = this.getState();
      if (current === last) return;
      last = current;
      listener();
    });
  };

  /**
   * The handle on the entity `id` of `entityName` (the same handle for the
   * same entity; see `PhenylClient.entity`).
   */
  entity<EN extends EntityNameOf<TM>>(
    entityName: EN,
    id: string
  ): EntityHandle<TM, EN> {
    return this.handles(entityName, id);
  }

  /** Dispatches `action`; resolves with `undefined` when it has finished. */
  private run(action: object): Promise<void> {
    try {
      return Promise.resolve(this.reduxStore.dispatch(action)).then(
        () => undefined
      );
    } catch (e) {
      return Promise.reject(e);
    }
  }

  /**
   * Dispatches `action` with its tag tracked by the middleware's engine,
   * then takes the outcome (as `PhenylClient`'s `*WithOutcome`).
   */
  private async runWithOutcome(action: {
    tag: string;
  }): Promise<OperationOutcome> {
    this.connection.trackOutcome(action.tag);
    try {
      await this.reduxStore.dispatch(action);
    } catch (e) {
      this.connection.takeOutcome(action.tag);
      throw e;
    }
    return this.connection.takeOutcome(action.tag);
  }

  useEntities(entityNames: EntityNameOf<TM>[]): Promise<void> {
    return this.run(this.actions.useEntities(entityNames));
  }

  follow<EN extends EntityNameOf<TM>>(
    payload: FollowActionOf<TM, EN>["payload"]
  ): Promise<void> {
    return this.run(
      this.actions.follow(payload.entityName, payload.entity, payload.versionId)
    );
  }

  followAll<EN extends EntityNameOf<TM>>(
    payload: FollowAllActionOf<TM, EN>["payload"]
  ): Promise<void> {
    return this.run(
      this.actions.followAll(
        payload.entityName,
        payload.entities,
        payload.versionsById
      )
    );
  }

  unfollow<EN extends EntityNameOf<TM>>(
    payload: UnfollowAction<EN>["payload"]
  ): Promise<void> {
    return this.run(this.actions.unfollow(payload.entityName, payload.id));
  }

  commit<EN extends EntityNameOf<TM>>(
    payload: CommitActionPayload<EN>
  ): Promise<void> {
    return this.run(this.actions.commit(payload));
  }

  push<EN extends EntityNameOf<TM>>(
    payload: PushActionPayloadOf<TM, EN>
  ): Promise<void> {
    return this.run(this.actions.push(payload));
  }

  pull<EN extends EntityNameOf<TM>>(
    payload: PullActionPayloadOf<TM, EN>
  ): Promise<void> {
    return this.run(this.actions.pull(payload));
  }

  commitAndPush<EN extends EntityNameOf<TM>>(
    payload: CommitAndPushActionPayloadOf<TM, EN>
  ): Promise<void> {
    return this.run(this.actions.commitAndPush(payload));
  }

  pushAndCommit<EN extends EntityNameOf<TM>>(
    payload: PushAndCommitActionPayloadOf<TM, EN>
  ): Promise<void> {
    return this.run(this.actions.pushAndCommit(payload));
  }

  /**
   * See `PhenylClient.transaction` (ADR-0020): the batch is dispatched as
   * one `phenyl/commitBatch`, which the middleware writes as one
   * `phenyl/assign`. Rejects before running `fn` with a middleware of an
   * older `@phenylene/redux` (which would drop the batch).
   */
  transaction<R>(
    fn: (tx: Transaction<TM>) => R | PromiseLike<R>,
    options?: TransactionOptions
  ): Promise<TransactionResult<TM, R>> {
    return runTransaction<TM, R>(
      {
        getState: () => this.getState(),
        transactionSupport: () => this.connection.transactions,
        commitBatch: (payload) => this.run(this.actions.commitBatch(payload)),
      },
      fn,
      options
    );
  }

  /** `push` with the outcome of the push (see `PhenylClient.pushWithOutcome`). */
  pushWithOutcome<EN extends EntityNameOf<TM>>(
    payload: PushActionPayloadOf<TM, EN>
  ): Promise<OperationOutcome> {
    return this.runWithOutcome(this.actions.push(payload));
  }

  /** `commitAndPush` with the outcome of its push. */
  commitAndPushWithOutcome<EN extends EntityNameOf<TM>>(
    payload: CommitAndPushActionPayloadOf<TM, EN>
  ): Promise<OperationOutcome> {
    return this.runWithOutcome(this.actions.commitAndPush(payload));
  }

  /** `pushAndCommit` with the outcome of its push. */
  pushAndCommitWithOutcome<EN extends EntityNameOf<TM>>(
    payload: PushAndCommitActionPayloadOf<TM, EN>
  ): Promise<OperationOutcome> {
    return this.runWithOutcome(this.actions.pushAndCommit(payload));
  }

  /** `delete` with its outcome. */
  deleteWithOutcome<EN extends EntityNameOf<TM>>(
    payload: DeleteActionOf<TM, EN>["payload"]
  ): Promise<OperationOutcome> {
    return this.runWithOutcome(this.actions.delete(payload));
  }

  /** `login` with its outcome (`confirmed` or `failed`). */
  loginWithOutcome<UN extends UserEntityNameOf<TM>>(
    payload: LoginActionOf<TM, UN>["payload"]
  ): Promise<OperationOutcome> {
    return this.runWithOutcome(this.actions.login(payload));
  }

  repush(): Promise<void> {
    return this.run(this.actions.repush());
  }

  delete<EN extends EntityNameOf<TM>>(
    payload: DeleteActionOf<TM, EN>["payload"]
  ): Promise<void> {
    return this.run(this.actions.delete(payload));
  }

  login<UN extends UserEntityNameOf<TM>>(
    payload: LoginActionOf<TM, UN>["payload"]
  ): Promise<void> {
    return this.run(this.actions.login(payload));
  }

  logout<UN extends UserEntityNameOf<TM>>(
    payload: LogoutActionOf<TM, UN>["payload"]
  ): Promise<void> {
    return this.run(this.actions.logout(payload));
  }

  setSession<UN extends UserEntityNameOf<TM>>(
    payload: SetSessionActionOf<TM, UN>["payload"]
  ): Promise<void> {
    return this.run(
      this.actions.setSession(payload.session, payload.user, payload.versionId)
    );
  }

  unsetSession(): Promise<void> {
    return this.run(this.actions.unsetSession());
  }

  patch<EN extends EntityNameOf<TM>>(
    versionDiff: PatchAction<EN>["payload"]
  ): Promise<void> {
    return this.run(this.actions.patch(versionDiff));
  }

  resolveError(): Promise<void> {
    return this.run(this.actions.resolveError());
  }

  /** See `PhenylClient.resolveUnknown` (dispatches `phenyl/resolveUnknown`). */
  resolveUnknown<EN extends EntityNameOf<TM>>(
    payload: { entityName: EN; id: string },
    mode: "retry" | "discard"
  ): Promise<void> {
    return this.run(this.actions.resolveUnknown(payload, mode));
  }

  online(): Promise<void> {
    return this.run(this.actions.online());
  }

  offline(): Promise<void> {
    return this.run(this.actions.offline());
  }

  /**
   * See `PhenylClient.resume` (`resumePendingPushes`: dispatches a
   * `phenyl/push` per entity with commits, then `phenyl/repush` to remove
   * stale `unreachedCommits` entries when nothing would be sent).
   */
  resume(): Promise<ResumedPush[]> {
    return resumePendingPushes(this);
  }

  /**
   * See `PhenylClient.onSyncEvent` (ADR-0015): the events of the
   * middleware's engine. No action is dispatched for them. With a
   * middleware of an older `@phenylene/redux` (no sync events), nothing is
   * ever called.
   */
  onSyncEvent(listener: (event: SyncEvent) => void): () => void {
    return this.connection.syncEvents?.onSyncEvent(listener) ?? (() => {});
  }

  /**
   * See `PhenylClient.onDevtoolsEvent` (ADR-0016): the developer-tool
   * events of the middleware's engine (no action is dispatched for them).
   * With a middleware of an older `@phenylene/redux`, nothing is ever called.
   */
  onDevtoolsEvent(listener: (event: DevtoolsEvent) => void): () => void {
    return (
      this.connection.syncEvents?.onDevtoolsEvent?.(listener) ?? (() => {})
    );
  }

  /**
   * See `PhenylClient.getDevtoolsSnapshot` (empty with an older
   * middleware).
   */
  getDevtoolsSnapshot(): DevtoolsSnapshot {
    return (
      this.connection.syncEvents?.getDevtoolsSnapshot?.() ?? {
        unknownBlocks: [],
        inFlight: [],
        serverDeduplicates: false,
      }
    );
  }

  /** See `PhenylClient.getConflicts` (empty with an older middleware). */
  getConflicts = (entityName?: string, id?: string): readonly SyncConflict[] =>
    this.connection.syncEvents?.getConflicts(entityName, id) ?? NO_CONFLICTS;

  /** See `PhenylClient.subscribeConflicts`. */
  subscribeConflicts = (listener: () => void): (() => void) =>
    this.connection.syncEvents?.subscribeConflicts(listener) ?? (() => {});

  /** See `PhenylClient.dismissConflict`. */
  dismissConflict<EN extends EntityNameOf<TM>>(
    payload: { entityName: EN; id: string },
    kind?: SyncConflict["kind"]
  ): void {
    this.connection.syncEvents?.dismissConflict(payload, kind);
  }

  /**
   * See `PhenylClient.discardLocal` (dispatches `phenyl/follow` with the
   * confirmed origin, then `phenyl/pull`).
   */
  discardLocal<EN extends EntityNameOf<TM>>(payload: {
    entityName: EN;
    id: string;
  }): Promise<void> {
    return discardLocal<TM>(this as any, payload);
  }

  /** See `PhenylClient.keepLocal` (dispatches `phenyl/push`). */
  keepLocal<EN extends EntityNameOf<TM>>(payload: {
    entityName: EN;
    id: string;
  }): Promise<OperationOutcome> {
    return keepLocal<TM>(this as any, payload);
  }

  /**
   * See `PhenylClient.retryPush` (dispatches `phenyl/resolveUnknown` with
   * `acceptDoubleApply` when needed, then `phenyl/push`).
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

  /** Dispatches `phenyl/reset` (synchronously). */
  reset(): void {
    this.reduxStore.dispatch(this.actions.reset());
  }
}

const NO_CONFLICTS: readonly SyncConflict[] = Object.freeze([]);

/**
 * Dispatches the probe (`phenyl/@@connect`) and returns the connection of
 * the phenyl middleware of `storeKey`. The middleware hands it over through
 * the registry entry of the probe's token while the probe is dispatched, so
 * a middleware before phenyl may drop the value `next` returned; it must
 * pass the probe on synchronously. The returned connection is preferred to
 * the registered one (a middleware may forward the probe into another store
 * first); two different registered connections and none returned throw.
 */
function connect(
  reduxStore: ReduxStoreLike,
  storeKey: string
): PhenylReduxConnectionLike {
  const token = openConnectToken();
  let returned: unknown;
  let registered: ReturnType<typeof closeConnectToken>;
  try {
    const probe: ConnectAction = {
      type: CONNECT_ACTION_TYPE,
      payload: { storeKey, token },
    };
    returned = reduxStore.dispatch(probe);
  } finally {
    registered = closeConnectToken(token);
  }
  // The value the store's own dispatch chain returned comes first: a
  // middleware before phenyl may forward the probe into another store (whose
  // phenyl middleware then registers first) before passing it on.
  if (isPhenylReduxConnection(returned) && returned.storeKey === storeKey) {
    return returned;
  }
  if (registered === AMBIGUOUS_CONNECTION) {
    throw new Error(
      `createReduxPhenylClient: ambiguous connection: more than one phenyl middleware with the storeKey "${storeKey}" answered ${CONNECT_ACTION_TYPE} (a middleware before phenyl forwards actions into another store?), and the dispatch returned none of them. Let the middleware before phenyl return what next(action) returned.`
    );
  }
  if (isPhenylReduxConnection(registered) && registered.storeKey === storeKey) {
    return registered;
  }
  if (isThenable(returned)) {
    throw new Error(
      `createReduxPhenylClient: no phenyl middleware with the storeKey "${storeKey}" answered synchronously: a middleware before the phenyl middleware did not pass ${CONNECT_ACTION_TYPE} through synchronously (dispatch returned a promise). Middleware before phenyl must call next(action) synchronously for the actions it does not handle.`
    );
  }
  throw new Error(
    `createReduxPhenylClient: no phenyl middleware with the storeKey "${storeKey}" in this store (apply createRedux(...).middleware with applyMiddleware), or a middleware before it did not pass ${CONNECT_ACTION_TYPE} on synchronously (e.g. a batching enhancer or setTimeout(next) defers it). Middleware before phenyl must call next(action) synchronously for the actions it does not handle.`
  );
}

function isThenable(value: unknown): boolean {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/**
 * A `ReduxPhenylClient` over `reduxStore`, which must have the phenyl
 * middleware of `options.storeKey` applied and its reducer mounted at
 * `storeKey` (throws otherwise, also when a middleware before phenyl does
 * not pass the probe on synchronously). Pass it to
 * `PhenylProvider` of `@phenylene/react` to use the hooks with the Redux store
 * as the state (see `ReduxPhenylClient` and ADR-0011).
 */
export function createReduxPhenylClient<TM extends GeneralTypeMap>(
  reduxStore: ReduxStoreLike,
  options: ReduxPhenylClientOptions = {}
): ReduxPhenylClient<TM> {
  return new ReduxPhenylClient<TM>(reduxStore, options);
}
