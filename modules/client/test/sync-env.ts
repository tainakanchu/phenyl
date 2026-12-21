/// <reference types="node" />
/**
 * Front-end independent parts of the sync-reliability test environment,
 * shared by `@phenylene/sync-client`, `@phenylene/redux` and `@phenylene/react` (imported
 * there by a relative path, `../../client/test/sync-env`, which is why their
 * tsconfig.json has `rootDir: ".."`: not a package export, so it is not in
 * the published manifest, and no package cycle).
 *
 * - A real in-memory server (memory-db + PhenylRestApi), accessed through
 *   PhenylRestApiDirectClient (no HTTP).
 * - A ControllableClient wrapping the direct client: push / pull / login /
 *   logout / delete calls are queued as PendingCall objects that the test
 *   settles manually ("deferred" pattern). The real server is hit only when
 *   the test calls executeOnServer()/deliver(), so the server semantics are
 *   real while the timing is fully controlled.
 * - `normalizeForComparison`, to compare the outcomes of one scenario run
 *   through different front-ends.
 */
import PhenylRestApi from "@phenylene/rest-api";
import { createEntityClient as createMemoryClient } from "@phenylene/memory-db";

export type Counter = { id: string; n: number; tags: string[] };

export const ENTITY = "counter";

export class PendingCall {
  method: string;
  args: any[];
  promise: Promise<any>;
  serverResult: any;
  serverError: any;
  executed = false;
  settled = false;
  private real: any;
  private resolveFn!: (v: any) => void;
  private rejectFn!: (e: any) => void;

  constructor(real: any, method: string, args: any[]) {
    this.real = real;
    this.method = method;
    this.args = args;
    this.promise = new Promise((resolve, reject) => {
      this.resolveFn = resolve;
      this.rejectFn = reject;
    });
  }

  /** The command / query object sent by the engine. */
  get payload(): any {
    return this.args[0];
  }

  /** Run the request on the real server now, but keep the response "in the network". */
  async executeOnServer(): Promise<any> {
    this.executed = true;
    try {
      this.serverResult = await this.real[this.method](...this.args);
    } catch (e) {
      this.serverError = e;
    }
    return this.serverResult;
  }

  /** Deliver the response obtained by executeOnServer() to the engine. */
  release(): void {
    this.settled = true;
    if (this.serverError) this.rejectFn(this.serverError);
    else this.resolveFn(this.serverResult);
  }

  /** executeOnServer() + release(). */
  async deliver(): Promise<void> {
    await this.executeOnServer();
    this.release();
  }

  /** Resolve with an arbitrary (fabricated) response. */
  respondWith(value: any): void {
    this.settled = true;
    this.resolveFn(value);
  }

  /** Reject (e.g. simulate a network failure). */
  fail(error: any): void {
    this.settled = true;
    this.rejectFn(error);
  }
}

const CONTROLLED = ["push", "pull", "login", "logout", "delete"];

export function createControllableClient(real: any) {
  const pending: PendingCall[] = [];
  const all: PendingCall[] = [];
  const client = new Proxy(
    {},
    {
      get(_target, prop: string) {
        if (CONTROLLED.includes(prop)) {
          return (...args: any[]) => {
            const call = new PendingCall(real, prop, args);
            pending.push(call);
            all.push(call);
            return call.promise;
          };
        }
        const v = real[prop];
        return typeof v === "function" ? v.bind(real) : v;
      },
    }
  );
  /** Take the oldest unsettled call (optionally of a given method). */
  const take = (method?: string): PendingCall => {
    const idx = pending.findIndex((c) => !method || c.method === method);
    if (idx < 0)
      throw new Error(`No pending call${method ? " " + method : ""}`);
    const [call] = pending.splice(idx, 1);
    return call;
  };
  return { client: client as any, pending, all, take };
}

export function networkFailed(message = "Network failed") {
  const e: any = new Error(message);
  e.type = "NetworkFailed";
  e.at = "local";
  return e;
}

/** Let pending microtasks / engine continuations run. */
export const flush = async (times = 5) => {
  for (let i = 0; i < times; i++) {
    await new Promise((r) => setImmediate(r));
  }
};

export type SyncEnvOptions = {
  /**
   * When true, the server accepts pushes whose versionId is null / unknown
   * (no "Too many diffs" error) and answers with the full entity
   * (hasEntity: 1). The default PhenylEntityClient validator rejects them.
   */
  lenientPush?: boolean;
  /** Collects the VersionDiffs the server publishes (as a websocket server would). */
  publishedDiffs?: any[];
  /** Receives the VersionDiffs the server publishes (with `publishedDiffs`, both). */
  versionDiffPublisher?: { publishVersionDiff(versionDiff: any): void };
  /** The EntityDefinition of the counter (authorize, validate, wrapExecution, ...). */
  definition?: Record<string, unknown>;
  /** `PhenylRestApi`'s `respondWithOperationIds` (ADR-0012). */
  respondWithOperationIds?: boolean;
};

/**
 * The in-memory server with one inserted counter entity, and the
 * controllable transport in front of it.
 */
export async function createSyncServer(options: SyncEnvOptions = {}) {
  const dbClient = createMemoryClient<any>(
    options.lenientPush ? { validatePushCommand: () => {} } : {}
  );
  const restApi = new PhenylRestApi<any>(
    {
      customQueries: {},
      customCommands: {},
      users: {},
      nonUsers: { [ENTITY]: options.definition ?? {} },
    } as any,
    {
      entityClient: dbClient as any,
      versionDiffPublisher:
        options.publishedDiffs || options.versionDiffPublisher
          ? {
              publishVersionDiff: (d: any) => {
                options.publishedDiffs?.push(d);
                options.versionDiffPublisher?.publishVersionDiff(d);
              },
            }
          : undefined,
      respondWithOperationIds: options.respondWithOperationIds,
    }
  );
  const server: any = restApi.createDirectClient();
  const controllable = createControllableClient(server);

  const inserted = await server.insertAndGet({
    entityName: ENTITY,
    value: { n: 0, tags: [] },
  });
  const id: string = inserted.entity.id;

  const serverEntity = async (): Promise<Counter> =>
    (await server.get({ entityName: ENTITY, id })).entity;
  const serverVersionId = async (): Promise<string> =>
    (await server.get({ entityName: ENTITY, id })).versionId;

  return {
    server,
    dbClient,
    restApi,
    controllable,
    take: controllable.take,
    inserted,
    id,
    serverEntity,
    serverVersionId,
  };
}

/** What a scenario left behind, for comparison across front-ends. */
export type SyncOutcome = {
  /** The final LocalState. */
  local: unknown;
  /** The memory-db state (entities with their version history). */
  server: unknown;
  /** The requests sent through the transport, in order. */
  requests: { method: string; args: unknown[] }[];
};

export function captureOutcome(env: {
  state(): unknown;
  dbClient: { entityState: unknown };
  controllable: { all: PendingCall[] };
}): SyncOutcome {
  // Copied now: later writes (e.g. of requests still in flight) must not
  // change the outcome.
  return structuredClone({
    local: env.state(),
    server: env.dbClient.entityState,
    requests: env.controllable.all.map((c) => ({
      method: c.method,
      args: c.args,
    })),
  });
}

/** Keys whose string values are generated per run (entity ids, versionIds, tags). */
const GENERATED_VALUE_KEYS = new Set([
  "id",
  "versionId",
  "prevVersionId",
  "tag",
  "actionTag",
  // The client operation id stored with a pushed version (ADR-0012).
  "opId",
]);

/** Generated values are random strings of at least this length. */
const MIN_GENERATED_LENGTH = 16;

/** Keys of arrays whose string elements are generated per run. */
const GENERATED_ELEMENT_KEYS = new Set([
  // network.requests: tags.
  "requests",
  // LocalEntityInfo.commitIds and UnreachedCommit.commitIds: operation ids
  // (ADR-0007), e.g. UUIDs or "legacy-..." ids.
  "commitIds",
  // The same ids on the wire (ADR-0012): PushCommand.operationIds and the
  // ids of a push result.
  "operationIds",
  "appliedOperationIds",
  "duplicateOperationIds",
]);

/**
 * Collects the generated values of `value`: strings at a key of
 * `GENERATED_VALUE_KEYS` (the memory-db version history stores versionIds
 * under `id`) and the elements of the arrays at a key of
 * `GENERATED_ELEMENT_KEYS` (tags, operation ids).
 */
function collectGeneratedValues(
  value: unknown,
  key: string | undefined,
  out: Set<string>
): void {
  if (typeof value === "string") {
    if (
      key !== undefined &&
      GENERATED_VALUE_KEYS.has(key) &&
      value.length >= MIN_GENERATED_LENGTH
    ) {
      out.add(value);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (
        key !== undefined &&
        GENERATED_ELEMENT_KEYS.has(key) &&
        typeof item === "string"
      ) {
        if (item.length >= MIN_GENERATED_LENGTH) out.add(item);
      } else {
        collectGeneratedValues(item, undefined, out);
      }
    }
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      collectGeneratedValues(v, k, out);
    }
  }
}

/**
 * Serializes the outcomes with the values that differ between two runs by
 * construction replaced by placeholders numbered in order of first
 * appearance: ISO timestamps, and the generated values found at the known
 * positions (see `collectGeneratedValues`). Each occurrence of a generated
 * value is replaced wherever it appears (object keys such as the entity maps
 * keyed by id, other values, or inside a longer string such as an error
 * message); other strings, whatever their shape (e.g. the key
 * `unreachedCommits`), are compared as they are. Values may contain hyphens
 * (UUID operation ids): a hyphenated token is replaced as a whole when it is
 * a generated value, otherwise its alphanumeric parts are looked up. Two runs of the same
 * scenario normalize to the same value iff they differ only by those values.
 */
export function normalizeForComparison(outcomes: SyncOutcome[]): unknown {
  const generated = new Set<string>();
  collectGeneratedValues(outcomes, undefined, generated);
  const tokens = new Map<string, string>();
  const json = JSON.stringify(outcomes, (_key, value) =>
    value === undefined ? "<undefined>" : value
  )
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, "<time>")
    .replace(/[A-Za-z0-9-]+/g, (token) =>
      generated.has(token)
        ? placeholderOf(token)
        : token.replace(/[A-Za-z0-9]+/g, (part) =>
            generated.has(part) ? placeholderOf(part) : part
          )
    );
  function placeholderOf(token: string): string {
    let placeholder = tokens.get(token);
    if (!placeholder) {
      placeholder = `<v${tokens.size}>`;
      tokens.set(token, placeholder);
    }
    return placeholder;
  }
  return JSON.parse(json);
}
