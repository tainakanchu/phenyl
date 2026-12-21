import { GeneralUpdateOperation } from "sp2";
import {
  GeneralTypeMap,
  LocalStateOf,
  RestApiClient,
} from "@phenylene/interfaces";

/**
 * The requests the sync engine sends: the subset of the existing
 * `RestApiClient<TM>` (e.g. `PhenylHttpClient` of `@phenylene/http-client`) it
 * uses. Methods are called on the given object (`transport.push(...)`), so
 * stubbing a method of the client object is seen by the engine.
 *
 * Contract of `push`: a promise that resolves (with a response of the
 * `PushCommandResult` shape) means that the server applied the pushed
 * operations; the engine then records their operation ids as confirmed and
 * never sends those commits again. A push the server did not apply must
 * reject. A resolved response of another shape is treated as unknown: an
 * error is recorded and the commits are kept.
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
 * A writer may throw after applying the write (as Redux's `dispatch` does
 * with a throwing subscriber); see `SyncEngine` for how such an exception is
 * told from a write that was not applied.
 *
 * `W` is whatever the store returns for a write (for `@phenylene/redux`, the
 * dispatched `phenyl/assign` / `phenyl/reset` action). The engine returns it
 * unchanged from its operations.
 */
export interface SyncWriter<W> {
  /**
   * Applies the operations (sp2 `update`) to the LocalState. Also called
   * with an empty array (e.g. the final write of `repush`); whether such a
   * write notifies anyone is the writer's choice: the Redux adapter dispatches
   * a `phenyl/assign` action (subscribers are notified and the action is the
   * operation's result), the standalone `LocalStore` keeps the state and
   * notifies nobody.
   */
  apply(ops: GeneralUpdateOperation[]): W;
  /** Replaces the LocalState with the initial state. */
  reset(): W;
}

export type SyncEngineOptions<TM extends GeneralTypeMap, W> = {
  transport: SyncTransport<TM>;
  getState: () => LocalStateOf<TM>;
  writer: SyncWriter<W>;
  /**
   * Generates the operation id of each commit (ADR-0007; sent as
   * `PushCommand.operationIds` only as `operationIdDedup` allows, ADR-0012).
   * Ids must be unique. Defaults to
   * `crypto.randomUUID()` when available, else `crypto.getRandomValues()`,
   * else time + counter + `Math.random()` (see `defaultCreateOperationId`).
   */
  createOperationId?: () => string;
  /**
   * Per-request timeout in milliseconds of the requests the engine queues
   * per entity (push, pull, delete, and the pulls that follow a push).
   * Opt-in: by default there is none, and a request that never settles
   * blocks every later network operation on its entity. A timed-out push or
   * delete has an *unknown* result (ADR-0009): its commits are kept but not
   * sent again until the late response arrives or the entity is followed
   * again. A timed-out pull fails. login / logout are not queued and have no
   * timeout. Must be a positive finite number.
   */
  requestTimeoutMs?: number;
  /**
   * Server-side deduplication by operation id (ADR-0012).
   * - `"auto"` (default): a push carries `PushCommand.operationIds` when
   *   every operation it sends has a trusted id (no legacy id) and the ids
   *   come from the default generator with Web Crypto. Once a push result
   *   proves that the server deduplicates (`appliedOperationIds`), a push
   *   of unknown result is resent (with the same ids) by the next push of
   *   its entity instead of blocking it.
   * - `"on"`: as `"auto"`, also with a custom `createOperationId` or
   *   without Web Crypto (the application vouches that its ids are unique
   *   across clients: a collision makes the server skip an operation).
   * - `"off"`: no ids are sent (the behaviour before ADR-0012).
   */
  operationIdDedup?: OperationIdDedup;
  /**
   * Called with an exception thrown by a sync event / conflict listener
   * (`SyncEngine.syncEvents`, ADR-0015); the operation goes on. Defaults to
   * `reportListenerError` (`console.error`).
   */
  onSyncListenerError?: (error: unknown) => void;
};

/** See `SyncEngineOptions.operationIdDedup`. */
export type OperationIdDedup = "auto" | "on" | "off";
