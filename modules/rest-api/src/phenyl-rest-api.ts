import {
  AuthCommandMapOf,
  EntityClient,
  EveryNameOf,
  FunctionalGroup,
  GeneralRequestData,
  GeneralResponseData,
  GeneralTypeMap,
  Nullable,
  RequestDataWithTypeMapForResponse,
  RequestMethodName,
  ResponseDataWithTypeMap,
  RestApiHandler,
  SessionClient,
  VersionDiffPublisher,
  ResponseEntityMapOf,
  ErrorResponseData,
  GeneralRestApiHandler,
  GeneralFunctionalGroup,
  GeneralSessionClient,
  GeneralEntityClient,
  ServerErrorType
} from "@phenyl/interfaces";
import {
  PhenylRestApiDirectClient,
  assertValidRequestData,
  createServerError,
  markedServerErrorJSON,
  WriteResult
} from "@phenyl/utils";

import {
  CustomCommandDefinitionExecutor,
  CustomQueryDefinitionExecutor,
  DefinitionExecutor,
  EntityDefinitionExecutor,
  UserDefinitionExecutor
} from "./definition-executor";
import { createVersionDiff } from "./create-version-diff";

/** Methods that write nothing: their failures are "notApplied". */
const READ_ONLY_METHODS = new Set<string>([
  "find",
  "findOne",
  "get",
  "getByIds",
  "pull",
  "runCustomQuery"
]);

/**
 * The error response of a failed request, marked with `writeResult`
 * (`detail.writeResult`, ADR-0009). The payload is a marked copy in the wire
 * format (`markedServerErrorJSON`): the thrown error is not marked, so the
 * mark survives JSON whatever the error is (its own `toJSON`, a detail that
 * is not a plain object), and an error instance shared by several requests
 * carries no mark from one to another.
 */
function errorResponse(e: unknown, writeResult: WriteResult): ErrorResponseData {
  return {
    type: "error",
    payload: markedServerErrorJSON(e, writeResult) as ErrorResponseData["payload"]
  };
}

/** The error response of a request that failed before its execution. */
function notApplied(e: unknown): ErrorResponseData {
  return errorResponse(e, "notApplied");
}

/**
 * The error of a request whose `validate` threw `e`: "Validation Failed. "
 * and the message of `e`, of the type of `e` if it has one (BadRequest
 * otherwise), with its detail and stack. A new error: `e` is left as it is,
 * so that an instance thrown again is not prefixed twice.
 */
function validationFailed(e: unknown): Error {
  const thrown =
    e != null && typeof e === "object"
      ? (e as { message?: unknown; type?: unknown; detail?: unknown; stack?: unknown })
      : {};
  const message =
    typeof thrown.message === "string" ? thrown.message : String(e);
  const error = createServerError(
    `Validation Failed. ${message}`,
    typeof thrown.type === "string" ? (thrown.type as ServerErrorType) : "BadRequest"
  ) as Error & { detail?: unknown };
  if (thrown.detail) error.detail = thrown.detail;
  if (typeof thrown.stack === "string") error.stack = thrown.stack;
  return error;
}

type DefinitionExecutorMap = {
  user: { [key: string]: UserDefinitionExecutor };
  entity: { [key: string]: EntityDefinitionExecutor };
  customQuery: { [key: string]: CustomQueryDefinitionExecutor };
  customCommand: { [key: string]: CustomCommandDefinitionExecutor };
};

/**
 *
 */
export class PhenylRestApi<TM extends GeneralTypeMap = GeneralTypeMap>
  implements RestApiHandler<TM>, GeneralRestApiHandler {
  readonly entityClient: EntityClient<ResponseEntityMapOf<TM>>;
  readonly sessionClient: SessionClient<AuthCommandMapOf<TM>>;
  readonly versionDiffPublisher: Nullable<VersionDiffPublisher>;
  private readonly definitionExecutors: DefinitionExecutorMap;

  constructor(
    fg: FunctionalGroup<TM>,
    params: {
      entityClient: GeneralEntityClient;
      sessionClient?: GeneralSessionClient;
      versionDiffPublisher?: VersionDiffPublisher;
    }
  ) {
    this.entityClient = params.entityClient as EntityClient<
      ResponseEntityMapOf<TM>
    >;

    this.sessionClient =
      (params.sessionClient as SessionClient<AuthCommandMapOf<TM>>) ||
      this.entityClient.createSessionClient<AuthCommandMapOf<TM>>();

    this.versionDiffPublisher = params.versionDiffPublisher;

    this.definitionExecutors = this.createDefinitionExecutors(fg);
  }

  get client(): EntityClient<ResponseEntityMapOf<TM>> {
    return this.entityClient;
  }

  /**
   * A failed request is answered with an error marked with what the server
   * knows about its writes (`detail.writeResult`, ADR-0009):
   *
   * - "notApplied": a failure before the execution (request validation,
   *   session, unknown name, authorize, normalize, validate), a failure of
   *   a read-only method, and a failure of the execution that wrote
   *   nothing: `wrapExecution` failed without invoking the own execution,
   *   or, for a push / delete, every invocation of it was a push / delete
   *   that failed marked "notApplied" (e.g. by `PhenylEntityClient#push`,
   *   which marks a push rolled back), whatever `wrapExecution` then threw
   *   (see `DefinitionExecutor#run`).
   * - "unknown": any other failure of the execution of a write, including
   *   a failure of `wrapExecution` after the execution, and an error marked
   *   "unknown". A failed push / delete is answered once every invocation
   *   of the own execution has settled; another method is answered at once.
   *
   * The payload is a marked copy of the error (`markedServerErrorJSON`); a
   * direct client throws a marked copy of the thrown error, of its class
   * (`errorOfResponsePayload`).
   * The error type is unchanged. A VersionDiff publisher failure (after the
   * execution) does not fail the request: it is logged.
   */
  // @ts-ignore
  public async handleRequestData<
    MN extends RequestMethodName,
    N extends EveryNameOf<TM, MN>
  >(
    reqData: RequestDataWithTypeMapForResponse<TM, MN, N>
  ): Promise<ResponseDataWithTypeMap<TM, MN, N> | ErrorResponseData> {
    // TODO: use HandlerRequest Type instead of Promise
    let executor: DefinitionExecutor;
    let session: any;
    let normalizedReqData: GeneralRequestData;
    try {
      assertValidRequestData(reqData);
      session = await this.sessionClient.get(reqData.sessionId!);
      executor = this.getExecutor(reqData.method, this.extractName(reqData));
      const isAccessible = await executor.authorize(reqData, session);
      if (!isAccessible) {
        return notApplied(
          createServerError("Authorization Required.", "Unauthorized")
        );
      }
      normalizedReqData = await executor.normalize(reqData, session);

      try {
        await executor.validate(normalizedReqData, session);
      } catch (validationError: unknown) {
        return notApplied(validationFailed(validationError));
      }
    } catch (e: any) {
      return notApplied(e);
    }

    const result = await executor.run(normalizedReqData, session);
    if (!result.ok) {
      return errorResponse(
        result.error,
        READ_ONLY_METHODS.has(normalizedReqData.method)
          ? "notApplied"
          : result.writeResult
      );
    }
    const { resData } = result;

    this.publishVersionDiff(normalizedReqData, resData);
    return resData as ResponseDataWithTypeMap<TM, MN, N>;
  }

  /**
   *
   */
  public createDirectClient(): PhenylRestApiDirectClient<TM> {
    return new PhenylRestApiDirectClient<TM>(this);
  }

  private getExecutor(
    methodName: RequestMethodName,
    name: string
  ): DefinitionExecutor {
    if (methodName === "login" || methodName === "logout") {
      if (this.definitionExecutors.user[name]) {
        return this.definitionExecutors.user[name];
      }
      throw createServerError(
        `No user entity name found: "${name}"`,
        "NotFound"
      );
    }
    if (methodName === "runCustomQuery") {
      if (this.definitionExecutors.customQuery[name]) {
        return this.definitionExecutors.customQuery[name];
      }
      throw createServerError(
        `No user custom query name found: "${name}"`,
        "NotFound"
      );
    }
    if (methodName === "runCustomCommand") {
      if (this.definitionExecutors.customCommand[name]) {
        return this.definitionExecutors.customCommand[name];
      }
      throw createServerError(
        `No user custom command name found: "${name}"`,
        "NotFound"
      );
    }

    if (this.definitionExecutors.entity[name]) {
      return this.definitionExecutors.entity[name];
    }
    if (this.definitionExecutors.user[name]) {
      return this.definitionExecutors.user[name];
    }
    throw createServerError(`No entity name found: "${name}"`, "NotFound");
  }

  /**
   * Publish entity version diffs. Called after the request was executed
   * (and so applied): a failure of the publisher (a throw, or a returned
   * promise that rejects) must not fail the request, since the client
   * would not know that it was applied. It is logged.
   */
  private publishVersionDiff(
    reqData: GeneralRequestData,
    resData: GeneralResponseData
  ) {
    if (this.versionDiffPublisher == null) return;
    const logFailure = (e: unknown) => {
      // eslint-disable-next-line no-console
      console.error("PhenylRestApi: publishing a VersionDiff failed.", e);
    };
    try {
      const versionDiffs = createVersionDiff(reqData, resData);

      for (const versionDiff of versionDiffs) {
        const published: unknown = this.versionDiffPublisher.publishVersionDiff(
          versionDiff
        );
        if (
          published != null &&
          typeof (published as { then?: unknown }).then === "function"
        ) {
          (published as Promise<unknown>).then(undefined, logFailure);
        }
      }
    } catch (e: unknown) {
      logFailure(e);
    }
  }

  private extractName(
    reqData: GeneralRequestData
  ): EveryNameOf<TM, RequestMethodName> {
    if (reqData.method === "runCustomQuery") return reqData.payload.name;
    if (reqData.method === "runCustomCommand") return reqData.payload.name;
    return reqData.payload.entityName;
  }

  private createDefinitionExecutors(
    fg: GeneralFunctionalGroup
  ): DefinitionExecutorMap {
    const user = fg.users
      ? Object.entries(fg.users).reduce(
          (acc, [name, def]) => ({
            ...acc,
            [name]: new UserDefinitionExecutor(
              def,
              this.entityClient,
              this.sessionClient
            )
          }),
          {}
        )
      : {};
    const entity = fg.nonUsers
      ? Object.entries(fg.nonUsers).reduce(
          (acc, [name, def]) => ({
            ...acc,
            [name]: new EntityDefinitionExecutor(def, this.entityClient)
          }),
          {}
        )
      : {};
    const customQuery = fg.customQueries
      ? Object.entries(fg.customQueries).reduce(
          (acc, [name, def]) => ({
            ...acc,
            [name]: new CustomQueryDefinitionExecutor(def, this.entityClient)
          }),
          {}
        )
      : {};
    const customCommand = fg.customCommands
      ? Object.entries(fg.customCommands).reduce(
          (acc, [name, def]) => ({
            ...acc,
            [name]: new CustomCommandDefinitionExecutor(def, this.entityClient)
          }),
          {}
        )
      : {};
    return { user, entity, customQuery, customCommand };
  }
}
