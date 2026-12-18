import { Middleware, Dispatch, AnyAction } from "redux";
import {
  CommitAction,
  RePushAction,
  PatchAction,
  GeneralAction,
  ResolveErrorAction,
  RestApiClient,
  GeneralTypeMap,
  UnfollowAction,
  UserEntityNameOf,
  ActionWithTypeMap,
  EntityNameOf,
  DeleteActionOf,
  LoginActionOf,
  LogoutActionOf,
  PushAndCommitActionOf,
  SetSessionActionOf,
  LocalStateOf,
  UseEntitiesActionOf,
  CommitAndPushActionOf,
  PushActionOf,
  FollowActionOf,
  FollowAllActionOf,
  PullActionOf,
} from "@phenyl/interfaces";
import { GeneralUpdateOperation } from "sp2";
import { SyncEngine } from "@phenyl/client";
import { ActionCreator } from "./action-creator";

// Moved to @phenyl/client with the sync engine; re-exported from this module
// path, where they were defined before.
export {
  FOLLOW_UP_PULL_ERROR_PREFIX,
  MAX_STALE_PUSH_PULL_ATTEMPTS,
} from "@phenyl/client";

type Next = Dispatch<AnyAction>;

export type MiddlewareOptions<TM extends GeneralTypeMap> = {
  client: RestApiClient<TM>;
  storeKey?: string;
};

export function createMiddleware<TM extends GeneralTypeMap>(
  options: MiddlewareOptions<TM>
): Middleware {
  const storeKey = options.storeKey || "phenyl";
  return (store: any) => (next: Dispatch<AnyAction>) => {
    const client = options.client;

    const getState = () => store.getState()[storeKey];

    const handler: MiddlewareHandler<TM> = new MiddlewareHandler(
      getState,
      client,
      next
    );
    return <EN extends EntityNameOf<TM>, UN extends UserEntityNameOf<TM>>(
      action: ActionWithTypeMap<TM, EN, UN>
    ): Promise<AnyAction> | AnyAction => {
      switch (action.type) {
        case "phenyl/useEntities":
          return handler.useEntities(action);

        case "phenyl/commitAndPush":
          return handler.commitAndPush(action);

        case "phenyl/commit":
          return handler.commit(action);

        case "phenyl/push":
          return handler.push(action);

        case "phenyl/repush":
          return handler.repush(action);

        case "phenyl/delete":
          return handler.delete(action);

        case "phenyl/follow":
          return handler.follow(action);

        case "phenyl/followAll":
          return handler.followAll(action);

        case "phenyl/login":
          return handler.login(action);

        case "phenyl/logout":
          return handler.logout(action);

        case "phenyl/patch":
          return handler.patch(action);

        case "phenyl/pull":
          return handler.pull(action);

        case "phenyl/pushAndCommit":
          return handler.pushAndCommit(action);

        case "phenyl/resolveError":
          return handler.resolveError(action);

        case "phenyl/setSession":
          return handler.setSession(action);

        case "phenyl/unfollow":
          return handler.unfollow(action);

        case "phenyl/reset":
          return handler.reset(action);

        case "phenyl/unsetSession":
          return handler.unsetSession();

        case "phenyl/online":
          return handler.online();

        case "phenyl/offline":
          return handler.offline();

        default:
          return next(action);
      }
    };
  };
}

/**
 * The Redux adapter of `SyncEngine` (`@phenyl/client`), which holds the sync
 * logic (per-entity queue, lineage rule, follow-up pulls; see its comment).
 * Each method takes the dispatched action and calls the engine with its
 * payload. Writes are dispatched to `next` as `phenyl/assign` /
 * `phenyl/reset` actions, which the engine returns as the result of its
 * operations; `phenyl/push` with nothing to push and `phenyl/reset`
 * dispatched by the application are forwarded to `next` as they are.
 *
 * Methods return the engine's promise as is (no extra `async` wrapper), so
 * the timing of the returned promises is unchanged.
 *
 * A store subscriber (or a middleware after this one) that throws during an
 * engine write makes the dispatched push / commitAndPush / pushAndCommit /
 * repush reject with that exception once the operation has finished. Such a
 * rejection does not mean "not applied" and tells nothing about the push
 * (it may have been confirmed: re-committing then applies it twice); a push
 * failure itself resolves and is recorded in `state.error`. Decide retries
 * from the LocalState (see `SyncEngine` and docs/synchronization.md §7).
 */
export class MiddlewareHandler<TM extends GeneralTypeMap> {
  getState: () => LocalStateOf<TM>;
  client: RestApiClient<TM>;
  next: Next;
  actions: ActionCreator<TM>;
  private engine: SyncEngine<TM, AnyAction>;

  constructor(
    getState: () => LocalStateOf<TM>,
    client: RestApiClient<TM>,
    next: Next
  ) {
    this.getState = getState;
    this.client = client;
    this.next = next;
    this.actions = new ActionCreator<TM>();
    // `getState`, `client` and `next` are read through the handler on every
    // use, as before the extraction.
    this.engine = new SyncEngine<TM, AnyAction>({
      getState: () => this.getState(),
      transport: {
        push: (command, sessionId) => this.client.push(command, sessionId),
        pull: (query, sessionId) => this.client.pull(query, sessionId),
        login: (command, sessionId) => this.client.login(command, sessionId),
        logout: (command, sessionId) => this.client.logout(command, sessionId),
        delete: (command, sessionId) => this.client.delete(command, sessionId),
      },
      writer: {
        apply: (ops) => this.next(this.actions.assign(ops)),
        reset: () => this.next(this.actions.reset()),
      },
    });
  }

  get state(): LocalStateOf<TM> {
    return this.engine.state;
  }

  /**
   * Invoke reducer 1: Assign operation(s) to state.
   */
  assignToState(...ops: GeneralUpdateOperation[]): Promise<AnyAction> {
    return this.engine.assignToState(...ops);
  }

  /**
   * Invoke reducer 2: Reset state.
   */
  resetState(): Promise<AnyAction> {
    return this.engine.resetState();
  }

  get sessionId(): string | undefined | null {
    return this.engine.sessionId;
  }

  useEntities(action: UseEntitiesActionOf<TM>) {
    return this.engine.useEntities(action.payload);
  }

  commitAndPush<EN extends EntityNameOf<TM>>(
    action: CommitAndPushActionOf<TM, EN>
  ) {
    return this.engine.commitAndPush(action.payload, action.tag);
  }

  commit<EN extends EntityNameOf<TM>>(action: CommitAction<EN>) {
    return this.engine.commit(action.payload);
  }

  /** With nothing to push, the action is forwarded to `next`. */
  push<EN extends EntityNameOf<TM>>(action: PushActionOf<TM, EN>) {
    return this.engine.push(action.payload, action.tag, () =>
      this.next(action)
    );
  }

  repush(action: RePushAction) {
    return this.engine.repush(action.tag);
  }

  delete<EN extends EntityNameOf<TM>>(action: DeleteActionOf<TM, EN>) {
    return this.engine.delete(action.payload, action.tag);
  }

  follow<EN extends EntityNameOf<TM>>(action: FollowActionOf<TM, EN>) {
    return this.engine.follow(action.payload);
  }

  followAll<EN extends EntityNameOf<TM>>(
    action: FollowAllActionOf<TM, EN>
  ): Promise<GeneralAction> {
    return this.engine.followAll(action.payload) as Promise<GeneralAction>;
  }

  login<UN extends UserEntityNameOf<TM>>(action: LoginActionOf<TM, UN>) {
    return this.engine.login(action.payload, action.tag);
  }

  logout<UN extends UserEntityNameOf<TM>>(action: LogoutActionOf<TM, UN>) {
    return this.engine.logout(action.payload);
  }

  /**
   * "phenyl/reset" dispatched by the application: the engine drops every
   * lineage and the action itself is forwarded to `next`.
   */
  reset(action: AnyAction) {
    return this.engine.reset(() => this.next(action));
  }

  patch<EN extends EntityNameOf<TM>>(action: PatchAction<EN>) {
    return this.engine.patch(action.payload);
  }

  pushAndCommit<EN extends EntityNameOf<TM>>(
    action: PushAndCommitActionOf<TM, EN>
  ) {
    return this.engine.pushAndCommit(action.payload, action.tag);
  }

  resolveError(_action: ResolveErrorAction) {
    return this.engine.resolveError();
  }

  pull<EN extends EntityNameOf<TM>>(action: PullActionOf<TM, EN>) {
    return this.engine.pull(action.payload);
  }

  setSession<UN extends UserEntityNameOf<TM>>(
    action: SetSessionActionOf<TM, UN>
  ) {
    return this.engine.setSession(action.payload);
  }

  unfollow<EN extends EntityNameOf<TM>>(action: UnfollowAction<EN>) {
    return this.engine.unfollow(action.payload);
  }

  unsetSession() {
    return this.engine.unsetSession();
  }

  online() {
    return this.engine.online();
  }

  offline() {
    return this.engine.offline();
  }
}
