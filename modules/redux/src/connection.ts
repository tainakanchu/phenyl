import { OperationOutcome } from "@phenyl/client";

/**
 * The type of the internal action with which `createReduxPhenylClient`
 * finds the phenyl middleware of a store (ADR-0011). The middleware of the
 * action's `storeKey` answers it (the dispatch returns a
 * `PhenylReduxConnection`) and does not pass it on, so reducers and the
 * middleware after it never see it. Middleware placed before the phenyl
 * middleware does (e.g. a logger logs it once per connected client).
 */
export const CONNECT_ACTION_TYPE = "phenyl/@@connect";

export type ConnectAction = {
  type: typeof CONNECT_ACTION_TYPE;
  payload: { storeKey: string };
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

/**
 * What the phenyl middleware of a store gives the Redux-backed client: its
 * storeKey, and the outcome tracking of the engine the middleware owns
 * (by the tag of the dispatched action). The operations themselves are
 * dispatched as actions; this object writes nothing.
 */
export class PhenylReduxConnection {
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
