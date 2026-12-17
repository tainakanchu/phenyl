import { Middleware, Dispatch, AnyAction } from "redux";
import { LocalStateUpdater } from "./local-state-updater";
import { LocalStateFinder } from "./local-state-finder";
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
  ResponseEntityOf,
  UnreachedCommit,
} from "@phenyl/interfaces";
import { GeneralUpdateOperation, update } from "sp2";
import {
  applyPullResult,
  applyPushResult,
  findConfirmedPrefixLength,
  EntitySyncState,
  PullResult,
  PushResult,
  SentPush,
} from "@phenyl/sync-core";
import { ActionCreator } from "./action-creator";
import { entityKey, KeyedQueue } from "./keyed-queue";
import {
  entityInfoToOperation,
  originChangeToOperation,
  toSyncState,
} from "./sync-core-adapter";

type Next = Dispatch<AnyAction>;

/**
 * Result of applying a push response to the current LocalState of one entity.
 * `operation` is null when the entity is no longer in the LocalState
 * (unfollowed, or reset by logout) and the response must be ignored.
 */
type PushResponseApplication = {
  operation: GeneralUpdateOperation | null;
  needsPull: boolean;
};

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
 * Network operations on the same entity (push, commitAndPush, pushAndCommit,
 * repush, pull, delete) are serialized per entity: an operation starts only
 * after the previous one on the same entity has finished (including the
 * follow-up pull of a stale push response). With nothing in progress for the
 * entity, it starts synchronously in `dispatch`, as before. Local operations
 * (commit, follow, patch, ...) are never queued.
 */
export class MiddlewareHandler<TM extends GeneralTypeMap> {
  getState: () => LocalStateOf<TM>;
  client: RestApiClient<TM>;
  next: Next;
  actions: ActionCreator<TM>;
  private entityQueue = new KeyedQueue();

  constructor(
    getState: () => LocalStateOf<TM>,
    client: RestApiClient<TM>,
    next: Next
  ) {
    this.getState = getState;
    this.client = client;
    this.next = next;
    this.actions = new ActionCreator<TM>();
  }

  /**
   *
   */
  get state(): LocalStateOf<TM> {
    return this.getState();
  }

  /**
   * Invoke reducer 1: Assign operation(s) to state.
   */
  async assignToState(...ops: GeneralUpdateOperation[]) {
    return this.next(this.actions.assign(ops));
  }

  /**
   * Invoke reducer 2: Reset state.
   */
  async resetState() {
    return this.next(this.actions.reset());
  }

  /**
   *
   */
  get sessionId(): string | undefined | null {
    const { session } = this.state;
    return session ? session.id : null;
  }

  /**
   * Initialize entity fields with an empty map object if not exists.
   */
  async useEntities(action: UseEntitiesActionOf<TM>) {
    const entityNames = action.payload;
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
    action: CommitAndPushActionOf<TM, EN>
  ) {
    const { id, entityName } = action.payload;

    // The local commit is applied immediately, even when a network operation
    // on the entity is in progress; only the push waits for it.
    this.assignToState(
      LocalStateUpdater.commit(this.state, action.payload),
      LocalStateUpdater.networkRequest(this.state, action.tag)
    );
    return this.entityQueue.run(entityKey(entityName, id), () =>
      this.pushCommitsNow(action)
    );
  }

  /**
   * The push part of commitAndPush. Pushes all commits as they are when the
   * queued task starts (commits already pushed by a previous queued push are
   * not sent again).
   */
  private async pushCommitsNow<EN extends EntityNameOf<TM>>(
    action: CommitAndPushActionOf<TM, EN>
  ) {
    const { id, entityName } = action.payload;
    if (!LocalStateFinder.hasEntity(this.state, { entityName, id })) {
      // Unfollowed or reset (logout) while waiting.
      return this.assignToState(
        LocalStateUpdater.removeNetworkRequest(this.state, action.tag)
      );
    }
    const { versionId, commits } = LocalStateFinder.getEntityInfo(this.state, {
      entityName,
      id,
    });
    if (commits.length === 0) {
      // Already pushed by a previous queued push.
      return this.assignToState(
        LocalStateUpdater.removeNetworkRequest(this.state, action.tag)
      );
    }
    const pushCommand = {
      id,
      operations: commits,
      entityName,
      versionId,
    };
    // What was sent, captured before awaiting the response.
    const sent: SentPush = { baseVersionId: versionId, operations: commits };
    const ops = [];
    let needsPull = false;

    try {
      const result = await this.client.push(pushCommand, this.sessionId);

      // Check if entityId exists in unreached commits, and filter those commits as they are pushed successfully
      ops.push(
        LocalStateUpdater.clearUnreachedCommitsByEntityInfo(
          this.state,
          entityName,
          id
        )
      );

      const applied = this.applyPushResponse(entityName, id, sent, result);
      if (applied.operation) ops.push(applied.operation);
      needsPull = applied.needsPull;
    } catch (e) {
      ops.push(LocalStateUpdater.error(e, action.tag));

      switch (e.type) {
        case "NetworkFailed": {
          ops.push(
            LocalStateUpdater.addUnreachedCommits(this.state, {
              id,
              entityName,
              commitCount: commits.length,
            })
          );
          ops.push(LocalStateUpdater.offline());
          break;
        }

        default: {
          break;
        }
      }
    } finally {
      ops.push(LocalStateUpdater.removeNetworkRequest(this.state, action.tag));
    }

    return this.assignAndPullIfNeeded(
      ops,
      needsPull,
      entityName,
      id,
      action.tag
    );
  }

  /**
   * Commit to LocalState.
   */
  async commit<EN extends EntityNameOf<TM>>(action: CommitAction<EN>) {
    return this.assignToState(
      LocalStateUpdater.commit(this.state, action.payload)
    );
  }

  /**
   * Push to the CentralState.
   * If all local commits are pushed, unreached commits for entity are cleared
   * If failed, the commit is still applied.
   * In such cases, pull the entity first.
   * Only when Authorization Error occurred, it will be rollbacked.
   */
  async push<EN extends EntityNameOf<TM>>(action: PushActionOf<TM, EN>) {
    const { id, entityName } = action.payload;
    const followed = this.isFollowed(entityName, id);
    return this.entityQueue.run(entityKey(entityName, id), () =>
      followed && !this.isFollowed(entityName, id)
        ? // Unfollowed or reset (logout) while waiting: nothing to push.
          Promise.resolve(this.next(action))
        : this.pushNow(action)
    );
  }

  /**
   * The commits to push are read when the queued task starts.
   */
  private async pushNow<EN extends EntityNameOf<TM>>(
    action: PushActionOf<TM, EN>
  ) {
    const { id, entityName, until } = action.payload;
    const { versionId, commits } = LocalStateFinder.getEntityInfo(this.state, {
      entityName,
      id,
    });

    const commitsToPush = until >= 0 ? commits.slice(0, until) : commits;

    if (commitsToPush.length === 0) {
      return this.next(action);
    }

    this.assignToState(
      LocalStateUpdater.networkRequest(this.state, action.tag)
    );
    const pushCommand = {
      id,
      operations: commitsToPush,
      entityName,
      versionId,
    };
    // What was sent, captured before awaiting the response.
    const sent: SentPush = {
      baseVersionId: versionId,
      operations: commitsToPush,
    };
    const ops = [];
    let needsPull = false;

    try {
      const result = await this.client.push(pushCommand, this.sessionId);

      // When pushing all local commits, check if entityId exists in unreached commits, and filter those commits as they are pushed successfully
      if (commitsToPush.length === commits.length) {
        ops.push(
          LocalStateUpdater.clearUnreachedCommitsByEntityInfo(
            this.state,
            entityName,
            id
          )
        );
      }

      const applied = this.applyPushResponse(entityName, id, sent, result);
      if (applied.operation) ops.push(applied.operation);
      needsPull = applied.needsPull;
    } catch (e) {
      ops.push(LocalStateUpdater.error(e, action.tag));

      switch (e.type) {
        case "NetworkFailed": {
          ops.push(
            LocalStateUpdater.addUnreachedCommits(this.state, {
              id,
              entityName,
              commitCount: commitsToPush.length,
            })
          );
          ops.push(LocalStateUpdater.offline());
          break;
        }

        default: {
          break;
        }
      }
    } finally {
      ops.push(LocalStateUpdater.removeNetworkRequest(this.state, action.tag));
    }

    return this.assignAndPullIfNeeded(
      ops,
      needsPull,
      entityName,
      id,
      action.tag
    );
  }

  /**
   * Push unreached commits to the CentralState.
   * If failed, the commit is still applied.
   * Only when Authorization Error occurred, it will be rollbacked.
   */
  async repush(action: RePushAction) {
    for (let unreachedCommit of this.state.unreachedCommits) {
      const { entityName, id } = unreachedCommit;
      await this.entityQueue.run(entityKey(entityName, id), () =>
        this.repushEntryNow(unreachedCommit, action.tag)
      );
    }

    return this.assignToState();
  }

  /**
   * Push the commits of one unreachedCommits entry.
   * The commits are read when the queued task starts.
   */
  private async repushEntryNow(
    unreachedCommit: UnreachedCommit<EntityNameOf<TM>>,
    tag: string
  ) {
    const ops = [];
    const { entityName, id, commitCount } = unreachedCommit;
    const { versionId, commits } = LocalStateFinder.getEntityInfo(this.state, {
      entityName,
      id,
    });
    const operations = commits.slice(0, commitCount);
    this.assignToState(LocalStateUpdater.networkRequest(this.state, tag));

    const pushCommand = {
      id,
      operations,
      entityName,
      versionId,
    };
    // What was sent, captured before awaiting the response.
    const sent: SentPush = { baseVersionId: versionId, operations };
    let needsPull = false;

    try {
      const result = await this.client.push(pushCommand, this.sessionId);
      ops.push(
        LocalStateUpdater.removeUnreachedCommits(this.state, unreachedCommit)
      );

      const applied = this.applyPushResponse(entityName, id, sent, result);
      if (applied.operation) ops.push(applied.operation);
      needsPull = applied.needsPull;
    } catch (e) {
      ops.push(LocalStateUpdater.error(e, tag));
    } finally {
      ops.push(LocalStateUpdater.removeNetworkRequest(this.state, tag));
    }
    return this.assignAndPullIfNeeded(ops, needsPull, entityName, id, tag);
  }

  /**
   * Delete the entity in the CentralState, then unfollow the entity in LocalState.
   */
  async delete<EN extends EntityNameOf<TM>>(action: DeleteActionOf<TM, EN>) {
    const { entityName, id } = action.payload;
    return this.entityQueue.run(entityKey(entityName, id), () =>
      this.deleteNow(action)
    );
  }

  private async deleteNow<EN extends EntityNameOf<TM>>(
    action: DeleteActionOf<TM, EN>
  ) {
    const { entityName, id } = action.payload;
    this.assignToState(
      LocalStateUpdater.networkRequest(this.state, action.tag)
    );
    const ops = [];

    try {
      await this.client.delete(action.payload, this.sessionId);
      ops.push(LocalStateUpdater.unfollow(this.state, entityName, id));
    } catch (e) {
      ops.push(LocalStateUpdater.error(e, action.tag));
    } finally {
      ops.push(LocalStateUpdater.removeNetworkRequest(this.state, action.tag));
    }

    return this.assignToState(...ops);
  }

  /**
   * Register the given entity.
   */
  async follow<EN extends EntityNameOf<TM>>(action: FollowActionOf<TM, EN>) {
    const { entityName, entity, versionId } = action.payload;
    return this.assignToState(
      LocalStateUpdater.follow(this.state, entityName, entity, versionId)
    );
  }

  /**
   * Register all the given entities.
   */
  async followAll<EN extends EntityNameOf<TM>>(
    action: FollowAllActionOf<TM, EN>
  ): Promise<GeneralAction> {
    const { entityName, entities, versionsById } = action.payload;
    return this.assignToState(
      LocalStateUpdater.followAll(
        this.state,
        entityName,
        entities,
        versionsById
      )
    );
  }

  /**
   * Login with credentials, then register the user.
   */
  async login<UN extends UserEntityNameOf<TM>>(action: LoginActionOf<TM, UN>) {
    const command = action.payload;
    await this.assignToState(
      LocalStateUpdater.networkRequest(this.state, action.tag)
    );
    let ops = [];

    try {
      const result = await this.client.login(command, this.sessionId);
      ops.push(
        LocalStateUpdater.setSession(
          this.state,
          result.session,
          result.user as ResponseEntityOf<TM, UN>, // TODO Remove "as"
          result.versionId
        )
      );
    } catch (e) {
      ops.push(LocalStateUpdater.error(e, action.tag));
    } finally {
      ops.push(LocalStateUpdater.removeNetworkRequest(this.state, action.tag));
    }

    return this.assignToState(...ops);
  }

  /**
   * Remove the session in CentralState and reset the LocalState.
   */
  async logout<UN extends UserEntityNameOf<TM>>(
    action: LogoutActionOf<TM, UN>
  ) {
    const command = action.payload;
    await this.client.logout(command, this.sessionId);
    return this.resetState();
  }

  /**
   * Apply the VersionDiff (see `applyVersionDiff` of `@phenyl/sync-core`).
   * The diff is applied only when it carries an operation and starts at the
   * local versionId; otherwise the state is left unchanged (no automatic pull).
   * A diff for an entity that is not followed is ignored (no state change).
   */
  async patch<EN extends EntityNameOf<TM>>(action: PatchAction<EN>) {
    const versionDiff = action.payload;
    const { entityName, id } = versionDiff;
    if (!LocalStateFinder.hasEntity(this.state, { entityName, id })) {
      return this.assignToState();
    }
    return this.assignToState(LocalStateUpdater.patch(this.state, versionDiff));
  }

  /**
   * Push to the CentralState, then commit to LocalState.
   * If succeeded, unreached commits for entity are cleared
   * If push failed, the commit is not applied.
   */
  async pushAndCommit<EN extends EntityNameOf<TM>>(
    action: PushAndCommitActionOf<TM, EN>
  ) {
    const { id, entityName } = action.payload;
    const followed = this.isFollowed(entityName, id);
    return this.entityQueue.run(entityKey(entityName, id), () =>
      followed && !this.isFollowed(entityName, id)
        ? // Unfollowed or reset (logout) while waiting: not pushed.
          this.assignToState()
        : this.pushAndCommitNow(action)
    );
  }

  /**
   * The local commits pushed together with the operation are read when the
   * queued task starts.
   */
  private async pushAndCommitNow<EN extends EntityNameOf<TM>>(
    action: PushAndCommitActionOf<TM, EN>
  ) {
    await this.assignToState(
      LocalStateUpdater.networkRequest(this.state, action.tag)
    );
    LocalStateUpdater.commit(this.state, action.payload);

    const { operation, id, entityName } = action.payload;
    const { versionId, commits } = LocalStateFinder.getEntityInfo(this.state, {
      entityName,
      id,
    });
    const operations = commits.slice();
    operations.push(operation);
    const pushCommand = {
      id,
      operations,
      entityName,
      versionId,
    };
    // What was sent, captured before awaiting the response.
    const sent: SentPush = { baseVersionId: versionId, operations };
    const ops = [];
    let needsPull = false;

    try {
      const result = await this.client.push(pushCommand, this.sessionId);
      // Check if entityId exists in unreached commits, and filter those commits as they are pushed successfully
      ops.push(
        LocalStateUpdater.clearUnreachedCommitsByEntityInfo(
          this.state,
          entityName,
          id
        )
      );

      const applied = this.applyPushAndCommitResponse(
        entityName,
        id,
        commits,
        operation,
        sent,
        result
      );
      if (applied.operation) ops.push(applied.operation);
      needsPull = applied.needsPull;
    } catch (e) {
      ops.push(LocalStateUpdater.error(e, action.tag));
    } finally {
      ops.push(LocalStateUpdater.removeNetworkRequest(this.state, action.tag));
    }

    return this.assignAndPullIfNeeded(
      ops,
      needsPull,
      entityName,
      id,
      action.tag
    );
  }

  /**
   * Whether the entity is in the LocalState.
   * Queued operations check it at dispatch and when they start: an entity that
   * was followed at dispatch but is gone when the operation starts
   * (unfollowed, or reset by logout) is skipped silently. An entity that was
   * never followed still makes the operation reject, as before.
   */
  private isFollowed(entityName: EntityNameOf<TM>, id: string): boolean {
    return LocalStateFinder.hasEntity(this.state, { entityName, id });
  }

  /**
   * Request a pull for the entity and apply the response. Not queued: callers
   * are either queued themselves or run inside a queued task.
   * Rejects when the request fails or when the entity is not followed at the
   * time of the request.
   */
  private async pullEntity<EN extends EntityNameOf<TM>>(
    entityName: EN,
    id: string
  ) {
    const { versionId } = LocalStateFinder.getEntityInfo(this.state, {
      entityName,
      id,
    });
    const pullQuery = {
      id,
      entityName,
      versionId,
    };
    const result = await this.client.pull(pullQuery, this.sessionId);

    if (!LocalStateFinder.hasEntity(this.state, { entityName, id })) {
      // Unfollowed or reset (logout) while the request was in flight.
      return this.assignToState();
    }
    const current = toSyncState(
      LocalStateFinder.getEntityInfo(this.state, { entityName, id })
    );
    const { state, outcome } = applyPullResult(
      current,
      { baseVersionId: versionId },
      result as PullResult<ResponseEntityOf<TM, EN>>
    );
    if (outcome.type !== "applied") {
      // The versionId moved while the request was in flight: the response
      // is stale and must not roll the state back.
      return this.assignToState();
    }
    return this.assignToState(originChangeToOperation(entityName, id, state));
  }

  /**
   * Compute the new entity info from a push response.
   * Must be called synchronously right before assigning the result.
   */
  private applyPushResponse<EN extends EntityNameOf<TM>>(
    entityName: EN,
    id: string,
    sent: SentPush,
    result: PushResult<ResponseEntityOf<TM, EN>>
  ): PushResponseApplication {
    if (!LocalStateFinder.hasEntity(this.state, { entityName, id })) {
      // Unfollowed or reset (logout) while the request was in flight.
      return { operation: null, needsPull: false };
    }
    const current = toSyncState(
      LocalStateFinder.getEntityInfo(this.state, { entityName, id })
    );
    const { state, outcome } = applyPushResult(current, sent, result);
    return {
      operation: entityInfoToOperation(entityName, id, state),
      needsPull: outcome.type === "stale",
    };
  }

  /**
   * Like `applyPushResponse`, for pushAndCommit: the pushed `operation` was
   * sent after `commitsAtSend` but was never added to the local commits.
   *
   * If `commitsAtSend` is still a prefix of the current commits, the result is
   * applied to a virtual state in which `operation` is placed right after
   * them, so that commits made while the request was in flight are kept.
   * Otherwise the result is applied to the current state (stale path): the
   * operation is never added locally, and the follow-up pull brings it from
   * the server.
   */
  private applyPushAndCommitResponse<EN extends EntityNameOf<TM>>(
    entityName: EN,
    id: string,
    commitsAtSend: GeneralUpdateOperation[],
    operation: GeneralUpdateOperation,
    sent: SentPush,
    result: PushResult<ResponseEntityOf<TM, EN>>
  ): PushResponseApplication {
    if (!LocalStateFinder.hasEntity(this.state, { entityName, id })) {
      return { operation: null, needsPull: false };
    }
    const current = toSyncState(
      LocalStateFinder.getEntityInfo(this.state, { entityName, id })
    );
    const n = findConfirmedPrefixLength(current.commits, commitsAtSend);
    let base: EntitySyncState<ResponseEntityOf<TM, EN>> = current;
    if (n >= 0) {
      const commits = [
        ...commitsAtSend,
        operation,
        ...current.commits.slice(n),
      ];
      base = {
        origin: current.origin,
        versionId: current.versionId,
        commits,
        head: update(current.origin, ...commits) as ResponseEntityOf<TM, EN>,
      };
    }
    const { state, outcome } = applyPushResult(base, sent, result);
    return {
      operation: entityInfoToOperation(entityName, id, state),
      needsPull: outcome.type === "stale",
    };
  }

  /**
   * Assign `ops`, then, when a push response was stale, pull the entity so
   * that the returned promise resolves with a consistent state. Errors of the
   * follow-up pull are stored in `state.error` with the given tag.
   * Resolves with the assign action of `ops` (the push result).
   */
  private async assignAndPullIfNeeded<EN extends EntityNameOf<TM>>(
    ops: GeneralUpdateOperation[],
    needsPull: boolean,
    entityName: EN,
    id: string,
    tag: string
  ) {
    const assigned = await this.assignToState(...ops);
    if (
      needsPull &&
      LocalStateFinder.hasEntity(this.state, { entityName, id })
    ) {
      try {
        await this.pullEntity(entityName, id);
      } catch (e) {
        await this.assignToState(LocalStateUpdater.error(e, tag));
      }
    }
    return assigned;
  }

  /**
   * Unset error.
   */
  async resolveError(action: ResolveErrorAction) {
    return this.assignToState(LocalStateUpdater.resolveError());
  }

  /**
   * Pull the differences from CentralState, then rebase the local commits on
   * them (see `applyPullResult` of `@phenyl/sync-core`). Local commits are
   * kept for both diff and full-entity responses.
   *
   * A response is ignored (no state change) when the entity is no longer
   * followed or when its versionId has moved since the request was sent.
   *
   * Unlike the other network actions, a failing pull is not recorded in
   * `state.error`: the returned promise rejects (kept for compatibility).
   */
  async pull<EN extends EntityNameOf<TM>>(action: PullActionOf<TM, EN>) {
    const { id, entityName } = action.payload;
    const followed = this.isFollowed(entityName, id);
    return this.entityQueue.run(entityKey(entityName, id), () =>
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
    action: SetSessionActionOf<TM, UN>
  ) {
    const { user, versionId, session } = action.payload;
    return this.assignToState(
      LocalStateUpdater.setSession(this.state, session, user, versionId)
    );
  }

  /**
   * Unregister the entity.
   */
  async unfollow<EN extends EntityNameOf<TM>>(action: UnfollowAction<EN>) {
    const { entityName, id } = action.payload;
    return this.assignToState(
      LocalStateUpdater.unfollow(this.state, entityName, id)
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
