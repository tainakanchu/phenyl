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
  PushCommandOf,
} from "@phenyl/interfaces";
import { GeneralUpdateOperation, update } from "sp2";
import { createError } from "@phenyl/utils";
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

/** A push request and how to record its outcome (see `runPush`). */
type PushTask<TM extends GeneralTypeMap, EN extends EntityNameOf<TM>> = {
  entityName: EN;
  id: string;
  tag: string;
  /** Generation captured when the sent commits were read. */
  generation: string;
  command: PushCommandOf<TM, EN>;
  sent: SentPush;
  /** Builds the state the push result is applied to (pushAndCommit). */
  toBase?: (
    current: EntitySyncState<ResponseEntityOf<TM, EN>>
  ) => EntitySyncState<ResponseEntityOf<TM, EN>>;
  /** Extra operations on success, computed right before the assign. */
  onSuccess: () => GeneralUpdateOperation[];
  /** Extra operations on failure (after the error), computed right before the assign. */
  onFailure: (e: any) => GeneralUpdateOperation[];
};

/**
 * Maximum number of pulls after a successful push (the follow-up pull of a
 * stale push response, and the catch-up of a discarded push response). A pull
 * whose response is stale (the versionId moved meanwhile, e.g. by a
 * VersionDiff) is retried from the then-current versionId, up to this many
 * attempts in total.
 */
export const MAX_STALE_PUSH_PULL_ATTEMPTS = 3;

type Settled<T> = { ok: true; result: T } | { ok: false; error: any };

/**
 * The session a push was sent in: the epoch (changed only by logout / reset)
 * at the time it was sent. See `MiddlewareHandler.isSameSession`.
 */
type SessionMark = number;

/** Result of `MiddlewareHandler.pullUntilApplied`. */
type FollowUpPullOutcome<E> =
  | { type: "discarded" }
  | { type: "applied"; state: EntitySyncState<E> }
  | { type: "failed"; state: EntitySyncState<E>; error: any };

/**
 * The error recorded (with the push tag) when the pull that follows a
 * *successful* push fails or cannot catch up. The shape stays
 * `{ type, at, message }` and `type` / `at` are those of the pull error (a
 * network failure still reads as `NetworkFailed`), but the message says that
 * the push itself succeeded, so that an application does not re-commit it.
 */
export const FOLLOW_UP_PULL_ERROR_PREFIX =
  "Push succeeded, but the follow-up pull failed: ";

/**
 * A request (or a callback) may reject / throw `null` or `undefined`, which
 * `createError` cannot handle. Replaced by an Error so that the failure is
 * recorded like any other.
 */
function toError(e: any): any {
  return e ?? new Error("Request failed without an error");
}

function followUpPullError(e: any): Error {
  const err = createError(toError(e));
  return createError({
    type: err.type,
    at: err.at,
    message: `${FOLLOW_UP_PULL_ERROR_PREFIX}${err.message}. A pull is required to catch up.`,
  } as any);
}

/**
 * Awaits `fn()`, catching both rejections and synchronous throws. A missing
 * rejection reason is replaced by an Error (see `toError`).
 */
async function settle<T>(fn: () => Promise<T>): Promise<Settled<T>> {
  try {
    return { ok: true, result: await fn() };
  } catch (error) {
    return { ok: false, error: toError(error) };
  }
}

/** Synchronous counterpart of `settle`. */
function settleSync<T>(fn: () => T): Settled<T> {
  try {
    return { ok: true, result: fn() };
  } catch (error) {
    return { ok: false, error: toError(error) };
  }
}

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
 * Network operations on the same entity (push, commitAndPush, pushAndCommit,
 * repush, pull, delete) are serialized per entity: an operation starts only
 * after the previous one on the same entity has finished (including the
 * follow-up pull of a stale push response). With nothing in progress for the
 * entity, it starts synchronously in `dispatch`, as before. Local operations
 * (commit, follow, patch, ...) are never queued.
 *
 * Lineage (generation) rule: the handler keeps a private generation per
 * entity, changed whenever the application replaces or removes the entity
 * info (follow, followAll, setSession / login with a user, unfollow, delete
 * success, logout, phenyl/reset). A network task captures the generation when
 * it reads the commits it sends. If the generation has changed when the
 * response (or failure) arrives, the response belongs to an older lineage and
 * is discarded: no commit is confirmed or removed, origin is not touched and
 * no error / offline / unreachedCommits entry is recorded; the network request
 * tag is removed. When a *successful* push response is discarded and the
 * entity is still followed and no logout / reset happened since the push was
 * sent (re-followed with a possibly older snapshot), the entity is caught up by pulls in the new lineage within
 * the same queued task (see `catchUpAfterDiscardedPush`). `@phenyl/sync-core` relies on this:
 * its stale path matches the sent operations against the current commits by
 * deep equality, which is only sound within one lineage.
 */
export class MiddlewareHandler<TM extends GeneralTypeMap> {
  getState: () => LocalStateOf<TM>;
  client: RestApiClient<TM>;
  next: Next;
  actions: ActionCreator<TM>;
  private entityQueue = new KeyedQueue();
  /** Generation per entity key (see the class comment). */
  private generations = new Map<string, number>();
  /** Source of generation values; never reused. */
  private generationCounter = 0;
  /** Changed by logout / phenyl/reset, which drop every entity at once. */
  private epoch = 0;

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
    this.resetGenerations();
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
    if (!this.isFollowed(entityName, id)) {
      // Unfollowed or reset (logout) while waiting.
      return this.assignToState(
        LocalStateUpdater.removeNetworkRequest(this.state, action.tag)
      );
    }
    const generation = this.generationOf(entityName, id);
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
    return this.runPush({
      entityName,
      id,
      tag: action.tag,
      generation,
      command: { id, operations: commits, entityName, versionId },
      sent: { baseVersionId: versionId, operations: commits },
      onSuccess: () => [
        // The unreached commits of the entity were pushed with all commits.
        LocalStateUpdater.clearUnreachedCommitsByEntityInfo(
          this.state,
          entityName,
          id
        ),
      ],
      onFailure: (e) =>
        this.networkFailureOps(e, entityName, id, commits.length),
    });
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
    const generation = this.generationOf(entityName, id);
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
    const pushesAll = commitsToPush.length === commits.length;
    return this.runPush({
      entityName,
      id,
      tag: action.tag,
      generation,
      command: { id, operations: commitsToPush, entityName, versionId },
      sent: { baseVersionId: versionId, operations: commitsToPush },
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
      onFailure: (e) =>
        this.networkFailureOps(e, entityName, id, commitsToPush.length),
    });
  }

  /**
   * Push unreached commits to the CentralState.
   * If failed, the commit is still applied.
   * Only when Authorization Error occurred, it will be rollbacked.
   *
   * Entries whose entity is no longer in the LocalState, or whose commits
   * were already pushed meanwhile, are removed without a request.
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
    const { entityName, id, commitCount } = unreachedCommit;
    if (!this.isFollowed(entityName, id)) {
      // The commits of an entity that is not in the LocalState cannot be
      // pushed (e.g. an entry restored without its entity): drop the entry.
      return this.assignToState(
        LocalStateUpdater.removeUnreachedCommits(this.state, unreachedCommit)
      );
    }
    const generation = this.generationOf(entityName, id);
    const { versionId, commits } = LocalStateFinder.getEntityInfo(this.state, {
      entityName,
      id,
    });
    const operations = commits.slice(0, commitCount);
    if (operations.length === 0) {
      // Already pushed meanwhile (e.g. by a commitAndPush queued before).
      return this.assignToState(
        LocalStateUpdater.removeUnreachedCommits(this.state, unreachedCommit)
      );
    }
    this.assignToState(LocalStateUpdater.networkRequest(this.state, tag));
    return this.runPush({
      entityName,
      id,
      tag,
      generation,
      command: { id, operations, entityName, versionId },
      sent: { baseVersionId: versionId, operations },
      onSuccess: () => [
        LocalStateUpdater.removeUnreachedCommits(this.state, unreachedCommit),
      ],
      onFailure: () => [],
    });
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
    const generation = this.generationOf(entityName, id);
    const ops = [];

    try {
      await this.client.delete(action.payload, this.sessionId);
      this.bumpGeneration(entityName, id);
      ops.push(LocalStateUpdater.unfollow(this.state, entityName, id));
      ops.push(...this.clearUnreachedOpsIfAny(entityName, id));
    } catch (e: any) {
      // Not recorded when the entity was replaced or reset meanwhile.
      if (this.generationOf(entityName, id) === generation) {
        ops.push(LocalStateUpdater.error(toError(e), action.tag));
      }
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
    this.bumpGeneration(entityName, entity.id);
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
    for (const entity of entities) {
      this.bumpGeneration(entityName, entity.id);
    }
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
      this.bumpUserGeneration(
        result.session.entityName,
        result.user,
        result.versionId
      );
      ops.push(
        LocalStateUpdater.setSession(
          this.state,
          result.session,
          result.user as ResponseEntityOf<TM, UN>, // TODO Remove "as"
          result.versionId
        )
      );
    } catch (e: any) {
      ops.push(LocalStateUpdater.error(toError(e), action.tag));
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
   * "phenyl/reset" dispatched by the application: every entity is dropped,
   * so responses of requests sent before belong to an older lineage.
   */
  reset(action: AnyAction) {
    this.resetGenerations();
    return this.next(action);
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
   * The local commits pushed together with the operation are read right
   * before sending. The operation is validated (as a commit on the current
   * head, result discarded) before the network request tag is registered, so
   * an entity that was never followed rejects without leaking the tag.
   */
  private async pushAndCommitNow<EN extends EntityNameOf<TM>>(
    action: PushAndCommitActionOf<TM, EN>
  ) {
    const { operation, id, entityName } = action.payload;
    // Throws for an entity that is not followed or an inapplicable operation.
    LocalStateUpdater.commit(this.state, action.payload);
    await this.assignToState(
      LocalStateUpdater.networkRequest(this.state, action.tag)
    );
    if (!this.isFollowed(entityName, id)) {
      // Unfollowed or reset while the tag was being registered.
      return this.assignToState(
        LocalStateUpdater.removeNetworkRequest(this.state, action.tag)
      );
    }
    // Read in the same synchronous stretch as the request is sent.
    const generation = this.generationOf(entityName, id);
    const { versionId, commits } = LocalStateFinder.getEntityInfo(this.state, {
      entityName,
      id,
    });
    const operations = [...commits, operation];
    return this.runPush({
      entityName,
      id,
      tag: action.tag,
      generation,
      command: { id, operations, entityName, versionId },
      sent: { baseVersionId: versionId, operations },
      toBase: (current) =>
        this.withPushedOperation(current, commits, operation),
      onSuccess: () => [
        LocalStateUpdater.clearUnreachedCommitsByEntityInfo(
          this.state,
          entityName,
          id
        ),
      ],
      onFailure: () => [],
    });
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

  private generationOf(entityName: string, id: string): string {
    const generation = this.generations.get(entityKey(entityName, id)) ?? 0;
    return `${this.epoch}:${generation}`;
  }

  /** Called whenever the entity info is replaced or removed by the application. */
  private bumpGeneration(entityName: string, id: string): void {
    this.generations.set(entityKey(entityName, id), ++this.generationCounter);
  }

  /** setSession / login follow the user only when both are given. */
  private bumpUserGeneration(
    entityName: string,
    user: { id: string } | undefined | null,
    versionId: string | undefined | null
  ): void {
    if (user != null && versionId != null) {
      this.bumpGeneration(entityName, user.id);
    }
  }

  private resetGenerations(): void {
    this.generations.clear();
    this.epoch++;
  }

  /**
   * The session (epoch) a lineage key from `generationOf` belongs to. Taking
   * it from the key, rather than reading `this.epoch` later, keeps the two
   * consistent even if a store subscriber dispatches logout / reset between
   * capturing the generation and sending the request.
   */
  private sessionOf(generation: string): SessionMark {
    return Number(generation.slice(0, generation.indexOf(":")));
  }

  /**
   * Whether the session a push was sent in (`mark`) is still current: no
   * logout / reset happened since. Only those wipe the LocalState, so only
   * they are boundaries: a response from before them must not be brought
   * into the new state. Switching to another session id without logout
   * (setSession / login) keeps the state and the followed entities, and the
   * server state of an entity does not depend on the session, so follow-up
   * pulls then simply run with the current session (and their errors are
   * recorded in it).
   */
  private isSameSession(mark: SessionMark): boolean {
    return this.epoch === mark;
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
      this.generationOf(entityName, id) === generation
    );
  }

  /**
   * Removes the unreachedCommits entries of an entity that is unfollowed.
   * Empty when there is none, so that the assign payload is unchanged.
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

  /** unreachedCommits / offline bookkeeping for a failed push. */
  private networkFailureOps(
    e: any,
    entityName: EntityNameOf<TM>,
    id: string,
    commitCount: number
  ): GeneralUpdateOperation[] {
    if (e == null || e.type !== "NetworkFailed") return [];
    return [
      LocalStateUpdater.addUnreachedCommits(this.state, {
        id,
        entityName,
        commitCount,
      }),
      LocalStateUpdater.offline(),
    ];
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
   * - Stale response (`@phenyl/sync-core` reports `needsPull`): the entity is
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
   * (logout / reset; see `isSameSession`).
   * Everything derived from the state is computed right before the assign.
   */
  private async runPush<EN extends EntityNameOf<TM>>(task: PushTask<TM, EN>) {
    const { entityName, id, tag, generation } = task;
    const removeTag = () =>
      LocalStateUpdater.removeNetworkRequest(this.state, tag);

    // The epoch the lineage was captured in, so a matching lineage implies
    // that no logout / reset happened since.
    const session = this.sessionOf(generation);
    const response = await settle(() =>
      this.client.push(task.command, this.sessionId)
    );
    // Re-followed, unfollowed or reset while the request was in flight.
    const discarded = !this.isSameLineage(entityName, id, generation);
    if (!response.ok) {
      // A failed request confirms nothing and needs no catch-up.
      return discarded
        ? this.assignToState(removeTag())
        : this.assignToState(
            LocalStateUpdater.error(response.error, tag),
            ...task.onFailure(response.error),
            removeTag()
          );
    }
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
      // e.g. a malformed response or an internal error: recorded like a
      // failed request, but not after a logout / reset (reachable: the
      // catch-up path and the follow-up pulls await, so a boundary may have
      // passed when this throws). The tag is always removed.
      return this.assignToState(
        ...(this.isSameSession(session)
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
    if (pushed.outcome.type !== "stale") {
      return this.assignToState(
        ...task.onSuccess(),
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
          case "applied":
            return this.assignToState(
              ...task.onSuccess(),
              entityInfoToOperation(entityName, id, outcome.state),
              removeTag()
            );
          case "failed":
            // The confirmed commits are still removed (the server has them).
            return this.assignToState(
              ...task.onSuccess(),
              entityInfoToOperation(entityName, id, outcome.state),
              LocalStateUpdater.error(followUpPullError(outcome.error), tag),
              removeTag()
            );
        }
      }
    );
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
    if (!this.isSameSession(session) || !this.isFollowed(entityName, id)) {
      // Logout / reset, or unfollowed: nothing to catch up.
      return this.assignToState(removeTag());
    }
    return this.pullUntilApplied(
      entityName,
      id,
      this.generationOf(entityName, id),
      () =>
        toSyncState(
          LocalStateFinder.getEntityInfo(this.state, { entityName, id })
        ) as EntitySyncState<ResponseEntityOf<TM, EN>>,
      (outcome) => {
        switch (outcome.type) {
          case "discarded":
            return this.assignToState(removeTag());
          case "applied":
            return this.assignToState(
              originChangeToOperation(entityName, id, outcome.state),
              removeTag()
            );
          case "failed":
            return this.assignToState(
              LocalStateUpdater.error(followUpPullError(outcome.error), tag),
              removeTag()
            );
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
   * synchronous stretch as the last response is read (so nothing dispatched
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
      const pulled = await settle(() =>
        this.client.pull(
          { id, entityName, versionId: pullBaseVersionId },
          this.sessionId
        )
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
        outcome = { type: "applied", state: afterPull.result.state };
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
    const generation = this.generationOf(entityName, id);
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

    // Computed and assigned in the same synchronous stretch, so that nothing
    // dispatched meanwhile is overwritten.
    if (!this.isSameLineage(entityName, id, generation)) {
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
   * For pushAndCommit: the pushed `operation` was sent after `commitsAtSend`
   * but was never added to the local commits.
   *
   * If `commitsAtSend` is still a prefix of the current commits, returns a
   * virtual state in which `operation` is placed right after them, so that
   * commits made while the request was in flight are kept. Otherwise returns
   * the current state (stale path): the operation is never added locally, and
   * the follow-up pull brings it from the server.
   */
  private withPushedOperation<E>(
    current: EntitySyncState<E>,
    commitsAtSend: GeneralUpdateOperation[],
    operation: GeneralUpdateOperation
  ): EntitySyncState<E> {
    const n = findConfirmedPrefixLength(current.commits, commitsAtSend);
    if (n < 0) return current;
    const commits = [...commitsAtSend, operation, ...current.commits.slice(n)];
    // `head` keeps invariant I1 of the virtual state; applyPushResult always
    // removes at least `operation` from it and recomputes head.
    return {
      origin: current.origin,
      versionId: current.versionId,
      commits,
      head: update(current.origin as any, ...commits) as E,
    };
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
   * followed, was re-followed, or when its versionId has moved since the
   * request was sent.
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
    this.bumpUserGeneration(session.entityName, user, versionId);
    return this.assignToState(
      LocalStateUpdater.setSession(this.state, session, user, versionId)
    );
  }

  /**
   * Unregister the entity and drop its unreachedCommits entries.
   */
  async unfollow<EN extends EntityNameOf<TM>>(action: UnfollowAction<EN>) {
    const { entityName, id } = action.payload;
    this.bumpGeneration(entityName, id);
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
