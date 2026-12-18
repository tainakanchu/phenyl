import { GeneralUpdateOperation } from "sp2";
import {
  GeneralTypeMap,
  LocalStateOf,
  RestApiClient,
} from "@phenyl/interfaces";

/**
 * The requests the sync engine sends: the subset of the existing
 * `RestApiClient<TM>` (e.g. `PhenylHttpClient` of `@phenyl/http-client`) it
 * uses. Methods are called on the given object (`transport.push(...)`), so
 * stubbing a method of the client object is seen by the engine.
 */
export type SyncTransport<TM extends GeneralTypeMap> = Pick<
  RestApiClient<TM>,
  "push" | "pull" | "login" | "logout" | "delete"
>;

/**
 * Writes to the LocalState. Both methods must update the state synchronously:
 * `getState()` called right after they return reflects the write. They may be
 * re-entered (e.g. a store subscriber notified during `apply` triggers another
 * engine operation that writes).
 *
 * `W` is whatever the store returns for a write (for `@phenyl/redux`, the
 * dispatched `phenyl/assign` / `phenyl/reset` action). The engine returns it
 * unchanged from its operations.
 */
export interface SyncWriter<W> {
  /**
   * Applies the operations (sp2 `update`) to the LocalState. Called with an
   * empty array too: such a write must still be performed (a Redux store
   * notifies its subscribers, and the result is the operation's result).
   */
  apply(ops: GeneralUpdateOperation[]): W;
  /** Replaces the LocalState with the initial state. */
  reset(): W;
}

export type SyncEngineOptions<TM extends GeneralTypeMap, W> = {
  transport: SyncTransport<TM>;
  getState: () => LocalStateOf<TM>;
  writer: SyncWriter<W>;
};
