/**
 * Local transactions (ADR-0020): several commits, on one or several
 * entities, applied to the LocalState in one write (one notification, one
 * `phenyl/assign`), or not at all. Nothing is pushed and nothing changes on
 * the wire: once applied, the commits are ordinary commits.
 */
import { GeneralUpdateOperation, update } from "sp2";
import {
  CommitActionPayload,
  CommitBatchActionPayload,
  CommitBatchCommit,
  EntityNameOf,
  GeneralTypeMap,
  LocalStateOf,
  ResponseEntityOf,
} from "@phenylene/interfaces";
import { entityKey } from "./keyed-queue.js";
import { LocalStateFinder } from "./local-state-finder.js";

/**
 * A transaction was refused and nothing was written:
 * - `"lineage"`: a logout / reset happened since the transaction started,
 *   or an entity it touched was followed again, unfollowed, deleted or
 *   replaced (its commits were based on a LocalState that is gone);
 * - `"invalid"`: a commit could not be planned on the current state (the
 *   entity is not followed, sp2 throws on the operation, or its operation
 *   id is not usable); `cause` is the error.
 */
export class TransactionAbortedError extends Error {
  readonly name = "TransactionAbortedError";
  constructor(
    readonly reason: "lineage" | "invalid",
    message: string,
    readonly cause?: unknown
  ) {
    super(message);
  }
}

/**
 * The writer threw while writing the batch (e.g. a Redux store subscriber
 * threw after the reducer had run). `applied` tells whether the write
 * landed: when `true`, every commit of the batch is in the LocalState (do
 * not commit them again); when `false`, none is. `cause` is the writer's
 * exception.
 */
export class TransactionWriteError extends Error {
  readonly name = "TransactionWriteError";
  constructor(
    readonly applied: boolean,
    readonly cause: unknown,
    readonly commits: readonly {
      entityName: string;
      id: string;
      operationId: string;
    }[]
  ) {
    super(
      `The writer threw while writing a transaction (${
        applied ? "the batch was applied" : "nothing was applied"
      })`
    );
  }
}

/** Whether `error` is a `TransactionAbortedError` (of any copy of the package). */
export function isTransactionAbortedError(
  error: unknown
): error is TransactionAbortedError {
  return (
    error instanceof TransactionAbortedError ||
    (error instanceof Error && error.name === "TransactionAbortedError")
  );
}

/** Whether `error` is a `TransactionWriteError` (of any copy of the package). */
export function isTransactionWriteError(
  error: unknown
): error is TransactionWriteError {
  return (
    error instanceof TransactionWriteError ||
    (error instanceof Error && error.name === "TransactionWriteError")
  );
}

/** The `tx` given to the callback of `transaction`. */
export interface Transaction<TM extends GeneralTypeMap> {
  /**
   * Records a commit of the transaction and returns its operation id
   * (ADR-0007). Checked at once against the in-transaction view: throws
   * (and records nothing) when the entity is not followed or sp2 throws on
   * the operation. Throws once the callback has settled, and throws
   * `TransactionAbortedError` (`"lineage"`) once a logout / reset happened
   * or a touched entity's lineage was renewed since the transaction began.
   */
  commit<EN extends EntityNameOf<TM>>(payload: CommitActionPayload<EN>): string;
  /**
   * The entity as the transaction sees it: its current head with this
   * transaction's commits applied, or `undefined` when it is not followed.
   * Read from the store at each call. Throws as `commit` does (closed, or
   * the lineage abort).
   */
  get<EN extends EntityNameOf<TM>>(
    entityName: EN,
    id: string
  ): ResponseEntityOf<TM, EN> | undefined;
}

/** A commit of an applied transaction. */
export type TransactionCommit<EN extends string = string> = {
  entityName: EN;
  id: string;
  operationId: string;
};

/** What `transaction` resolves with. */
export type TransactionResult<TM extends GeneralTypeMap, R> = {
  /** What the callback returned (or its promise fulfilled with). */
  value: R;
  /** The commits, in commit order. Empty when nothing was committed. */
  commits: readonly TransactionCommit<EntityNameOf<TM>>[];
  /** The distinct entities committed to, in first-commit order. */
  entities: readonly { entityName: EntityNameOf<TM>; id: string }[];
};

/**
 * Options of `transaction`. `push` is reserved: only `"none"` (the
 * default; nothing is pushed) is accepted now. Other values (planned:
 * `"perEntity"`, `"atomic"` with a server-side atomic push, ADR-0020) make
 * `transaction` reject before the callback runs.
 */
export type TransactionOptions = {
  push?: "none";
};

/**
 * What a client gives `runTransaction`: the engine's operation id
 * generator and lineage marks (`transactionSupport`; `undefined` when the
 * engine cannot run transactions, e.g. an older `@phenylene/redux`
 * middleware), and the batch write (`commitBatch`).
 */
export interface TransactionTarget<TM extends GeneralTypeMap> {
  getState(): LocalStateOf<TM>;
  transactionSupport(): TransactionSupport | undefined;
  commitBatch(
    payload: CommitBatchActionPayload<EntityNameOf<TM>>
  ): Promise<unknown>;
}

/** See `TransactionTarget`. */
export interface TransactionSupport {
  /** A new operation id (the engine's `createOperationId`). */
  createOperationId(): string;
  /** The current session (epoch). */
  session(): number;
  /** The current lineage (generation) of the entity. */
  lineageOf(entityName: string, id: string): string;
}

/**
 * Runs `fn` as a local transaction on `target` (ADR-0020); the
 * implementation of `PhenylClient.transaction` and of the Redux-backed
 * client's `transaction`.
 *
 * The commits are recorded while `fn` runs and written once it has settled,
 * in one `commitBatch`, planned on the state at that time: a synchronous
 * `fn` is applied before `runTransaction` returns. Nothing is written when
 * `fn` throws or rejects (rejects with its error), or when the batch is
 * refused (`TransactionAbortedError`).
 */
export function runTransaction<TM extends GeneralTypeMap, R>(
  target: TransactionTarget<TM>,
  fn: (tx: Transaction<TM>) => R | PromiseLike<R>,
  options?: TransactionOptions
): Promise<TransactionResult<TM, R>> {
  try {
    checkOptions(options);
    if (typeof fn !== "function") {
      throw new TypeError("transaction: the callback must be a function");
    }
  } catch (e) {
    return Promise.reject(e);
  }
  const support = target.transactionSupport();
  if (support === undefined) {
    return Promise.reject(
      new Error(
        "transaction: this client's engine does not support transactions (e.g. the middleware of an older @phenylene/redux); nothing was committed."
      )
    );
  }
  const session = support.session();
  const intents: Required<
    Pick<
      CommitBatchCommit<EntityNameOf<TM>>,
      "entityName" | "id" | "operation" | "operationId"
    >
  >[] = [];
  const lineage = new Map<
    string,
    { entityName: EntityNameOf<TM>; id: string; generation: string }
  >();
  let open = true;

  const assertOpen = () => {
    if (!open) {
      throw new Error(
        "transaction: the transaction is closed (its callback has settled)"
      );
    }
  };
  /**
   * Captures the entity's lineage on first touch. Throws the lineage abort
   * as soon as the session or a touched entity's lineage has changed: the
   * transaction can no longer be applied, so `tx` says so at once rather
   * than with an unrelated error (e.g. "No entity found" after a reset).
   */
  const touch = (entityName: EntityNameOf<TM>, id: string) => {
    const key = entityKey(entityName, id);
    if (!lineage.has(key)) {
      lineage.set(key, {
        entityName,
        id,
        generation: support.lineageOf(entityName, id),
      });
    }
    const renewed =
      support.session() !== session ||
      [...lineage.values()].some(
        (e) => support.lineageOf(e.entityName, e.id) !== e.generation
      );
    if (renewed) {
      throw new TransactionAbortedError(
        "lineage",
        "transaction: the LocalState was reset, or an entity of the transaction was followed again, unfollowed or deleted, since the transaction started; nothing will be committed"
      );
    }
  };
  /** The head with this transaction's commits; undefined when not followed. */
  const viewOf = (entityName: EntityNameOf<TM>, id: string) => {
    const state = target.getState();
    if (!LocalStateFinder.hasEntity(state, { entityName, id })) {
      return undefined;
    }
    let head = LocalStateFinder.getHeadEntity(state, { entityName, id });
    for (const intent of intents) {
      if (intent.entityName === entityName && intent.id === id) {
        head = update(head, intent.operation) as typeof head;
      }
    }
    return head;
  };

  const tx: Transaction<TM> = {
    commit(payload) {
      assertOpen();
      if (typeof payload !== "object" || payload === null) {
        throw new TypeError("transaction: commit takes a commit payload");
      }
      const { entityName, id, operation } = payload;
      touch(entityName, id);
      const head = viewOf(entityName, id);
      if (head === undefined) {
        throw new Error(
          `transaction: commit(). No entity found. entityName: "${entityName}", id: "${id}".`
        );
      }
      // Throws as sp2 would when the commit is applied.
      update(head, operation as GeneralUpdateOperation);
      const operationId = support.createOperationId();
      intents.push({ entityName, id, operation, operationId });
      return operationId;
    },
    get<EN extends EntityNameOf<TM>>(entityName: EN, id: string) {
      assertOpen();
      touch(entityName, id);
      return viewOf(entityName, id) as ResponseEntityOf<TM, EN> | undefined;
    },
  };

  const finish = (value: R): Promise<TransactionResult<TM, R>> => {
    open = false;
    const commits = intents.map(({ entityName, id, operationId }) => ({
      entityName,
      id,
      operationId,
    }));
    const entities: { entityName: EntityNameOf<TM>; id: string }[] = [];
    const seen = new Set<string>();
    for (const { entityName, id } of commits) {
      const key = entityKey(entityName, id);
      if (seen.has(key)) continue;
      seen.add(key);
      entities.push({ entityName, id });
    }
    const result: TransactionResult<TM, R> = { value, commits, entities };
    if (intents.length === 0) return Promise.resolve(result);
    let written: Promise<unknown>;
    try {
      written = target.commitBatch({
        commits: intents,
        lineage: { session, entities: [...lineage.values()] },
      });
    } catch (e) {
      return Promise.reject(e);
    }
    return Promise.resolve(written).then(() => result);
  };
  const fail = (error: unknown): never => {
    open = false;
    throw error;
  };

  let returned: R | PromiseLike<R>;
  try {
    returned = fn(tx);
  } catch (e) {
    open = false;
    return Promise.reject(e);
  }
  if (isThenable(returned)) {
    return Promise.resolve(returned).then(finish, fail);
  }
  return finish(returned as R);
}

function checkOptions(options: TransactionOptions | undefined): void {
  if (options === undefined) return;
  if (typeof options !== "object" || options === null) {
    throw new TypeError("transaction: options must be an object");
  }
  const { push } = options as { push?: unknown };
  if (push !== undefined && push !== "none") {
    throw new RangeError(
      `transaction: push must be "none" (other values are reserved), got ${String(
        push
      )}`
    );
  }
}

function isThenable<T>(value: unknown): value is PromiseLike<T> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}
