import { GeneralUpdateOperation } from "sp2";
import {
  CommitActionPayload,
  CommitAndPushActionPayloadOf,
  DeleteActionOf,
  EntityNameOf,
  FollowActionOf,
  FollowAllActionOf,
  GeneralTypeMap,
  LocalEntityInfo,
  LocalStateOf,
  LoginActionOf,
  LogoutActionOf,
  PatchAction,
  PullActionPayloadOf,
  PushActionPayloadOf,
  PushAndCommitActionPayloadOf,
  ResponseEntityOf,
  SetSessionActionOf,
  UnfollowAction,
  UserEntityNameOf,
} from "@phenyl/interfaces";
import { randomStringWithTimeStamp } from "@phenyl/utils";
import { SyncEngine } from "./engine";
import { LocalStateFinder } from "./local-state-finder";
import { createLocalStore, LocalStore, Store } from "./store";
import { SyncTransport } from "./types";
import { OperationOutcome } from "./outcome";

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
   * Defaults to `randomStringWithTimeStamp` (as `@phenyl/redux`'s action tags).
   * Mainly for tests that need predictable tags.
   */
  createTag?: () => string;
  /**
   * Generates the client-internal operation id of each commit (ADR-0007;
   * kept in `LocalEntityInfo.commitIds`, never sent to the server). Ids must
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
};

/**
 * A handle on one entity of the LocalState. It holds no state: every method
 * reads the store or calls the client. `client.entity(entityName, id)`
 * returns the same handle for the same entity, so its methods (e.g.
 * `subscribe` for `useSyncExternalStore`) are stable references.
 */
export interface EntityHandle<
  TM extends GeneralTypeMap,
  EN extends EntityNameOf<TM>
> {
  readonly entityName: EN;
  readonly id: string;
  /** The local entity (`head ?? origin`), or undefined when not followed. */
  get(): ResponseEntityOf<TM, EN> | undefined;
  /** The entity's sync info, or undefined when not followed. */
  info(): LocalEntityInfo<ResponseEntityOf<TM, EN>> | undefined;
  /**
   * Follows `entity`, which must be this handle's entity (`entity.id ===
   * id`); otherwise the returned promise rejects (nothing is written).
   */
  follow(entity: ResponseEntityOf<TM, EN>, versionId: string): Promise<void>;
  commit(operation: GeneralUpdateOperation): Promise<void>;
  push(): Promise<void>;
  pull(): Promise<void>;
  /**
   * Called after a write that replaced this entity's info (followed, changed,
   * or unfollowed); writes to other parts of the state do not call it.
   */
  subscribe(listener: () => void): () => void;
}

/**
 * The framework-independent front-end of the sync engine: the same
 * `SyncEngine` the Redux middleware uses, writing to a `LocalStore`.
 *
 * Every operation returns a promise settled when the operation has finished
 * (including its network request and follow-up pulls). Local writes are
 * applied synchronously, before the method returns. The promises resolve
 * with `undefined`; failures are handled as with `@phenyl/redux`:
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
  private readonly handles = new Map<
    string,
    Map<string, EntityHandle<TM, any>>
  >();

  constructor(options: ClientOptions<TM>) {
    const store = options.store ?? createLocalStore<TM>();
    this.store = Object.freeze({
      getState: () => store.getState(),
      subscribe: (listener: () => void) => store.subscribe(listener),
    });
    this.createTag = options.createTag ?? randomStringWithTimeStamp;
    this.engine = new SyncEngine<TM, void>({
      transport: options.transport,
      createOperationId: options.createOperationId,
      requestTimeoutMs: options.requestTimeoutMs,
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
    let byId = this.handles.get(entityName);
    if (!byId) {
      byId = new Map();
      this.handles.set(entityName, byId);
    }
    let handle = byId.get(id);
    if (!handle) {
      handle = this.createEntityHandle(entityName, id);
      byId.set(id, handle);
    }
    return handle;
  }

  private createEntityHandle<EN extends EntityNameOf<TM>>(
    entityName: EN,
    id: string
  ): EntityHandle<TM, EN> {
    // Own properties only (an id such as "constructor" is an id like any other).
    const readInfo = () =>
      LocalStateFinder.findEntityInfo(this.getState(), { entityName, id }) as
        | LocalEntityInfo<ResponseEntityOf<TM, EN>>
        | undefined;
    return {
      entityName,
      id,
      info: readInfo,
      get: () => {
        const info = readInfo();
        return info ? (info.head ?? info.origin) : undefined;
      },
      follow: (entity, versionId) => {
        if (entity.id !== id) {
          return Promise.reject(
            new Error(
              `Cannot follow the entity "${entity.id}" through the handle of "${entityName}" "${id}".`
            )
          );
        }
        return this.follow({ entityName, entity, versionId });
      },
      commit: (operation) => this.commit({ entityName, id, operation }),
      push: () => this.push({ entityName, id } as PushActionPayloadOf<TM, EN>),
      pull: () => this.pull({ entityName, id } as PullActionPayloadOf<TM, EN>),
      subscribe: (listener) => {
        let last = readInfo();
        return this.subscribe(() => {
          const current = readInfo();
          if (current === last) return;
          last = current;
          listener();
        });
      },
    };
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

  online(): Promise<void> {
    return this.engine.online();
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
