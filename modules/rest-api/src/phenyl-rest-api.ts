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
  VersionDiff,
  VersionDiffPublisher,
  ResponseEntityMapOf,
  ErrorResponseData,
  GeneralRestApiHandler,
  GeneralFunctionalGroup,
  GeneralSessionClient,
  GeneralEntityClient,
  ServerErrorType,
} from "@phenylene/interfaces";
import {
  PhenylRestApiDirectClient,
  assertValidRequestData,
  createServerError,
  markedServerErrorJSON,
  WriteResult,
} from "@phenylene/utils";

import {
  CustomCommandDefinitionExecutor,
  CustomQueryDefinitionExecutor,
  DefinitionExecutor,
  EntityDefinitionExecutor,
  UserDefinitionExecutor,
} from "./definition-executor.js";
import { createVersionDiff } from "./create-version-diff.js";

/** Methods that write nothing: their failures are "notApplied". */
const READ_ONLY_METHODS = new Set<string>([
  "find",
  "findOne",
  "get",
  "getByIds",
  "pull",
  "runCustomQuery",
]);

/**
 * The error response of a failed request, marked with `writeResult`
 * (`detail.writeResult`, ADR-0009). The payload is a marked copy in the wire
 * format (`markedServerErrorJSON`): the thrown error is not marked, so the
 * mark survives JSON whatever the error is (its own `toJSON`, a detail that
 * is not a plain object), and an error instance shared by several requests
 * carries no mark from one to another.
 */
function errorResponse(
  e: unknown,
  writeResult: WriteResult
): ErrorResponseData {
  return {
    type: "error",
    payload: markedServerErrorJSON(
      e,
      writeResult
    ) as ErrorResponseData["payload"],
  };
}

/** The error response of a request that failed before its execution. */
function notApplied(e: unknown): ErrorResponseData {
  return errorResponse(e, "notApplied");
}

/**
 * The error of a request whose `validate` threw `e`: "Validation Failed. "
 * and the message of `e` (`String(message)`; `String(e)` if `e` has none),
 * of the type of `e` if it has one (BadRequest otherwise), with its detail
 * and stack.
 *
 * An Error `e` is answered as an object whose prototype is `e`, with the
 * own properties of `e`, and the prefixed message, the type and the stack as
 * own properties: it keeps the
 * class of `e` (instanceof through the direct client), its properties and
 * its own `toJSON`, like an error thrown from authorize or execute, while `e`
 * is left as it is, so that an instance thrown again is not prefixed twice.
 * Anything else is answered as a new error.
 */
function validationFailed(e: unknown): Error {
  const thrown =
    e != null && typeof e === "object"
      ? (e as {
          message?: unknown;
          type?: unknown;
          detail?: unknown;
          stack?: unknown;
        })
      : {};
  const message = `Validation Failed. ${
    readSafely(() => thrown.message) != null
      ? String(readSafely(() => thrown.message))
      : String(e)
  }`;
  const type = readSafely(() => thrown.type);
  const errorType =
    typeof type === "string" ? (type as ServerErrorType) : "BadRequest";
  const stack = readSafely(() => thrown.stack);
  if (e instanceof Error) {
    const error = Object.create(e) as Error;
    // Own properties of `e` (`code`, ...) stay own, for a toJSON or a caller
    // that enumerates them.
    for (const key of Reflect.ownKeys(e)) {
      if (key === "message" || key === "stack") continue;
      const descriptor = Object.getOwnPropertyDescriptor(e, key);
      if (descriptor == null) continue;
      // Writable, so that `createServerError` can set `ok` / `at` / `detail`
      // even when `e` was frozen or defines them read-only.
      Object.defineProperty(
        error,
        key,
        "value" in descriptor
          ? { ...descriptor, writable: true, configurable: true }
          : { ...descriptor, configurable: true }
      );
    }
    const define = (key: string, value: unknown) =>
      Object.defineProperty(error, key, {
        value,
        writable: true,
        configurable: true,
        enumerable: false,
      });
    define("message", message);
    // On V8, `stack` is an own accessor of `e` whose getter does not work on
    // another object: copy its value.
    define("stack", typeof stack === "string" ? stack : undefined);
    define("type", errorType);
    // Own data properties shadow accessors of `e`'s class (e.g. a getter-only
    // `detail`) that `createServerError` would otherwise fail to assign.
    for (const key of ["ok", "at", "detail"]) {
      const own = Object.getOwnPropertyDescriptor(error, key);
      if (own == null || !("value" in own)) {
        define(
          key,
          readSafely(() => (error as any)[key])
        );
      }
    }
    try {
      return createServerError(error);
    } catch {
      // Anything else unusual about `e`: answer with a fresh error as before.
    }
  }
  const error = createServerError(message, errorType) as Error & {
    detail?: unknown;
  };
  const detail = readSafely(() => thrown.detail);
  if (detail) error.detail = detail;
  if (typeof stack === "string") error.stack = stack;
  return error;
}

/** `read()`, or undefined if it throws (a getter of a host object). */
function readSafely(read: () => unknown): unknown {
  try {
    return read();
  } catch {
    return undefined;
  }
}

/** An executor for each definition of `definitions` (none if undefined). */
function mapDefinitions<D, E>(
  definitions: { [name: string]: D } | undefined,
  createExecutor: (definition: D) => E
): { [name: string]: E } {
  const executors: { [name: string]: E } = {};
  for (const [name, definition] of Object.entries(definitions ?? {})) {
    executors[name] = createExecutor(definition);
  }
  return executors;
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
  implements RestApiHandler<TM>, GeneralRestApiHandler
{
  readonly entityClient: EntityClient<ResponseEntityMapOf<TM>>;
  readonly sessionClient: SessionClient<AuthCommandMapOf<TM>>;
  readonly versionDiffPublisher: Nullable<VersionDiffPublisher>;
  /**
   * Whether push results report `appliedOperationIds` /
   * `duplicateOperationIds` (ADR-0012). Default true. False ("record"
   * mode): pushes with `operationIds` are still recorded and deduplicated,
   * but the ids are removed from the response, so clients get no proof of
   * deduplication and never resend a push of unknown result. Use it while
   * nodes that do not deduplicate may answer (a rolling deploy from a
   * version before ADR-0012, or a rollback to one): a resend that reaches
   * such a node is applied twice. See docs/migration.md.
   */
  readonly respondWithOperationIds: boolean;
  private readonly definitionExecutors: DefinitionExecutorMap;

  constructor(
    fg: FunctionalGroup<TM>,
    params: {
      entityClient: GeneralEntityClient;
      sessionClient?: GeneralSessionClient;
      versionDiffPublisher?: VersionDiffPublisher;
      /** See `PhenylRestApi#respondWithOperationIds`. Default true. */
      respondWithOperationIds?: boolean;
    }
  ) {
    this.entityClient = params.entityClient as EntityClient<
      ResponseEntityMapOf<TM>
    >;

    this.sessionClient =
      (params.sessionClient as SessionClient<AuthCommandMapOf<TM>>) ||
      this.entityClient.createSessionClient<AuthCommandMapOf<TM>>();

    this.versionDiffPublisher = params.versionDiffPublisher;
    this.respondWithOperationIds = params.respondWithOperationIds ?? true;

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
  public async handleRequestData<
    MN extends RequestMethodName,
    N extends EveryNameOf<TM, MN>,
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

    // The VersionDiff is computed with the ids (a fully deduplicated push
    // publishes none) before they are removed.
    this.publishVersionDiff(normalizedReqData, resData);
    if (!this.respondWithOperationIds) {
      return withoutOperationIds(resData) as ResponseDataWithTypeMap<TM, MN, N>;
    }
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
      const name = this.extractName(reqData);
      // The operation of a user entity's request may set the password, which
      // the user definition handles in `wrapExecution` (after this operation
      // was taken): its VersionDiffs are published without it, and
      // subscribers pull the operations instead.
      const isUserEntity =
        this.definitionExecutors.entity[name] == null &&
        this.definitionExecutors.user[name] != null;
      const versionDiffs = createVersionDiff(reqData, resData).map(
        (versionDiff) => {
          if (!isUserEntity || !("operation" in versionDiff)) {
            return versionDiff;
          }
          const withoutOperation = { ...versionDiff } as VersionDiff & {
            operation?: unknown;
          };
          delete withoutOperation.operation;
          return withoutOperation;
        }
      );

      for (const versionDiff of versionDiffs) {
        const published: unknown =
          this.versionDiffPublisher.publishVersionDiff(versionDiff);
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
    const { entityClient, sessionClient } = this;
    return {
      user: mapDefinitions(
        fg.users,
        (def) => new UserDefinitionExecutor(def, entityClient, sessionClient)
      ),
      entity: mapDefinitions(
        fg.nonUsers,
        (def) => new EntityDefinitionExecutor(def, entityClient)
      ),
      customQuery: mapDefinitions(
        fg.customQueries,
        (def) => new CustomQueryDefinitionExecutor(def, entityClient)
      ),
      customCommand: mapDefinitions(
        fg.customCommands,
        (def) => new CustomCommandDefinitionExecutor(def, entityClient)
      ),
    };
  }
}

/**
 * `resData` without the ids of a push result (`respondWithOperationIds`:
 * false). Any other response is returned as is.
 */
function withoutOperationIds(
  resData: GeneralResponseData
): GeneralResponseData {
  if (resData.type !== "push") return resData;
  const payload = resData.payload as Record<string, unknown> | null;
  if (
    payload == null ||
    typeof payload !== "object" ||
    !("appliedOperationIds" in payload || "duplicateOperationIds" in payload)
  ) {
    return resData;
  }
  const rest = { ...payload };
  delete rest.appliedOperationIds;
  delete rest.duplicateOperationIds;
  return { ...resData, payload: rest } as GeneralResponseData;
}
