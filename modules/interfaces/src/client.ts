import {
  CustomCommand,
  DeleteCommand,
  IdUpdateCommand,
  LoginCommand,
  LogoutCommand,
  MultiInsertCommand,
  MultiUpdateCommand,
  PushCommand,
  SingleInsertCommand,
  GeneralSingleInsertCommand,
  GeneralMultiInsertCommand,
  GeneralIdUpdateCommand,
  GeneralMultiUpdateCommand,
  GeneralPushCommand,
  GeneralDeleteCommand,
  GeneralCustomCommand,
  GeneralLoginCommand,
  GeneralLogoutCommand,
} from "./command.js";
import {
  CustomCommandResult,
  DeleteCommandResult,
  GetCommandResult,
  IdUpdateCommandResult,
  LoginCommandResult,
  LogoutCommandResult,
  MultiInsertCommandResult,
  MultiUpdateCommandResult,
  MultiValuesCommandResult,
  PushCommandResult,
  SingleInsertCommandResult,
  GeneralSingleInsertCommandResult,
  GeneralMultiInsertCommandResult,
  GeneralGetCommandResult,
  GeneralMultiValuesCommandResult,
  GeneralIdUpdateCommandResult,
  GeneralPushCommandResult,
  GeneralDeleteCommandResult,
  GeneralCustomCommandResult,
  GeneralLogoutCommandResult,
  GeneralLoginCommandResult,
} from "./command-result.js";
import {
  CustomQuery,
  IdQuery,
  IdsQuery,
  PullQuery,
  WhereQuery,
  GeneralWhereQuery,
  GeneralIdsQuery,
  GeneralIdQuery,
  GeneralPullQuery,
  GeneralCustomQuery,
} from "./query.js";
import {
  CustomQueryResult,
  PullQueryResult,
  QueryResult,
  SingleQueryResult,
  GeneralQueryResult,
  GeneralSingleQueryResult,
  GeneralPullQueryResult,
  GeneralCustomQueryResult,
} from "./query-result.js";

import { Key } from "./utils.js";
import { KvsClient } from "./kvs-client.js";
import { PreEntity } from "./entity.js";
import { RestApiHandler, GeneralRestApiHandler } from "./rest-api-handler.js";
import { DbClient, GeneralDbClient } from "./db-client.js";
import {
  GeneralEntityRestInfoMap,
  ResponseEntity,
  RequestEntity,
  GeneralEntityMap,
  EntityRestInfoMapOf,
  ResponseEntityMapOf,
  EntityExtraParams,
  EntityExtraResult,
} from "./entity-rest-info-map.js";
import {
  GeneralAuthCommandMap,
  AuthCredentials,
  ResponseAuthUser,
  AuthSessions,
  AuthCommandMapOf,
  AllSessions,
} from "./auth-command-map.js";
import {
  GeneralCustomMap,
  CustomQueryParams,
  CustomQueryResultValue,
  CustomCommandParams,
  CustomCommandResultValue,
  CustomQueryMapOf,
  CustomCommandMapOf,
  CustomQueryExtraParams,
  CustomQueryExtraResult,
  CustomCommandExtraParams,
  CustomCommandExtraResult,
} from "./custom-map.js";
import { GeneralTypeMap } from "./type-map.js";

/**
 * A common interface for client-side and server-side client to access to entities.
 */
export interface BaseEntityClient {
  find(
    query: GeneralWhereQuery,
    sessionId?: string | null
  ): Promise<GeneralQueryResult>;
  findOne(
    query: GeneralWhereQuery,
    sessionId?: string | null
  ): Promise<GeneralSingleQueryResult>;
  get(
    query: GeneralIdQuery,
    sessionId?: string | null
  ): Promise<GeneralSingleQueryResult>;
  getByIds(
    query: GeneralIdsQuery,
    sessionId?: string | null
  ): Promise<GeneralQueryResult>;
  pull(
    query: GeneralPullQuery,
    sessionId?: string | null
  ): Promise<GeneralPullQueryResult>;
  insertOne(
    command: GeneralSingleInsertCommand,
    sessionId?: string | null
  ): Promise<GeneralSingleInsertCommandResult>;
  insertMulti(
    command: GeneralMultiInsertCommand,
    sessionId?: string | null
  ): Promise<GeneralMultiInsertCommandResult>;
  insertAndGet(
    command: GeneralSingleInsertCommand,
    sessionId?: string | null
  ): Promise<GeneralGetCommandResult>;
  insertAndGetMulti(
    command: GeneralMultiInsertCommand,
    sessionId?: string | null
  ): Promise<GeneralMultiValuesCommandResult>;
  updateById(
    command: GeneralIdUpdateCommand,
    sessionId?: string | null
  ): Promise<GeneralIdUpdateCommandResult>;
  updateMulti(
    command: GeneralMultiUpdateCommand,
    sessionId?: string | null
  ): Promise<MultiUpdateCommandResult>;
  updateAndGet(
    command: GeneralIdUpdateCommand,
    sessionId?: string | null
  ): Promise<GeneralGetCommandResult>;
  updateAndFetch(
    command: GeneralMultiUpdateCommand,
    sessionId?: string | null
  ): Promise<GeneralMultiValuesCommandResult>;
  push(
    command: GeneralPushCommand,
    sessionId?: string | null
  ): Promise<GeneralPushCommandResult>;
  delete(
    command: GeneralDeleteCommand,
    sessionId?: string | null
  ): Promise<GeneralDeleteCommandResult>;
}

/**
 * A client-side client to access to entities via RestApi.
 *
 * See `RestApiEntityClient` for details.
 * When you need to pass `EntityRestInfoMap`, use `RestApiEntityClient` instead.
 */
export interface GeneralRestApiEntityClient extends BaseEntityClient {}

/**
 * A client-side client to access to entities via RestApi.
 *
 * Unlike `EntityClient`, it accesses to rest api while `EntityClient` accesses to database.
 *
 * When you need to pass `RM`(`EntityRestInfoMap`), use `GeneralRestApiEntityClient` instead.
 */
export interface RestApiEntityClient<
  RM extends GeneralEntityRestInfoMap,
> extends GeneralRestApiEntityClient {
  find<EN extends Key<RM>>(
    query: WhereQuery<EN, EntityExtraParams<RM, EN, "find">>,
    sessionId?: string | null
  ): Promise<
    QueryResult<ResponseEntity<RM, EN>, EntityExtraResult<RM, EN, "find">>
  >;
  findOne<EN extends Key<RM>>(
    query: WhereQuery<EN, EntityExtraParams<RM, EN, "findOne">>,
    sessionId?: string | null
  ): Promise<
    SingleQueryResult<
      ResponseEntity<RM, EN>,
      EntityExtraResult<RM, EN, "findOne">
    >
  >;
  get<EN extends Key<RM>>(
    query: IdQuery<EN, EntityExtraParams<RM, EN, "get">>,
    sessionId?: string | null
  ): Promise<
    SingleQueryResult<ResponseEntity<RM, EN>, EntityExtraResult<RM, EN, "get">>
  >;
  getByIds<EN extends Key<RM>>(
    query: IdsQuery<EN, EntityExtraParams<RM, EN, "getByIds">>,
    sessionId?: string | null
  ): Promise<
    QueryResult<ResponseEntity<RM, EN>, EntityExtraResult<RM, EN, "getByIds">>
  >;
  pull<EN extends Key<RM>>(
    query: PullQuery<EN, EntityExtraParams<RM, EN, "pull">>,
    sessionId?: string | null
  ): Promise<
    PullQueryResult<ResponseEntity<RM, EN>, EntityExtraResult<RM, EN, "pull">>
  >;
  insertOne<EN extends Key<RM>>(
    command: SingleInsertCommand<
      EN,
      PreEntity<RequestEntity<RM, EN>>,
      EntityExtraParams<RM, EN, "insertOne">
    >,
    sessionId?: string | null
  ): Promise<SingleInsertCommandResult<EntityExtraResult<RM, EN, "insertOne">>>;
  insertMulti<EN extends Key<RM>>(
    command: MultiInsertCommand<
      EN,
      PreEntity<RequestEntity<RM, EN>>,
      EntityExtraParams<RM, EN, "insertMulti">
    >,
    sessionId?: string | null
  ): Promise<
    MultiInsertCommandResult<EntityExtraResult<RM, EN, "insertMulti">>
  >;
  insertAndGet<EN extends Key<RM>>(
    command: SingleInsertCommand<
      EN,
      PreEntity<RequestEntity<RM, EN>>,
      EntityExtraParams<RM, EN, "insertAndGet">
    >,
    sessionId?: string | null
  ): Promise<
    GetCommandResult<
      ResponseEntity<RM, EN>,
      EntityExtraResult<RM, EN, "insertAndGet">
    >
  >;
  insertAndGetMulti<EN extends Key<RM>>(
    command: MultiInsertCommand<
      EN,
      PreEntity<RequestEntity<RM, EN>>,
      EntityExtraParams<RM, EN, "insertAndGetMulti">
    >,
    sessionId?: string | null
  ): Promise<
    MultiValuesCommandResult<
      ResponseEntity<RM, EN>,
      EntityExtraResult<RM, EN, "insertAndGetMulti">
    >
  >;
  updateById<EN extends Key<RM>>(
    command: IdUpdateCommand<EN, EntityExtraParams<RM, EN, "updateById">>,
    sessionId?: string | null
  ): Promise<IdUpdateCommandResult<EntityExtraResult<RM, EN, "updateById">>>;
  updateMulti<EN extends Key<RM>>(
    command: MultiUpdateCommand<EN, EntityExtraParams<RM, EN, "updateMulti">>,
    sessionId?: string | null
  ): Promise<
    MultiUpdateCommandResult<EntityExtraResult<RM, EN, "updateMulti">>
  >;
  updateAndGet<EN extends Key<RM>>(
    command: IdUpdateCommand<EN, EntityExtraParams<RM, EN, "updateAndGet">>,
    sessionId?: string | null
  ): Promise<
    GetCommandResult<
      ResponseEntity<RM, EN>,
      EntityExtraResult<RM, EN, "updateAndGet">
    >
  >;
  updateAndFetch<EN extends Key<RM>>(
    command: MultiUpdateCommand<
      EN,
      EntityExtraParams<RM, EN, "updateAndFetch">
    >,
    sessionId?: string | null
  ): Promise<
    MultiValuesCommandResult<
      ResponseEntity<RM, EN>,
      EntityExtraResult<RM, EN, "updateAndFetch">
    >
  >;
  push<EN extends Key<RM>>(
    command: PushCommand<EN, EntityExtraParams<RM, EN, "push">>,
    sessionId?: string | null
  ): Promise<
    PushCommandResult<ResponseEntity<RM, EN>, EntityExtraResult<RM, EN, "push">>
  >;
  delete<EN extends Key<RM>>(
    command: DeleteCommand<EN, EntityExtraParams<RM, EN, "delete">>,
    sessionId?: string | null
  ): Promise<DeleteCommandResult<EntityExtraResult<RM, EN, "delete">>>;
}

/**
 * A server-side client to access to entities via DbClient.
 * See `EntityClient` for details.
 * When you need to pass `EntityMap`, use `EntityClient` instead.
 */
export interface GeneralEntityClient extends BaseEntityClient {
  getDbClient(): GeneralDbClient;
  createSessionClient(): GeneralSessionClient;
  createSessionClient<AM extends GeneralAuthCommandMap>(): SessionClient<AM>;
}

/**
 * A server-side client to access to entities via DbClient.
 * It does the following roles.
 *
 * 1. Git-like state management (push/pull, versioning etc...)
 * 2. Transaction management (committing order, lock etc...)
 *
 * `EntityClient` is independent of the type of given `DbClient` (memory, mongo and so on.)
 *
 * When you don't need to pass `M`(`GeneralEntityMap`), use `GeneralEntityClient` instead.
 */
export interface EntityClient<
  M extends GeneralEntityMap,
> extends GeneralEntityClient {
  getDbClient(): DbClient<M>;
  find<EN extends Key<M>>(
    query: WhereQuery<EN>,
    sessionId?: string | null
  ): Promise<QueryResult<M[EN]>>;
  findOne<EN extends Key<M>>(
    query: WhereQuery<EN>,
    sessionId?: string | null
  ): Promise<SingleQueryResult<M[EN]>>;
  get<EN extends Key<M>>(
    query: IdQuery<EN>,
    sessionId?: string | null
  ): Promise<SingleQueryResult<M[EN]>>;
  getByIds<EN extends Key<M>>(
    query: IdsQuery<EN>,
    sessionId?: string | null
  ): Promise<QueryResult<M[EN]>>;
  pull<EN extends Key<M>>(
    query: PullQuery<EN>,
    sessionId?: string | null
  ): Promise<PullQueryResult<M[EN]>>;
  insertOne<EN extends Key<M>>(
    command: SingleInsertCommand<EN, PreEntity<M[EN]>>,
    sessionId?: string | null
  ): Promise<SingleInsertCommandResult>;
  insertMulti<EN extends Key<M>>(
    command: MultiInsertCommand<EN, PreEntity<M[EN]>>,
    sessionId?: string | null
  ): Promise<MultiInsertCommandResult>;
  insertAndGet<EN extends Key<M>>(
    command: SingleInsertCommand<EN, PreEntity<M[EN]>>,
    sessionId?: string | null
  ): Promise<GetCommandResult<M[EN]>>;
  insertAndGetMulti<EN extends Key<M>>(
    command: MultiInsertCommand<EN, PreEntity<M[EN]>>,
    sessionId?: string | null
  ): Promise<MultiValuesCommandResult<M[EN]>>;
  updateById<EN extends Key<M>>(
    command: IdUpdateCommand<EN>,
    sessionId?: string | null
  ): Promise<IdUpdateCommandResult>;
  updateMulti<EN extends Key<M>>(
    command: MultiUpdateCommand<EN>,
    sessionId?: string | null
  ): Promise<MultiUpdateCommandResult>;
  updateAndGet<EN extends Key<M>>(
    command: IdUpdateCommand<EN>,
    sessionId?: string | null
  ): Promise<GetCommandResult<M[EN]>>;
  updateAndFetch<EN extends Key<M>>(
    command: MultiUpdateCommand<EN>,
    sessionId?: string | null
  ): Promise<MultiValuesCommandResult<M[EN]>>;
  push<EN extends Key<M>>(
    command: PushCommand<EN>,
    sessionId?: string | null
  ): Promise<PushCommandResult<M[EN]>>;
  delete<EN extends Key<M>>(
    command: DeleteCommand<EN>,
    sessionId?: string | null
  ): Promise<DeleteCommandResult>;
}

export type EntityTransactionOptions = {
  /**
   * No attempt starts later than this many milliseconds after the first
   * one. Default 10,000; 0 for a single attempt.
   */
  maxRetryTimeMsec?: number;
};

export type ReleasePushLocksCommand<EN extends string> = {
  entityName: EN;
  /**
   * Locks taken later than this are left: their pushes may be running. At
   * least 1,000; 60,000 by default.
   */
  olderThanMsec?: number;
};

export type ReleasePushLocksResult = {
  /** The ids of the entities whose lock was removed. */
  released: string[];
  /**
   * The entities that are still locked, since their lock is not old enough,
   * and when to call again (in milliseconds from now) to remove it.
   */
  skipped: { id: string; retryAfterMsec: number }[];
};

/**
 * An `EntityClient` that can run reads and writes over several entities as
 * one transaction (ADR-0021), e.g. in a custom command.
 *
 * Not to be confused with `client.transaction` of `@phenylene/sync-client`,
 * which batches commits on the client.
 */
export interface TransactionalEntityClient<
  M extends GeneralEntityMap,
> extends EntityClient<M> {
  /**
   * Runs `fn`, whose reads and writes through `tx` are applied all together
   * when it resolves, or not at all when it rejects.
   *
   * `fn` may run several times (a write conflict): it must have no side
   * effect other than through `tx`. Calls of `tx` must be awaited one after
   * another.
   */
  transaction<R>(
    fn: (tx: EntityClient<M>) => Promise<R>,
    options?: EntityTransactionOptions
  ): Promise<R>;
  /**
   * Runs `fn`, and everything it starts, outside of any running transaction,
   * where this client is not refused inside the callback of `transaction`.
   */
  outsideTransaction<R>(fn: () => R): R;
  /**
   * Removes the push locks that crashed servers of 4.x left behind. Once, when
   * no server of 4.x is running any more (see `docs/migration.md`).
   */
  releasePushLocks<EN extends Key<M>>(
    command: ReleasePushLocksCommand<EN>
  ): Promise<ReleasePushLocksResult>;
}

/**
 * A client-side client to access to custom queries/commands via RestApi.
 *
 * When you need to pass `CustomQueryMap` and `CustomCommandMap`, use `CustomClient`.
 */
export interface GeneralCustomClient {
  runCustomQuery(
    query: GeneralCustomQuery,
    sessionId?: string | null
  ): Promise<GeneralCustomQueryResult>;
  runCustomCommand(
    command: GeneralCustomCommand,
    sessionId?: string | null
  ): Promise<GeneralCustomCommandResult>;
}

/**
 * A client-side client to access to custom queries/commands via RestApi.
 *
 * When you don't need to pass `GeneralCustomMap`, use `GeneralCustomClient`.
 */
export interface CustomClient<
  QM extends GeneralCustomMap,
  CM extends GeneralCustomMap,
> extends GeneralCustomClient {
  runCustomQuery<QN extends Key<QM>>(
    query: CustomQuery<
      QN,
      CustomQueryParams<QM, QN>,
      CustomQueryExtraParams<QM, QN>
    >,
    sessionId?: string | null
  ): Promise<
    CustomQueryResult<
      CustomQueryResultValue<QM, QN>,
      CustomQueryExtraResult<QM, QN>
    >
  >;
  runCustomCommand<CN extends Key<CM>>(
    command: CustomCommand<
      CN,
      CustomCommandParams<CM, CN>,
      CustomCommandExtraParams<CM, CN>
    >,
    sessionId?: string | null
  ): Promise<
    CustomCommandResult<
      CustomCommandResultValue<CM, CN>,
      CustomCommandExtraResult<CM, CN>
    >
  >;
}

/**
 * A client-side client to authenticate via RestApi.
 *
 * When you need to pass `EntityRestInfoMap` and `AuthCommandMap`, use `AuthClient` instead.
 */
export interface GeneralAuthClient {
  login(
    command: GeneralLoginCommand,
    sessionId?: string | null
  ): Promise<GeneralLoginCommandResult>;
  logout(
    command: GeneralLogoutCommand,
    sessionId?: string | null
  ): Promise<GeneralLogoutCommandResult>;
}

/**
 * A client-side client to authenticate via RestApi.
 *
 * When you don't need to pass `RM`(`GeneralEntityRestInfoMap`) or `AM`(`GeneralAuthCommandMap`}), use `GeneralAuthClient` instead.
 */
export interface AuthClient<
  RM extends GeneralEntityRestInfoMap,
  AM extends GeneralAuthCommandMap,
> {
  login<UN extends Key<RM> & Key<AM>>(
    command: LoginCommand<
      UN,
      AuthCredentials<AM, UN>,
      EntityExtraParams<RM, UN, "login">
    >,
    sessionId?: string | null
  ): Promise<
    LoginCommandResult<
      UN,
      ResponseAuthUser<AM, UN, RM>,
      AuthSessions<AM, UN>,
      EntityExtraResult<RM, UN, "login">
    >
  >;
  logout<UN extends Key<RM> & Key<AM>>(
    command: LogoutCommand<UN, EntityExtraParams<RM, UN, "logout">>,
    sessionId?: string | null
  ): Promise<LogoutCommandResult<EntityExtraResult<RM, UN, "logout">>>;
}

/**
 * A client-side client to access to entities and custom queries/commands and to authenticate via RestApi.
 *
 * When you don't need to pass GeneralTypeMap, use `GeneralRestApiClient` instead.
 */
export type RestApiClient<TM extends GeneralTypeMap> = RestApiEntityClient<
  EntityRestInfoMapOf<TM>
> &
  CustomClient<CustomQueryMapOf<TM>, CustomCommandMapOf<TM>> &
  AuthClient<EntityRestInfoMapOf<TM>, AuthCommandMapOf<TM>> &
  RestApiHandler<TM>;

/**
 * A client-side client to access to entities and custom queries/commands and to authenticate via RestApi.
 *
 * When you need to pass `TypeMap`, use `RestApiClient` instead.
 */
export type GeneralRestApiClient = GeneralRestApiEntityClient &
  GeneralCustomClient &
  GeneralAuthClient &
  GeneralRestApiHandler;

/**
 * A server-side client to access to session.
 * When you don't need to pass `AM`(`AuthCommandMap`), use `GeneralSessionClient` instead.
 */
export type SessionClient<AM extends GeneralAuthCommandMap> = KvsClient<
  AllSessions<AM>
>;

/**
 * A server-side client to access to session.
 * When you need to pass `AuthCommandMap`, use `SessionClient` instead.
 */
export type GeneralSessionClient = SessionClient<GeneralAuthCommandMap>;

/**
 * A set of server-side clients.
 *
 * 1. `EntityClient` to access to entities via DbClient.
 * 2. `SessionClient` to access to session.
 *
 * When you need to pass `TypeMap`, use `PhenylClients` instead.
 */
export interface GeneralPhenylClients {
  entityClient: GeneralEntityClient;
  sessionClient: GeneralSessionClient;
}

/**
 * A set of server-side clients.
 * 1. `EntityClient` to access to entities via DbClient.
 * 2. `SessionClient` to access to session.
 *
 * When you don't need to pass `TM`(`GeneralTypeMap`), use `GeneralPhenylClients` instead.
 */
export interface PhenylClients<
  TM extends GeneralTypeMap,
> extends GeneralPhenylClients {
  entityClient: EntityClient<ResponseEntityMapOf<TM>>;
  sessionClient: SessionClient<AuthCommandMapOf<TM>>;
}

/**
 * `PhenylClients` whose `entityClient` supports transactions.
 */
export interface TransactionalPhenylClients<
  TM extends GeneralTypeMap,
> extends PhenylClients<TM> {
  entityClient: TransactionalEntityClient<ResponseEntityMapOf<TM>>;
}
