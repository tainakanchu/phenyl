import {
  CustomCommandDefinition,
  CustomQueryDefinition,
  Entity,
  EntityDefinition,
  GeneralCustomCommandRequestData,
  GeneralCustomCommandResponseData,
  GeneralCustomQueryRequestData,
  GeneralCustomQueryResponseData,
  GeneralDefinition,
  GeneralEntityRequestData,
  GeneralEntityResponseData,
  GeneralRequestData,
  GeneralResponseData,
  GeneralUserEntityRequestData,
  LoginCommand,
  LoginResponseData,
  LogoutCommand,
  LogoutResponseData,
  Session,
  UserDefinition,
  GeneralUserEntityResponseData,
  GeneralEntityClient,
  GeneralSessionClient,
} from "@phenylene/interfaces";

import { ErrorResponseData } from "@phenylene/interfaces";
import {
  createServerError,
  markWriteResult,
  WriteResult,
  writeResultOf,
} from "@phenylene/utils";

/**
 * How `DefinitionExecutor#run` ended: the response of a successful
 * execution, or the failure (a thrown value, or the payload of an error
 * response) with what is known about the writes of the request.
 */
export type ExecutionResult =
  | { ok: true; resData: GeneralResponseData }
  | { ok: false; error: unknown; writeResult: WriteResult };

type SettledRun = { ok: true; value: unknown } | { ok: false; error: unknown };

/** The writes of a settled own execution: notApplied only when it says so. */
function writeResultOfRun(run: SettledRun): WriteResult {
  if (run.ok) {
    const resData = run.value as { type?: unknown; payload?: unknown } | null;
    return resData != null && resData.type === "error"
      ? (writeResultOf(resData.payload) ?? "unknown")
      : "unknown";
  }
  return writeResultOf(run.error) ?? "unknown";
}

function isPushOrDelete(method: unknown): boolean {
  return method === "push" || method === "delete";
}

export abstract class DefinitionExecutor {
  definition: GeneralDefinition;

  constructor(definition: GeneralDefinition) {
    this.definition = definition;
  }

  async authorize(
    reqData: GeneralRequestData,
    session?: Session
  ): Promise<boolean> {
    return this.definition.authorize
      ? this.definition.authorize(reqData, session)
      : true;
  }

  async normalize(
    reqData: GeneralRequestData,
    session?: Session
  ): Promise<GeneralRequestData> {
    return this.definition.normalize
      ? this.definition.normalize(reqData, session)
      : reqData;
  }

  async validate(
    reqData: GeneralRequestData,
    session?: Session
  ): Promise<void> {
    if (this.definition.validate) {
      await this.definition.validate(reqData, session);
    }
  }

  async execute(
    reqData: GeneralRequestData,
    session?: Session
  ): Promise<GeneralResponseData> {
    return this.definition.wrapExecution
      ? this.definition.wrapExecution(
          reqData,
          session,
          this.executeOwn.bind(this)
        )
      : this.executeOwn(reqData, session);
  }

  /**
   * Executes the request (through `wrapExecution`, if defined) and tells,
   * on a failure (a rejection, or a response of type "error"), what is
   * known about its writes (ADR-0009). `wrapExecution` decides whether and
   * when the own execution (`executeOwn`) runs, so the invocations of the
   * callback it is given are tracked:
   *
   * - never invoked: `"notApplied"` (the request wrote nothing);
   * - invoked, for a push / delete: every invocation is awaited first (one
   *   still running when `wrapExecution` failed may still write, and the
   *   client verifies an unknown push / delete by a pull, which must not
   *   reach the server before that write), then `"notApplied"` only when
   *   each of them was a push / delete that failed marked `"notApplied"`
   *   (e.g. a push rolled back, re-thrown by `wrapExecution` as another
   *   error); otherwise `"unknown"`;
   * - invoked, for any other method: `"unknown"` (a read is answered
   *   `"notApplied"` by `PhenylRestApi`), answered at once, without
   *   awaiting the invocations (a `wrapExecution` timing out is answered
   *   when it times out).
   *
   * A failure marked `"unknown"` (by `wrapExecution`) is `"unknown"`. Once
   * a failure is answered, a later invocation of the callback (e.g.
   * deferred by `wrapExecution`) is refused with a `"notApplied"` error and
   * runs nothing, so the verdict holds. After a success, it is not.
   */
  async run(
    reqData: GeneralRequestData,
    session?: Session
  ): Promise<ExecutionResult> {
    const runs: { method: unknown; settled: Promise<SettledRun> }[] = [];
    let closed = false;
    const executeOwn = (
      r: GeneralRequestData,
      s?: Session
    ): Promise<GeneralResponseData> => {
      if (closed) {
        const refused = Promise.reject(
          markWriteResult(
            createServerError(
              "The request was already answered: the execution is refused.",
              "InternalServer"
            ),
            "notApplied"
          )
        );
        // A wrapExecution that does not await the late call must not get
        // an unhandled rejection.
        refused.catch(() => {});
        return refused;
      }
      const execution = (async () => this.executeOwn(r, s))();
      runs.push({
        method: r == null ? undefined : r.method,
        settled: execution.then(
          (value): SettledRun => ({ ok: true, value }),
          (error): SettledRun => ({ ok: false, error })
        ),
      });
      return execution;
    };

    let error: unknown;
    try {
      const resData = this.definition.wrapExecution
        ? await this.definition.wrapExecution(reqData, session, executeOwn)
        : await executeOwn(reqData, session);
      if (resData == null || resData.type !== "error") {
        // A success claims nothing about a later invocation (e.g. a write
        // deferred by wrapExecution): it is not refused.
        return { ok: true, resData };
      }
      error = resData.payload;
    } catch (e) {
      error = e;
    }

    // Only the push / delete of PhenylEntityClient mark every failure of
    // theirs (a stale "notApplied" left on a shared error instance is
    // replaced): for a push / delete only, the invocations are awaited and
    // the mark of each push / delete invocation is trusted.
    const pushOrDelete = isPushOrDelete(reqData.method);
    const settled: { method: unknown; run: SettledRun }[] = [];
    if (pushOrDelete) {
      // Awaits the invocations, also those made while awaiting.
      for (let i = 0; i < runs.length; i++) {
        settled.push({ method: runs[i].method, run: await runs[i].settled });
      }
    }
    closed = true;
    const notApplied =
      writeResultOf(error) !== "unknown" &&
      (runs.length === 0 ||
        (pushOrDelete &&
          settled.every(
            ({ method, run }) =>
              isPushOrDelete(method) && writeResultOfRun(run) === "notApplied"
          )));
    return {
      ok: false,
      error,
      writeResult: notApplied ? "notApplied" : "unknown",
    };
  }

  abstract executeOwn(
    reqData: GeneralRequestData,
    session?: Session
  ): Promise<GeneralResponseData>;
}

/* eslint-disable-next-line */
export class EntityDefinitionExecutor extends DefinitionExecutor {
  definition: EntityDefinition;
  client: GeneralEntityClient;

  constructor(definition: EntityDefinition, client: GeneralEntityClient) {
    super(definition);
    this.definition = definition;
    this.client = client;
  }

  async executeOwn(
    reqData: GeneralEntityRequestData
  ): Promise<GeneralEntityResponseData | ErrorResponseData> {
    return executeEntityRequestData(this.client, reqData);
  }
}

async function executeEntityRequestData(
  client: GeneralEntityClient,
  reqData: GeneralEntityRequestData
): Promise<GeneralEntityResponseData> {
  switch (reqData.method) {
    case "find":
      return {
        type: "find",
        payload: await client.find(reqData.payload),
      };
    case "findOne":
      return {
        type: "findOne",
        payload: await client.findOne(reqData.payload),
      };
    case "get":
      return {
        type: "get",
        payload: await client.get(reqData.payload),
      };
    case "getByIds":
      return {
        type: "getByIds",
        payload: await client.getByIds(reqData.payload),
      };
    case "pull":
      return {
        type: "pull",
        payload: await client.pull(reqData.payload),
      };
    case "insertOne":
      return {
        type: "insertOne",
        payload: await client.insertOne(reqData.payload),
      };
    case "insertMulti":
      return {
        type: "insertMulti",
        payload: await client.insertMulti(reqData.payload),
      };
    case "insertAndGet":
      return {
        type: "insertAndGet",
        payload: await client.insertAndGet(reqData.payload),
      };
    case "insertAndGetMulti":
      return {
        type: "insertAndGetMulti",
        payload: await client.insertAndGetMulti(reqData.payload),
      };
    case "updateById":
      return {
        type: "updateById",
        payload: await client.updateById(reqData.payload),
      };
    case "updateMulti":
      return {
        type: "updateMulti",
        payload: await client.updateMulti(reqData.payload),
      };
    case "updateAndGet":
      return {
        type: "updateAndGet",
        payload: await client.updateAndGet(reqData.payload),
      };
    case "updateAndFetch":
      return {
        type: "updateAndFetch",
        payload: await client.updateAndFetch(reqData.payload),
      };
    case "push":
      return {
        type: "push",
        payload: await client.push(reqData.payload),
      };
    case "delete":
      return {
        type: "delete",
        payload: await client.delete(reqData.payload),
      };
    default:
      return {
        type: "error",
        payload: createServerError(
          // reqData is `never` for typed callers; this reports untyped input.
          `Invalid method name "${(reqData as { method: unknown }).method}".`,
          "NotFound"
        ),
      };
  }
}

/* eslint-disable-next-line */
export class UserDefinitionExecutor extends DefinitionExecutor {
  definition: UserDefinition;
  client: GeneralEntityClient;
  sessionClient: GeneralSessionClient;

  constructor(
    definition: UserDefinition,
    client: GeneralEntityClient,
    sessionClient: GeneralSessionClient
  ) {
    super(definition);
    this.definition = definition;
    this.client = client;
    this.sessionClient = sessionClient;
  }

  async executeOwn(
    reqData: GeneralUserEntityRequestData,
    session?: Session
  ): Promise<GeneralUserEntityResponseData> {
    if (reqData.method == "logout") {
      return this.logout(reqData.payload);
    }
    if (reqData.method == "login") {
      return this.login(reqData.payload, session);
    }

    return executeEntityRequestData(this.client, reqData);
  }

  private async login(
    loginCommand: LoginCommand<string, Object>,
    session?: Session
  ): Promise<LoginResponseData<string, Entity, Object>> {
    const result = await this.definition.authenticate(loginCommand, session);
    const newSession = await this.sessionClient.create(result.preSession);
    return {
      type: "login",
      payload: {
        user: result.user,
        versionId: result.versionId,
        session: newSession,
      },
    };
  }

  private async logout(
    logoutCommand: LogoutCommand<string>
  ): Promise<LogoutResponseData> {
    const { sessionId } = logoutCommand;
    const result = await this.sessionClient.delete(sessionId);

    if (!result) {
      throw createServerError("sessionId not found", "BadRequest");
    }

    return {
      type: "logout",
      payload: { ok: 1 },
    };
  }
}

/* eslint-disable-next-line */
export class CustomQueryDefinitionExecutor extends DefinitionExecutor {
  definition: CustomQueryDefinition;
  client: GeneralEntityClient;

  constructor(definition: CustomQueryDefinition, client: GeneralEntityClient) {
    super(definition);
    this.definition = definition;
    this.client = client;
  }

  async executeOwn(
    reqData: GeneralCustomQueryRequestData,
    session?: Session
  ): Promise<GeneralCustomQueryResponseData | ErrorResponseData> {
    return {
      type: "runCustomQuery",
      payload: await this.definition.execute(reqData.payload, session),
    };
  }
}

/* eslint-disable-next-line */
export class CustomCommandDefinitionExecutor extends DefinitionExecutor {
  definition: CustomCommandDefinition;
  client: GeneralEntityClient;

  constructor(
    definition: CustomCommandDefinition,
    client: GeneralEntityClient
  ) {
    super(definition);
    this.definition = definition;
    this.client = client;
  }

  async executeOwn(
    reqData: GeneralCustomCommandRequestData,
    session?: Session
  ): Promise<GeneralCustomCommandResponseData | ErrorResponseData> {
    return {
      type: "runCustomCommand",
      payload: await this.definition.execute(reqData.payload, session),
    };
  }
}
