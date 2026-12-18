import { OperationOutcome } from "@phenyl/client";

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
 * by another copy of `@phenyl/redux` is recognized: `instanceof` is not).
 */
const CONNECTION_BRAND = Symbol.for("phenyl.reduxConnection");

/**
 * The tokens of the probes being dispatched, and the connection each
 * received. Kept on `globalThis` (by `Symbol.for`), so that it is shared by
 * every copy of `@phenyl/redux` loaded in the process.
 */
const REGISTRY_KEY = Symbol.for("phenyl.reduxConnectRegistry");

type Registry = Map<string, PhenylReduxConnectionLike | undefined>;

function registry(): Registry {
  const holder = globalThis as unknown as { [REGISTRY_KEY]?: Registry };
  let map = holder[REGISTRY_KEY];
  if (!map) {
    map = new Map();
    holder[REGISTRY_KEY] = map;
  }
  return map;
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
  registry().set(token, undefined);
  return token;
}

/** Closes the entry of `token` and returns the connection it received. */
export function closeConnectToken(
  token: string
): PhenylReduxConnectionLike | undefined {
  const map = registry();
  const connection = map.get(token);
  map.delete(token);
  return connection;
}

/**
 * Called by the phenyl middleware with the probe it answers. Ignored when
 * the token is not open (e.g. the probe was passed on late by an async
 * middleware, after the client had given up).
 */
export function registerConnection(
  token: string | undefined,
  connection: PhenylReduxConnectionLike
): void {
  if (token === undefined) return;
  const map = registry();
  if (map.has(token) && map.get(token) === undefined) {
    map.set(token, connection);
  }
}

/** What the client uses of a connection (of any copy of `@phenyl/redux`). */
export interface PhenylReduxConnectionLike {
  readonly storeKey: string;
  trackOutcome(tag: string): void;
  takeOutcome(tag: string): OperationOutcome;
}

/** Whether `value` is a `PhenylReduxConnection` (of any copy of `@phenyl/redux`). */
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
    }
  ) {}

  trackOutcome(tag: string): void {
    this.outcomes.trackOutcome(tag);
  }

  takeOutcome(tag: string): OperationOutcome {
    return this.outcomes.takeOutcome(tag);
  }
}
