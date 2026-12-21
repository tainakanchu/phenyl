export { SyncEngine } from "./engine.js";
export { writeResultOf } from "@phenylene/utils";
export type { WriteResult } from "@phenylene/utils";
export type {
  OperationIdDedup,
  SyncEngineOptions,
  SyncTransport,
  SyncWriter,
} from "./types.js";
export {
  DELETE_RESULT_UNKNOWN_ERROR_PREFIX,
  FOLLOW_UP_PULL_ERROR_PREFIX,
  isDeleteResultUnknownError,
  isFollowUpPullError,
  isNotAppliedError,
  isPushResultUnknownError,
  isPushResultWriteUnknownError,
  isRequestTimeoutError,
  isServerError,
  MAX_STALE_PUSH_PULL_ATTEMPTS,
  PUSH_RESULT_UNKNOWN_ERROR_PREFIX,
  PUSH_RESULT_WRITE_UNKNOWN_ERROR_PREFIX,
  REQUEST_TIMEOUT_ERROR_PREFIX,
} from "./settle.js";
export { LocalStateFinder } from "./local-state-finder.js";
export { LocalStateUpdater } from "./local-state-updater.js";
export { createInitialState } from "./initial-state.js";
export {
  createLocalStore,
  reportListenerError,
  reportListenerErrorToHost,
  rethrowListenerError,
} from "./store.js";
export type { Store, LocalStore, LocalStoreOptions } from "./store.js";
export { createClient, PhenylClient } from "./client.js";
export type { ClientOptions } from "./client.js";
export { createEntityHandles } from "./entity-handle.js";
export type { EntityHandle, EntityHandleTarget } from "./entity-handle.js";
export type { OperationOutcome, OperationStatus } from "./outcome.js";
// The in-memory transport is in the entry `@phenylene/sync-client/in-memory`.
export { subscribeVersionDiffs } from "./version-diff-subscription.js";
export type {
  SubscribeVersionDiffsOptions,
  VersionDiffTarget,
} from "./version-diff-subscription.js";
export {
  createInMemoryPersistenceAdapter,
  createPersistence,
  PERSISTED_STATE_FORMAT,
  restoreLocalState,
  toPersistedState,
} from "./persistence.js";
export type {
  Persistence,
  PersistenceAdapter,
  PersistenceOptions,
  PersistedLocalState,
  PersistedLocalStateBody,
  RestoreIssue,
  RestoreOptions,
  RestoreReport,
  RestoreResult,
  ToPersistedStateOptions,
} from "./persistence.js";
export {
  createPersistedClient,
  UnreadablePersistedStateError,
  PersistedCommitsDroppedError,
} from "./persisted-client.js";
export type { PersistedClientOptions } from "./persisted-client.js";
export { resumePendingPushes } from "./resume.js";
export {
  classifySyncFailure,
  resolutionsOf,
  summarizeSyncError,
} from "./sync-events.js";
export type {
  SyncConflict,
  SyncConflictKind,
  SyncErrorSummary,
  SyncEvent,
  SyncEventKind,
  SyncFailureClass,
  SyncResolution,
  UnauthorizedReason,
  UnknownReason,
} from "./sync-events.js";
export type {
  DevtoolsEvent,
  DevtoolsLineageEvent,
  DevtoolsOperationEvent,
  DevtoolsOperationName,
  DevtoolsOutcomeEvent,
  DevtoolsPersistenceEvent,
  DevtoolsRegistryEvent,
  DevtoolsRequestEvent,
  DevtoolsRequestMethod,
  DevtoolsResultSummary,
  DevtoolsSnapshot,
  DevtoolsSyncEvent,
  DevtoolsTransactionEvent,
  DevtoolsUnknownBlockEvent,
} from "./devtools-events.js";
export { discardLocal, keepLocal, retryPush } from "./conflict-resolution.js";
export {
  isTransactionAbortedError,
  isTransactionWriteError,
  runTransaction,
  TransactionAbortedError,
  TransactionWriteError,
} from "./transaction.js";
export type {
  Transaction,
  TransactionCommit,
  TransactionOptions,
  TransactionResult,
  TransactionSupport,
  TransactionTarget,
} from "./transaction.js";
export type {
  ConflictResolutionTarget,
  RetryPushOptions,
} from "./conflict-resolution.js";
export type { ResumedPush, ResumeTarget } from "./resume.js";
