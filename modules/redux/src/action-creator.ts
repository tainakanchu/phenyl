import { GeneralUpdateOperation } from "sp2";
import { randomStringWithTimeStamp } from "@phenylene/utils";
import {
  AssignAction,
  CommitAction,
  CommitBatchAction,
  CommitBatchActionPayload,
  RePushAction,
  CommitAndPushAction,
  ResolveErrorAction,
  ResolveUnknownAction,
  ResetAction,
  OnlineAction,
  OfflineAction,
  Session,
  UnfollowAction,
  UnsetSessionAction,
  UseEntitiesAction,
  GeneralTypeMap,
  LocalStateOf,
  EntityNameOf,
  UserEntityNameOf,
  ReplaceActionOf,
  AuthSessionOf,
  ResponseEntityOf,
  SetSessionActionOf,
  FollowActionOf,
  FollowAllActionOf,
  IdDeleteCommandOf,
  DeleteActionOf,
  PushAndCommitActionOf,
  PushActionPayloadOf,
  PushActionOf,
  PushAndCommitActionPayloadOf,
  CommitActionPayload,
  CommitAndPushActionPayloadOf,
  PullActionPayloadOf,
  PullActionOf,
  LoginCommandOf,
  LoginActionOf,
  LogoutCommandOf,
  LogoutActionOf,
  PatchAction,
  VersionDiff,
} from "@phenylene/interfaces";

export class ActionCreator<TM extends GeneralTypeMap> {
  replace(state: LocalStateOf<TM>): ReplaceActionOf<TM> {
    return {
      type: "phenyl/replace",
      payload: state,
      tag: randomStringWithTimeStamp(),
    };
  }

  useEntities<EN extends EntityNameOf<TM>>(
    entityNames: EN[]
  ): UseEntitiesAction<EN> {
    return {
      type: "phenyl/useEntities",
      payload: entityNames,
      tag: randomStringWithTimeStamp(),
    };
  }

  reset(): ResetAction {
    return {
      type: "phenyl/reset",
      tag: randomStringWithTimeStamp(),
    };
  }

  assign(ops: GeneralUpdateOperation[]): AssignAction {
    return {
      type: "phenyl/assign",
      payload: ops,
      tag: randomStringWithTimeStamp(),
    };
  }

  /**
   * `versionId` (of `user`) makes the middleware re-follow the user entity
   * (see `SetSessionAction`). The payload has the key `versionId` only when
   * it is given (neither `undefined` nor `null`).
   */
  setSession<UN extends UserEntityNameOf<TM>>(
    session: Session<UN, AuthSessionOf<TM, UN>>,
    user?: ResponseEntityOf<TM, UN>,
    versionId?: string
  ): SetSessionActionOf<TM, UN> {
    return {
      type: "phenyl/setSession",
      payload:
        versionId == null ? { session, user } : { session, user, versionId },
      tag: randomStringWithTimeStamp(),
    };
  }

  unsetSession(): UnsetSessionAction {
    return {
      type: "phenyl/unsetSession",
      tag: randomStringWithTimeStamp(),
    };
  }

  follow<EN extends EntityNameOf<TM>>(
    entityName: EN,
    entity: ResponseEntityOf<TM, EN>,
    versionId: string
  ): FollowActionOf<TM, EN> {
    return {
      type: "phenyl/follow",
      payload: {
        entityName,
        entity,
        versionId,
      },
      tag: randomStringWithTimeStamp(),
    };
  }

  followAll<EN extends EntityNameOf<TM>>(
    entityName: EN,
    entities: ResponseEntityOf<TM, EN>[],
    versionsById: {
      [entityId: string]: string;
    }
  ): FollowAllActionOf<TM, EN> {
    return {
      type: "phenyl/followAll",
      payload: {
        entityName,
        entities,
        versionsById,
      },
      tag: randomStringWithTimeStamp(),
    };
  }

  unfollow<EN extends EntityNameOf<TM>>(
    entityName: EN,
    id: string
  ): UnfollowAction<EN> {
    return {
      type: "phenyl/unfollow",
      payload: {
        entityName,
        id,
      },
      tag: randomStringWithTimeStamp(),
    };
  }

  delete<EN extends EntityNameOf<TM>>(
    payload: IdDeleteCommandOf<TM, EN>
  ): DeleteActionOf<TM, EN> {
    return {
      type: "phenyl/delete",
      payload,
      tag: randomStringWithTimeStamp(),
    };
  }

  pushAndCommit<EN extends EntityNameOf<TM>>(
    payload: PushAndCommitActionPayloadOf<TM, EN>
  ): PushAndCommitActionOf<TM, EN> {
    return {
      type: "phenyl/pushAndCommit",
      payload,
      tag: randomStringWithTimeStamp(),
    };
  }

  commit<EN extends EntityNameOf<TM>>(
    payload: CommitActionPayload<EN>
  ): CommitAction<EN> {
    return {
      type: "phenyl/commit",
      payload,
      tag: randomStringWithTimeStamp(),
    };
  }

  push<EN extends EntityNameOf<TM>>(
    payload: PushActionPayloadOf<TM, EN>
  ): PushActionOf<TM, EN> {
    return {
      type: "phenyl/push",
      payload: { until: -1, ...payload },
      tag: randomStringWithTimeStamp(),
    };
  }

  repush(): RePushAction {
    return {
      type: "phenyl/repush",
      tag: randomStringWithTimeStamp(),
    };
  }

  commitAndPush<EN extends EntityNameOf<TM>>(
    payload: CommitAndPushActionPayloadOf<TM, EN>
  ): CommitAndPushAction<EN> {
    return {
      type: "phenyl/commitAndPush",
      payload,
      tag: randomStringWithTimeStamp(),
    };
  }

  pull<EN extends EntityNameOf<TM>>(
    payload: PullActionPayloadOf<TM, EN>
  ): PullActionOf<TM, EN> {
    return {
      type: "phenyl/pull",
      payload,
      tag: randomStringWithTimeStamp(),
    };
  }

  login<UN extends UserEntityNameOf<TM>>(
    payload: LoginCommandOf<TM, UN>
  ): LoginActionOf<TM, UN> {
    return {
      type: "phenyl/login",
      payload,
      tag: randomStringWithTimeStamp(),
    };
  }

  logout<UN extends UserEntityNameOf<TM>>(
    payload: LogoutCommandOf<TM, UN>
  ): LogoutActionOf<TM, UN> {
    return {
      type: "phenyl/logout",
      payload,
      tag: randomStringWithTimeStamp(),
    };
  }

  /** Applies a VersionDiff (e.g. received through WebSocket). */
  patch<EN extends EntityNameOf<TM>>(
    versionDiff: VersionDiff<EN>
  ): PatchAction<EN> {
    return {
      type: "phenyl/patch",
      payload: versionDiff,
      tag: randomStringWithTimeStamp(),
    };
  }

  online(): OnlineAction {
    return {
      type: "phenyl/online",
    };
  }

  offline(): OfflineAction {
    return {
      type: "phenyl/offline",
    };
  }

  resolveError(): ResolveErrorAction {
    return {
      type: "phenyl/resolveError",
    };
  }

  /**
   * A batch of commits applied in one write (one `phenyl/assign`) or not at
   * all (a local transaction, ADR-0020; see `SyncEngine.commitBatch` of
   * `@phenylene/sync-client`). `lineage` is normally left out when
   * dispatching it by hand: it is filled in by the Redux-backed client's
   * `transaction`. Needs the middleware of this version: an older one
   * passes the action on and nothing is committed.
   */
  commitBatch<EN extends EntityNameOf<TM>>(
    payload: CommitBatchActionPayload<EN>
  ): CommitBatchAction<EN> {
    return {
      type: "phenyl/commitBatch",
      payload,
      tag: randomStringWithTimeStamp(),
    };
  }

  /**
   * The explicit exit from an unknown push / delete of the entity
   * (ADR-0009; see `SyncEngine.resolveUnknown` of `@phenylene/sync-client`).
   */
  resolveUnknown<EN extends string>(
    payload: { entityName: EN; id: string },
    mode: "retry" | "discard"
  ): ResolveUnknownAction<EN> {
    return {
      type: "phenyl/resolveUnknown",
      payload: { entityName: payload.entityName, id: payload.id, mode },
    };
  }
}

export const actions = new ActionCreator();
