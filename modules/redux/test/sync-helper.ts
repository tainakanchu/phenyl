/**
 * Helpers for sync-reliability tests.
 *
 * - A real in-memory server (memory-db + PhenylRestApi), accessed through
 *   PhenylRestApiDirectClient (no HTTP).
 * - A ControllableClient wrapping the direct client: push / pull / login /
 *   logout calls are queued as PendingCall objects that the test settles
 *   manually ("deferred" pattern). The real server is hit only when the test
 *   calls executeOnServer()/deliver(), so the server semantics are real while
 *   the timing is fully controlled.
 */
import { createStore, combineReducers, applyMiddleware } from "redux";
import PhenylRestApi from "@phenyl/rest-api";
import { createEntityClient as createMemoryClient } from "@phenyl/memory-db";
import { createRedux, LocalStateFinder } from "../src";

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

  /** The command / query object sent by the middleware. */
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

  /** Deliver the response obtained by executeOnServer() to the middleware. */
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
    if (idx < 0) throw new Error(`No pending call${method ? " " + method : ""}`);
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

/** Let pending microtasks / middleware continuations run. */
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
};

export async function createSyncEnv(options: SyncEnvOptions = {}) {
  const dbClient = createMemoryClient<any>(
    options.lenientPush ? { validatePushCommand: () => {} } : {}
  );
  const restApi = new PhenylRestApi<any>(
    {
      customQueries: {},
      customCommands: {},
      users: {},
      nonUsers: { [ENTITY]: {} },
    } as any,
    {
      entityClient: dbClient as any,
      versionDiffPublisher: options.publishedDiffs
        ? {
            publishVersionDiff: (d: any) => {
              options.publishedDiffs!.push(d);
            },
          }
        : undefined,
    }
  );
  const server: any = restApi.createDirectClient();
  const controllable = createControllableClient(server);
  const { reducer, middleware, actions } = createRedux<any>({
    client: controllable.client,
    storeKey: "phenyl",
  });
  const store: any = createStore(
    combineReducers({ phenyl: reducer as any }),
    applyMiddleware(middleware)
  );

  const inserted = await server.insertAndGet({
    entityName: ENTITY,
    value: { n: 0, tags: [] },
  });
  const id: string = inserted.entity.id;

  const state = () => store.getState().phenyl;
  const info = (): any =>
    LocalStateFinder.getEntityInfo(state(), { entityName: ENTITY, id } as any);
  const head = () =>
    LocalStateFinder.getHeadEntity(state(), {
      entityName: ENTITY,
      id,
    } as any) as Counter;
  const serverEntity = async (): Promise<Counter> =>
    (await server.get({ entityName: ENTITY, id })).entity;
  const serverVersionId = async (): Promise<string> =>
    (await server.get({ entityName: ENTITY, id })).versionId;

  const follow = (versionId: string | null = inserted.versionId, entity = inserted.entity) =>
    store.dispatch(actions.follow(ENTITY, entity, versionId as any));
  const commit = (operation: any) =>
    store.dispatch(actions.commit({ entityName: ENTITY, id, operation }));
  const push = (until?: number) =>
    store.dispatch(
      actions.push(
        until === undefined
          ? { entityName: ENTITY, id }
          : { entityName: ENTITY, id, until }
      )
    );
  const pull = () => store.dispatch(actions.pull({ entityName: ENTITY, id }));
  const commitAndPush = (operation: any) =>
    store.dispatch(actions.commitAndPush({ entityName: ENTITY, id, operation }));
  const pushAndCommit = (operation: any) =>
    store.dispatch(actions.pushAndCommit({ entityName: ENTITY, id, operation }));
  const repush = () => store.dispatch(actions.repush());

  store.dispatch(actions.useEntities([ENTITY]));
  follow();

  return {
    server,
    dbClient,
    restApi,
    store,
    actions,
    controllable,
    take: controllable.take,
    inserted,
    id,
    state,
    info,
    head,
    serverEntity,
    serverVersionId,
    follow,
    commit,
    push,
    pull,
    commitAndPush,
    pushAndCommit,
    repush,
  };
}

/** Operations used throughout: $inc is non-idempotent, so double application is visible. */
export const A = { $inc: { n: 1 } };
export const B = { $inc: { n: 10 } };
export const C = { $inc: { n: 100 } };
