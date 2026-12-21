import { reportListenerError } from "./store.js";
import { SyncErrorSummary, SyncEvent } from "./sync-events.js";

/**
 * Developer-tool events of a sync engine (ADR-0016): what the engine did,
 * for inspecting sync behaviour (`@phenylene/devtools`). Observation only:
 * they change no request, no write and no action, and are delivered
 * outside the engine's synchronous stretches (see `DevtoolsHub`).
 *
 * No event carries a session id, a login command or a login / logout
 * result. Errors are `SyncErrorSummary` (no stack, no `detail`). Entity
 * bodies and operations are only under `data`, by reference (a consumer
 * that keeps them copies them; `@phenylene/devtools` drops them unless
 * `includeData`).
 */
export type DevtoolsEvent =
  | DevtoolsOperationEvent
  | DevtoolsRequestEvent
  | DevtoolsLineageEvent
  | DevtoolsUnknownBlockEvent
  | DevtoolsRegistryEvent
  | DevtoolsOutcomeEvent
  | DevtoolsSyncEvent
  | DevtoolsTransactionEvent;

/** The queued network operations of the engine (one entity each). */
export type DevtoolsOperationName =
  | "push"
  | "commitAndPush"
  | "pushAndCommit"
  | "repush"
  | "pull"
  | "delete"
  | "resolveUnknown";

/**
 * A queued network operation on one entity (operations on one entity run
 * one after another):
 * - `start`: called; `queued` when another operation of the entity was
 *   running or waiting (it waits for them);
 * - `run`: it starts running (right after `start` when not queued);
 * - `end`: it finished (`failed`: its promise rejected).
 */
export type DevtoolsOperationEvent = {
  type: "operation";
  phase: "start" | "run" | "end";
  /** Identifies the operation across its phases (per engine). */
  operationId: number;
  operation: DevtoolsOperationName;
  entityName: string;
  id: string;
  /** The network request tag, when the operation has one. */
  tag?: string;
  /** `start`: whether it waits for other operations of the entity. */
  queued?: boolean;
  /** `end`: whether the operation's promise rejected. */
  failed?: boolean;
};

export type DevtoolsRequestMethod =
  "push" | "pull" | "delete" | "login" | "logout";

/**
 * A request through the transport:
 * - `sent`: the transport was called;
 * - `settled`: its promise settled (also after `timeout`: a late
 *   response);
 * - `timeout`: the engine's request timeout (`requestTimeoutMs`) elapsed
 *   first.
 */
export type DevtoolsRequestEvent = {
  type: "request";
  phase: "sent" | "settled" | "timeout";
  /** Identifies the request across its phases (per engine). */
  requestId: number;
  method: DevtoolsRequestMethod;
  /** The entity (push / pull / delete). */
  entityName?: string;
  id?: string;
  /** The network request tag, when there is one. */
  tag?: string;
  /** `sent` (push / pull / delete): the versionId the request is based on. */
  baseVersionId?: string | null;
  /** `sent` (push): how many operations it sends. */
  operationCount?: number;
  /** `sent` (push): the client operation ids of the sent operations (ADR-0007). */
  operationIds?: string[];
  /** `sent` (push): whether the ids are on the wire (ADR-0012). */
  operationIdsSent?: boolean;
  /** `settled`: whether the promise resolved. */
  ok?: boolean;
  /** `settled` with `ok: false`: the error, sanitized (with the `writeResult` mark). */
  error?: SyncErrorSummary;
  /** `settled` with `ok: true` (push / pull): the shape of the result. */
  result?: DevtoolsResultSummary;
  /** `timeout`: the timeout (ms). */
  timeoutMs?: number;
  /**
   * The operations sent (`sent`, push) or the result (`settled`, push /
   * pull), by reference. Never for login / logout.
   */
  data?: unknown;
};

/** What a push / pull result was, without the entity. */
export type DevtoolsResultSummary = {
  /** The result carries the whole entity (`hasEntity`). */
  hasEntity?: boolean;
  /** The number of operations it carries (`operations`). */
  operationCount?: number;
  versionId?: string | null;
  /** ADR-0012: the sent ids the server applied now. */
  appliedOperationIds?: string[];
  /** ADR-0012: the sent ids the server had applied already (duplicates). */
  duplicateOperationIds?: string[];
};

/**
 * The engine's lineage of an entity was renewed (follow, unfollow, delete,
 * resolveUnknown, a replaced user), or of every entity (no `entityName`:
 * logout / reset). Responses of the older lineage are discarded.
 */
export type DevtoolsLineageEvent = {
  type: "lineage";
  entityName?: string;
  id?: string;
};

/**
 * A push / delete of unknown result (ADR-0009) was registered (`set`: it
 * blocks the pushes of its entity) or removed (`cleared`).
 */
export type DevtoolsUnknownBlockEvent = {
  type: "unknownBlock";
  change: "set" | "cleared";
  entityName: string;
  id: string;
  kind: "push" | "delete";
  /** Whether the server has answered it (a pull may verify it). */
  answered: boolean;
  /** How many commits it sent. */
  sentCommitCount: number;
  /** The trusted operation ids it sent. */
  operationIds: string[];
  baseVersionId?: string;
  /** `cleared`: a resend resolved it (ADR-0012). */
  resolvedByResend?: boolean;
};

/**
 * Operation ids the server is known to have applied were recorded in the
 * engine's registry (`dropConfirmedCommits`, ADR-0007).
 */
export type DevtoolsRegistryEvent = {
  type: "registry";
  entityName: string;
  id: string;
  operationIds: string[];
};

/** The outcome reported for the operation of `tag` (`*WithOutcome`). */
export type DevtoolsOutcomeEvent = {
  type: "outcome";
  tag: string;
  status: "confirmed" | "failed" | "unknown" | "nothing";
  error?: SyncErrorSummary;
  followUpError?: SyncErrorSummary;
};

/**
 * A batch of commits (`commitBatch`, a local transaction; ADR-0020):
 * - `applied`: written in one write (delivered right after it);
 * - `aborted`: refused, nothing written (`reason`: `"lineage"`, a logout /
 *   reset or a renewed lineage of a touched entity since the transaction
 *   started; `"invalid"`, a commit could not be planned, see `error`).
 * The operations are only under `data` (by reference), in commit order.
 */
export type DevtoolsTransactionEvent = {
  type: "transaction";
  phase: "applied" | "aborted";
  /** The commits, in order (no operation). */
  commits: { entityName: string; id: string; operationId?: string }[];
  reason?: "lineage" | "invalid";
  error?: SyncErrorSummary;
  /** The operations of the commits, in order, by reference. */
  data?: unknown;
};

/** A sync event (ADR-0015), in order with the other events. */
export type DevtoolsSyncEvent = { type: "sync"; event: SyncEvent };

/**
 * A save / clear of `createPersistence` (ADR-0014; `onDevtoolsEvent` of
 * the `Persistence`): `start` when the adapter is called, then `done` or
 * `failed` (the error, sanitized). Never the snapshot itself.
 */
export type DevtoolsPersistenceEvent = {
  type: "persistence";
  action: "save" | "clear";
  phase: "start" | "done" | "failed";
  error?: SyncErrorSummary;
};

/** A read-only view of the engine's in-memory records (`getDevtoolsSnapshot`). */
export type DevtoolsSnapshot = {
  /** The pushes / deletes of unknown result still registered. */
  unknownBlocks: Omit<DevtoolsUnknownBlockEvent, "type" | "change">[];
  /** The entities with a push in flight. */
  inFlight: { entityName: string; id: string; commitCount: number }[];
  /** Whether the server has proven that it deduplicates (ADR-0012). */
  serverDeduplicates: boolean;
};

/**
 * The developer-tool events of one engine. Events are queued and delivered
 * at points where the engine holds no state it read (right after a write,
 * when an operation ends, or in a microtask of their own), so that a
 * listener never runs inside the engine's computation of a write. With no
 * listener, nothing is built or queued (`active`).
 */
export class DevtoolsHub {
  private listeners = new Set<(event: DevtoolsEvent) => void>();
  private pending: DevtoolsEvent[] = [];
  private scheduled = false;
  private nextOperationId = 0;
  private nextRequestId = 0;

  constructor(
    private readonly onListenerError: (
      error: unknown
    ) => void = reportListenerError
  ) {}

  /** Whether anything listens: callers build events only then. */
  get active(): boolean {
    return this.listeners.size > 0;
  }

  operationId(): number {
    return ++this.nextOperationId;
  }

  requestId(): number {
    return ++this.nextRequestId;
  }

  /** Queues an event, delivered at the next flush (at the latest in a microtask). */
  queue(event: DevtoolsEvent): void {
    if (!this.active) return;
    this.pending.push(event);
    if (this.scheduled) return;
    this.scheduled = true;
    void Promise.resolve().then(() => {
      this.scheduled = false;
      this.flush();
    });
  }

  /** Delivers the queued events. */
  flush(): void {
    while (this.pending.length > 0) {
      const events = this.pending;
      this.pending = [];
      for (const event of events) this.emit(event);
    }
  }

  subscribe(listener: (event: DevtoolsEvent) => void): () => void {
    const wrapped = (event: DevtoolsEvent) => listener(event);
    this.listeners.add(wrapped);
    return () => {
      this.listeners.delete(wrapped);
      if (this.listeners.size === 0) this.pending = [];
    };
  }

  private emit(event: DevtoolsEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (error) {
        this.reportError(error);
      }
    }
  }

  /** Reports an exception of a listener or of the instrumentation. */
  reportError(error: unknown): void {
    try {
      this.onListenerError(error);
    } catch (reportError) {
      try {
        reportListenerError(reportError);
      } catch {
        // Nothing more can be done.
      }
    }
  }
}

/** `DevtoolsResultSummary` of a push / pull result. */
export function summarizeResult(result: unknown): DevtoolsResultSummary {
  try {
    return summarizeResultOf(result);
  } catch {
    // A result that cannot be read (e.g. a getter that throws).
    return {};
  }
}

function summarizeResultOf(result: unknown): DevtoolsResultSummary {
  if (result == null || typeof result !== "object") return {};
  const r = result as {
    hasEntity?: unknown;
    operations?: unknown;
    versionId?: unknown;
    appliedOperationIds?: unknown;
    duplicateOperationIds?: unknown;
  };
  const summary: DevtoolsResultSummary = {};
  if (r.hasEntity !== undefined) {
    summary.hasEntity = r.hasEntity === 1 || r.hasEntity === true;
  }
  if (Array.isArray(r.operations)) summary.operationCount = r.operations.length;
  if (typeof r.versionId === "string" || r.versionId === null) {
    summary.versionId = r.versionId;
  }
  if (isStrings(r.appliedOperationIds)) {
    summary.appliedOperationIds = [...r.appliedOperationIds];
  }
  if (isStrings(r.duplicateOperationIds)) {
    summary.duplicateOperationIds = [...r.duplicateOperationIds];
  }
  return summary;
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}
