import { OperationOutcome } from "@phenylene/sync-client";
import type {
  DevtoolsEvent,
  DevtoolsSnapshot,
  SyncConflict,
  SyncEvent,
  TransactionSupport,
} from "@phenylene/sync-client";

/**
 * The sync events and conflicts of the middleware's engine (ADR-0015).
 * Optional in `PhenylReduxConnectionLike`: a connection made by an older
 * copy of `@phenylene/redux` has none.
 */
export interface PhenylReduxSyncEvents {
  onSyncEvent(listener: (event: SyncEvent) => void): () => void;
  subscribeConflicts(listener: () => void): () => void;
  getConflicts(entityName?: string, id?: string): readonly SyncConflict[];
  dismissConflict(
    payload: { entityName: string; id: string },
    kind?: SyncConflict["kind"]
  ): void;
  /**
   * The developer-tool events and snapshot of the engine (ADR-0016).
   * Optional: absent from the connection of an older `@phenylene/redux`.
   */
  onDevtoolsEvent?(listener: (event: DevtoolsEvent) => void): () => void;
  getDevtoolsSnapshot?(): DevtoolsSnapshot;
}

/**
 * What the Redux-backed client's `transaction` needs of the middleware's
 * engine (ADR-0020): its operation id generator and lineage marks. Absent
 * from the connection of an older `@phenylene/redux`, whose middleware does
 * not handle `phenyl/commitBatch`.
 */
export type PhenylReduxTransactions = TransactionSupport;

/**
 * The type of the internal action with which `createReduxPhenylClient`
 * finds the phenyl middleware of a store (ADR-0011). The middleware of the
 * action's `storeKey` answers it and does not pass it on, so reducers and
 * the middleware after it never see it. Middleware placed before the phenyl
 * middleware does (e.g. a logger logs it once per connected client).
 */
export const CONNECT_ACTION_TYPE = "phenyl/@@connect";

/**
 * The probe. Its payload is serializable (RTK's `serializableCheck` sees
 * it): the middleware hands its connection over through the registry entry
 * of `token` (see `registerConnection`), and also returns it from the
 * dispatch. The registry works even when a middleware before phenyl drops
 * the value `next` returned.
 */
export type ConnectAction = {
  type: typeof CONNECT_ACTION_TYPE;
  payload: { storeKey: string; token?: string };
};

export function isConnectAction(action: unknown): action is ConnectAction {
  return (
    typeof action === "object" &&
    action !== null &&
    (action as { type?: unknown }).type === CONNECT_ACTION_TYPE &&
    typeof (action as { payload?: { storeKey?: unknown } }).payload
      ?.storeKey === "string"
  );
}

/** The storeKey of an option (`""` and `undefined` mean `"phenyl"`). */
export function resolveStoreKey(storeKey: string | undefined): string {
  return storeKey || "phenyl";
}

/**
 * Brands a `PhenylReduxConnection` (`Symbol.for`, so that a connection made
 * by another copy of `@phenylene/redux` is recognized: `instanceof` is not).
 */
const CONNECTION_BRAND = Symbol.for("phenyl.reduxConnection");

/**
 * The tokens of the probes being dispatched, and the connection each
 * received. Kept on `globalThis` (by `Symbol.for`), so that it is shared by
 * every copy of `@phenylene/redux` loaded in the process.
 */
const REGISTRY_KEY = Symbol.for("phenyl.reduxConnectRegistry");

/**
 * The registry entry of a token that two different connections registered
 * for (e.g. a middleware before phenyl forwarded the probe into another
 * store with a phenyl middleware of the same storeKey).
 */
export const AMBIGUOUS_CONNECTION = Symbol.for("phenyl.reduxConnectAmbiguous");

type RegistryEntry =
  PhenylReduxConnectionLike | typeof AMBIGUOUS_CONNECTION | undefined;

type Registry = Map<string, RegistryEntry>;

/**
 * The registry, or `undefined` when it cannot be kept on `globalThis` (the
 * slot is not writable, e.g. frozen globals under SES): the client then
 * relies on the value the dispatch of the probe returned.
 */
function registry(): Registry | undefined {
  const holder = globalThis as unknown as { [REGISTRY_KEY]?: Registry };
  try {
    const existing = holder[REGISTRY_KEY];
    if (existing instanceof Map) return existing;
    const map: Registry = new Map();
    holder[REGISTRY_KEY] = map;
    return holder[REGISTRY_KEY] === map ? map : undefined;
  } catch {
    return undefined;
  }
}

let tokenCount = 0;

/**
 * Opens the registry entry of a new probe token: `registerConnection` with
 * this token is recorded until `closeConnectToken`.
 */
export function openConnectToken(): string {
  tokenCount += 1;
  const token = `${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2)}-${tokenCount}`;
  registry()?.set(token, undefined);
  return token;
}

/**
 * Closes the entry of `token` and returns what it received: the
 * connection, `AMBIGUOUS_CONNECTION` when different connections registered,
 * or `undefined`.
 */
export function closeConnectToken(token: string): RegistryEntry {
  const map = registry();
  if (!map) return undefined;
  const entry = map.get(token);
  map.delete(token);
  return entry;
}

/**
 * Called by the phenyl middleware with the probe it answers. Ignored when
 * the token is not open (e.g. the probe was passed on late by an async
 * middleware, after the client had given up). A second, different
 * connection for the same token makes the entry ambiguous.
 */
export function registerConnection(
  token: string | undefined,
  connection: PhenylReduxConnectionLike
): void {
  if (token === undefined) return;
  const map = registry();
  if (!map || !map.has(token)) return;
  const entry = map.get(token);
  if (entry === undefined) map.set(token, connection);
  else if (entry !== connection) map.set(token, AMBIGUOUS_CONNECTION);
}

/** What the client uses of a connection (of any copy of `@phenylene/redux`). */
export interface PhenylReduxConnectionLike {
  readonly storeKey: string;
  trackOutcome(tag: string): void;
  takeOutcome(tag: string): OperationOutcome;
  /** See `PhenylReduxSyncEvents` (absent in older copies). */
  readonly syncEvents?: PhenylReduxSyncEvents;
  /** See `PhenylReduxTransactions` (absent in older copies). */
  readonly transactions?: PhenylReduxTransactions;
}

/** Whether `value` is a `PhenylReduxConnection` (of any copy of `@phenylene/redux`). */
export function isPhenylReduxConnection(
  value: unknown
): value is PhenylReduxConnectionLike {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { [CONNECTION_BRAND]?: unknown })[CONNECTION_BRAND] === true &&
    typeof (value as { storeKey?: unknown }).storeKey === "string" &&
    typeof (value as { trackOutcome?: unknown }).trackOutcome === "function" &&
    typeof (value as { takeOutcome?: unknown }).takeOutcome === "function"
  );
}

/**
 * What the phenyl middleware of a store gives the Redux-backed client: its
 * storeKey, and the outcome tracking of the engine the middleware owns
 * (by the tag of the dispatched action). The operations themselves are
 * dispatched as actions; this object writes nothing.
 */
export class PhenylReduxConnection implements PhenylReduxConnectionLike {
  readonly [CONNECTION_BRAND] = true;

  constructor(
    readonly storeKey: string,
    private readonly outcomes: {
      trackOutcome(tag: string): void;
      takeOutcome(tag: string): OperationOutcome;
    },
    readonly syncEvents?: PhenylReduxSyncEvents,
    readonly transactions?: PhenylReduxTransactions
  ) {}

  trackOutcome(tag: string): void {
    this.outcomes.trackOutcome(tag);
  }

  takeOutcome(tag: string): OperationOutcome {
    return this.outcomes.takeOutcome(tag);
  }
}
