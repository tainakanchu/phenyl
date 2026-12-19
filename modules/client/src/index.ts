export { SyncEngine } from "./engine";
export { writeResultOf } from "@phenyl/utils";
export type { WriteResult } from "@phenyl/utils";
export type {
  OperationIdDedup,
  SyncEngineOptions,
  SyncTransport,
  SyncWriter,
} from "./types";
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
} from "./settle";
export { LocalStateFinder } from "./local-state-finder";
export { LocalStateUpdater } from "./local-state-updater";
export { createInitialState } from "./initial-state";
export {
  createLocalStore,
  reportListenerError,
  reportListenerErrorToHost,
  rethrowListenerError,
} from "./store";
export type { Store, LocalStore, LocalStoreOptions } from "./store";
export { createClient, PhenylClient } from "./client";
export type { ClientOptions } from "./client";
export { createEntityHandles } from "./entity-handle";
export type { EntityHandle, EntityHandleTarget } from "./entity-handle";
export type { OperationOutcome, OperationStatus } from "./outcome";
// The in-memory transport is in the entry `@phenyl/client/in-memory`.
export { subscribeVersionDiffs } from "./version-diff-subscription";
export type {
  SubscribeVersionDiffsOptions,
  VersionDiffTarget,
} from "./version-diff-subscription";
export {
  createInMemoryPersistenceAdapter,
  createPersistence,
  PERSISTED_STATE_FORMAT,
  restoreLocalState,
  toPersistedState,
} from "./persistence";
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
} from "./persistence";
export {
  createPersistedClient,
  UnreadablePersistedStateError,
  PersistedCommitsDroppedError,
} from "./persisted-client";
export type { PersistedClientOptions } from "./persisted-client";
export { resumePendingPushes } from "./resume";
export {
  classifySyncFailure,
  resolutionsOf,
  summarizeSyncError,
} from "./sync-events";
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
} from "./sync-events";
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
  DevtoolsUnknownBlockEvent,
} from "./devtools-events";
export { discardLocal, keepLocal, retryPush } from "./conflict-resolution";
export type {
  ConflictResolutionTarget,
  RetryPushOptions,
} from "./conflict-resolution";
export type { ResumedPush, ResumeTarget } from "./resume";
