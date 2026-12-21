import { EntitiesInfo, Entity, EntityInfo } from "./entity.js";
import {
  IdDeleteCommand,
  IdUpdateCommand,
  LoginCommand,
  LogoutCommand,
} from "./command.js";

import { GeneralUpdateOperation } from "sp2";
import { IdQuery } from "./query.js";
import { Session } from "./session.js";
import { VersionDiff } from "./versioning.js";
import { ExtraParams } from "./extra.js";
import { GeneralTypeMap } from "./type-map.js";
import {
  EntityNameOf,
  EntityExtraParamsOf,
  ResponseEntityOf,
  EntityRestInfoMapOf,
} from "./entity-rest-info-map.js";
import {
  UserEntityNameOf,
  AuthCredentialsOf,
  AuthSessionOf,
  AuthCommandMapOf,
} from "./auth-command-map.js";
import { LocalState } from "./local-state.js";

/**
 *
 */
export type AssignAction = {
  type: "phenyl/assign";
  payload: GeneralUpdateOperation[];
  tag: string;
};

/**
 *
 */
export type ReplaceAction<L extends Object> = {
  type: "phenyl/replace";
  payload: L; // L: LocalState
  tag: string;
};

/**
 *
 */
export type ResetAction = {
  type: "phenyl/reset";
  payload?: Object;
  tag: string;
};

export type UseEntitiesAction<EN extends string> = {
  type: "phenyl/useEntities";
  payload: EN[];
  tag: string;
};

export type CommitActionPayload<EN extends string> = IdUpdateCommand<EN, {}>;

export type CommitAction<EN extends string> = {
  type: "phenyl/commit";
  payload: CommitActionPayload<EN>;
  tag: string;
};

/**
 * One commit of a `phenyl/commitBatch` (ADR-0020): a commit payload, with
 * the operation id to record for it (ADR-0007). Without `operationId`, the
 * engine generates one.
 */
export type CommitBatchCommit<EN extends string> = CommitActionPayload<EN> & {
  operationId?: string;
};

/**
 * The lineage a transaction was computed against (ADR-0020): the session
 * (epoch) when it started and the generation of each entity it touched, as
 * the engine reported them. The batch is refused when any of them changed.
 */
export type CommitBatchLineage<EN extends string> = {
  session: number;
  entities: { entityName: EN; id: string; generation: string }[];
};

export type CommitBatchActionPayload<EN extends string> = {
  commits: CommitBatchCommit<EN>[];
  lineage?: CommitBatchLineage<EN>;
};

/**
 * Commits several operations, on one or several entities, in one write
 * (one `phenyl/assign`), or none of them (ADR-0020).
 */
export type CommitBatchAction<EN extends string> = {
  type: "phenyl/commitBatch";
  payload: CommitBatchActionPayload<EN>;
  tag: string;
};

export type PushActionPayload<
  EN extends string,
  EP extends ExtraParams = ExtraParams,
> = {
  entityName: EN;
  id: string;
  until?: number; // Index of commits
  extra?: EP;
};

export type PushAction<
  EN extends string,
  EP extends ExtraParams = ExtraParams,
> = {
  type: "phenyl/push";
  payload: PushActionPayload<EN, EP> & { until: number };
  tag: string;
};

export type RePushAction = {
  type: "phenyl/repush";
  tag: string;
};

export type CommitAndPushActionPayload<
  EN extends string,
  EP extends ExtraParams = ExtraParams,
> = IdUpdateCommand<EN, EP>;

export type CommitAndPushAction<
  EN extends string,
  EP extends ExtraParams = ExtraParams,
> = {
  type: "phenyl/commitAndPush";
  payload: CommitAndPushActionPayload<EN, EP>;
  tag: string;
};

export type DeleteAction<
  EN extends string,
  EP extends ExtraParams = ExtraParams,
> = {
  type: "phenyl/delete";
  payload: IdDeleteCommand<EN, EP>;
  tag: string;
};

export type FollowAction<EN extends string, E extends Entity> = {
  type: "phenyl/follow";
  payload: EntityInfo<EN, E>;
  tag: string;
};

export type FollowAllAction<EN extends string, E extends Entity> = {
  type: "phenyl/followAll";
  payload: EntitiesInfo<EN, E>;
  tag: string;
};

export type LoginAction<
  UN extends string,
  C extends Object,
  EP extends ExtraParams = ExtraParams,
> = {
  type: "phenyl/login";
  payload: LoginCommand<UN, C, EP>;
  tag: string;
};

export type LogoutAction<
  UN extends string,
  EP extends ExtraParams = ExtraParams,
> = {
  type: "phenyl/logout";
  payload: LogoutCommand<UN, EP>;
  tag: string;
};

export type PatchAction<EN extends string> = {
  type: "phenyl/patch";
  payload: VersionDiff<EN>;
  tag: string;
};

export type PullActionPayload<
  EN extends string,
  EP extends ExtraParams = ExtraParams,
> = IdQuery<EN, EP>; // Not PullQuery here, as versionId is unnecessary.

export type PullAction<
  EN extends string,
  EP extends ExtraParams = ExtraParams,
> = {
  type: "phenyl/pull";
  payload: PullActionPayload<EN, EP>;
  tag: string;
};

export type PushAndCommitActionPayload<
  EN extends string,
  EP extends ExtraParams = ExtraParams,
> = IdUpdateCommand<EN, EP>;

export type PushAndCommitAction<
  EN extends string,
  EP extends ExtraParams = ExtraParams,
> = {
  type: "phenyl/pushAndCommit";
  payload: PushAndCommitActionPayload<EN, EP>;
  tag: string;
};

export type ResolveErrorAction = {
  type: "phenyl/resolveError";
};

/**
 * The explicit exit from a push / delete of the entity whose result is
 * unknown (ADR-0009; `SyncEngine.resolveUnknown` of `@phenylene/sync-client`):
 * `"retry"` unblocks it (its commits may be pushed again), `"discard"` also
 * removes the commits it sent, then pulls the entity.
 */
export type ResolveUnknownAction<EN extends string> = {
  type: "phenyl/resolveUnknown";
  payload: { entityName: EN; id: string; mode: "retry" | "discard" };
};

export type SetSessionAction<
  UN extends string,
  E extends Entity,
  S extends Object | undefined = Object,
> = {
  type: "phenyl/setSession";
  payload: {
    session: Session<UN, S>;
    user?: E;
    versionId?: string;
  };
  tag: string;
};

export type UnfollowAction<EN extends string> = {
  type: "phenyl/unfollow";
  payload: IdQuery<EN, {}>;
  tag: string;
};

export type UnsetSessionAction = {
  type: "phenyl/unsetSession";
  payload?: Object;
  tag: string;
};

export type OnlineAction = {
  type: "phenyl/online";
};

export type OfflineAction = {
  type: "phenyl/offline";
};

export type ReplaceActionOf<TM extends GeneralTypeMap> = ReplaceAction<
  LocalState<EntityRestInfoMapOf<TM>, AuthCommandMapOf<TM>>
>;

export type DeleteActionOf<
  TM extends GeneralTypeMap,
  EN extends EntityNameOf<TM>,
> = DeleteAction<EN, EntityExtraParamsOf<TM, EN, "delete">>;

export type PushActionPayloadOf<
  TM extends GeneralTypeMap,
  EN extends EntityNameOf<TM>,
> = PushActionPayload<EN, EntityExtraParamsOf<TM, EN, "push">>;

export type PushActionOf<
  TM extends GeneralTypeMap,
  EN extends EntityNameOf<TM>,
> = PushAction<EN, EntityExtraParamsOf<TM, EN, "push">>;

export type CommitAndPushActionPayloadOf<
  TM extends GeneralTypeMap,
  EN extends EntityNameOf<TM>,
> = CommitAndPushActionPayload<EN, EntityExtraParamsOf<TM, EN, "push">>;

export type CommitAndPushActionOf<
  TM extends GeneralTypeMap,
  EN extends EntityNameOf<TM>,
> = CommitAndPushAction<EN, EntityExtraParamsOf<TM, EN, "push">>;

export type FollowActionOf<
  TM extends GeneralTypeMap,
  EN extends EntityNameOf<TM>,
> = FollowAction<EN, ResponseEntityOf<TM, EN>>;

export type FollowAllActionOf<
  TM extends GeneralTypeMap,
  EN extends EntityNameOf<TM>,
> = FollowAllAction<EN, ResponseEntityOf<TM, EN>>;

export type LoginActionOf<
  TM extends GeneralTypeMap,
  UN extends UserEntityNameOf<TM>,
> = LoginAction<
  UN,
  AuthCredentialsOf<TM, UN>,
  EntityExtraParamsOf<TM, UN, "login">
>;

export type LogoutActionOf<
  TM extends GeneralTypeMap,
  UN extends UserEntityNameOf<TM>,
> = LogoutAction<UN, EntityExtraParamsOf<TM, UN, "logout">>;

export type PullActionPayloadOf<
  TM extends GeneralTypeMap,
  EN extends EntityNameOf<TM>,
> = PullActionPayload<EN, EntityExtraParamsOf<TM, EN, "pull">>;

export type PullActionOf<
  TM extends GeneralTypeMap,
  EN extends EntityNameOf<TM>,
> = PullAction<EN, EntityExtraParamsOf<TM, EN, "pull">>;

export type PushAndCommitActionPayloadOf<
  TM extends GeneralTypeMap,
  EN extends EntityNameOf<TM>,
> = PushAndCommitActionPayload<EN, EntityExtraParamsOf<TM, EN, "push">>;

export type PushAndCommitActionOf<
  TM extends GeneralTypeMap,
  EN extends EntityNameOf<TM>,
> = PushAndCommitAction<EN, EntityExtraParamsOf<TM, EN, "push">>;

export type SetSessionActionOf<
  TM extends GeneralTypeMap,
  UN extends UserEntityNameOf<TM>,
> = SetSessionAction<UN, ResponseEntityOf<TM, UN>, AuthSessionOf<TM, UN>>;

export type UseEntitiesActionOf<TM extends GeneralTypeMap> = UseEntitiesAction<
  EntityNameOf<TM>
>;

export type ActionWithTypeMap<
  TM extends GeneralTypeMap,
  EN extends EntityNameOf<TM>,
  UN extends UserEntityNameOf<TM>,
> =
  | AssignAction
  | ReplaceActionOf<TM>
  | ResetAction
  | CommitAction<EN>
  | CommitBatchAction<EN>
  | PushActionOf<TM, EN>
  | RePushAction
  | CommitAndPushActionOf<TM, EN>
  | DeleteActionOf<TM, EN>
  | FollowActionOf<TM, EN>
  | FollowAllActionOf<TM, EN>
  | LoginActionOf<TM, UN>
  | LogoutActionOf<TM, UN>
  | PatchAction<EN>
  | PullActionOf<TM, EN>
  | PushAndCommitActionOf<TM, EN>
  | ResolveErrorAction
  | ResolveUnknownAction<EN>
  | SetSessionActionOf<TM, UN>
  | UnfollowAction<EN>
  | UnsetSessionAction
  | OnlineAction
  | OfflineAction
  | UseEntitiesActionOf<TM>;

export type GeneralAction =
  | AssignAction
  | ReplaceAction<Object>
  | ResetAction
  | CommitAction<string>
  | CommitBatchAction<string>
  | PushAction<string>
  | RePushAction
  | CommitAndPushAction<string>
  | DeleteAction<string>
  | FollowAction<string, Entity>
  | FollowAllAction<string, Entity>
  | LoginAction<string, Object>
  | LogoutAction<string>
  | PatchAction<string>
  | PullAction<string>
  | PushAndCommitAction<string>
  | ResolveErrorAction
  | ResolveUnknownAction<string>
  | SetSessionAction<string, Entity, Object>
  | UnfollowAction<string>
  | UnsetSessionAction
  | OnlineAction
  | OfflineAction
  | UseEntitiesAction<string>;
