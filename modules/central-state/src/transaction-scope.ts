import {
  BaseEntityClient,
  DbClient,
  GeneralAuthCommandMap,
  GeneralDbClient,
  GeneralEntityMap,
  GeneralSessionClient,
} from "@phenylene/interfaces";
import { createServerError } from "@phenylene/utils";
import {
  PhenylSessionClient,
  PhenylSessionEntityMap,
} from "./session-client.js";

type DbMethod = Exclude<keyof GeneralDbClient, "attemptTransaction">;

/** Exhaustive by type: a method added to an interface must be listed. */
const DB_METHODS: Record<DbMethod, true> = {
  find: true,
  findOne: true,
  get: true,
  getByIds: true,
  insertOne: true,
  insertMulti: true,
  insertAndGet: true,
  insertAndGetMulti: true,
  replaceOne: true,
  updateById: true,
  updateAndGet: true,
  updateAndFetch: true,
  delete: true,
};

export const ENTITY_METHODS: Record<keyof BaseEntityClient, true> = {
  find: true,
  findOne: true,
  get: true,
  getByIds: true,
  pull: true,
  insertOne: true,
  insertMulti: true,
  insertAndGet: true,
  insertAndGetMulti: true,
  updateById: true,
  updateMulti: true,
  updateAndGet: true,
  updateAndFetch: true,
  push: true,
  delete: true,
};

const SESSION_METHODS: Record<keyof GeneralSessionClient, true> = {
  get: true,
  create: true,
  set: true,
  delete: true,
};

/** An object with the methods `names` of `target`, each called by `around`. */
export function wrapMethods<T extends object>(
  target: T,
  names: Record<string, true>,
  around: <R>(name: string, call: () => Promise<R>) => Promise<R>
): T {
  const methods = target as Record<string, (...args: unknown[]) => any>;
  const wrapped: Record<string, unknown> = {};
  for (const name of Object.keys(names)) {
    wrapped[name] = (...args: unknown[]) =>
      around(name, () => methods[name](...args));
  }
  return wrapped as T;
}

/** NotFound / BadRequest of Phenyl: refused by the DbClient, not failed. */
function isRefusal(e: unknown): boolean {
  const { at, type } = (e ?? {}) as { at?: unknown; type?: unknown };
  return at === "server" && (type === "NotFound" || type === "BadRequest");
}

function misuse(message: string): Error {
  return createServerError(`Transaction: ${message}`, "InternalServer");
}

/**
 * A rejection that is not reported as unhandled when the caller does not
 * await it, which would end the process: whoever refuses reports it in
 * another way (it makes the transaction fail, or logs).
 */
function refuse(error: unknown): Promise<never> {
  const refused = Promise.reject(error);
  refused.catch(() => {});
  return refused;
}

/**
 * One attempt of a transaction: which operation of `tx` is running, and the
 * first failure after which the attempt must not commit.
 */
export class TransactionScope {
  closed = false;
  /** The attempt must be undone, whatever the callback does. */
  failure: { error: unknown } | undefined;
  /** `failure` is a push lock held by another push: worth another attempt. */
  lockHeld = false;
  private active: Promise<unknown> | undefined;

  fail(error: unknown): void {
    this.failure ??= { error };
  }

  /** Fails the attempt because of a mistake in the callback. */
  refuseMisuse(message: string): Promise<never> {
    const error = misuse(message);
    this.fail(error);
    return refuse(error);
  }

  /** Fails the attempt because another push holds the lock of an entity. */
  failLocked(entityName: string, id: string): never {
    const error = createServerError(
      `Cannot use an entity locked by a push.\nentityName: ${entityName}\nid: ${id}`,
      "InternalServer"
    );
    if (this.failure === undefined) this.lockHeld = true;
    this.fail(error);
    throw error;
  }

  /**
   * Runs a call that the callback makes. One at a time: MongoDB does not
   * support parallel operations in a transaction (and does not report them).
   *
   * Not async: the promise returned is the one `close` marks as handled.
   */
  operation<R>(name: string, call: () => Promise<R>): Promise<R> {
    if (this.closed) {
      const error = misuse(
        `"${name}" was called after the transaction had ended. Nothing was executed.`
      );
      // The transaction can no longer report it.
      // eslint-disable-next-line no-console
      console.error(error);
      return refuse(error);
    }
    if (this.active !== undefined) {
      return this.refuseMisuse(
        `"${name}" was called while another operation was running. Await each call of "tx" before the next one (no Promise.all).`
      );
    }
    if (this.failure !== undefined) return refuse(this.failure.error);
    const running = (async () => {
      // `active` is set first, whatever `call` does (a synchronous throw).
      await undefined;
      try {
        return await call();
      } catch (e) {
        // The transaction reports it, awaited or not (see `refuse`).
        if (this.failure !== undefined) this.active?.catch(() => {});
        throw e;
      } finally {
        this.active = undefined;
      }
    })();
    this.active = running;
    return running;
  }

  /**
   * Runs a call to the DbClient. Once the database has reported an error,
   * the transaction is lost: the error is kept (with its labels), and
   * nothing more is sent, since the next errors would hide the first one.
   */
  async database<R>(call: () => Promise<R>): Promise<R> {
    if (this.failure !== undefined) throw this.failure.error;
    try {
      return await call();
    } catch (e) {
      if (!isRefusal(e)) this.fail(e);
      throw e;
    }
  }

  /** Refuses further calls, and waits for one that is still running. */
  async close(callbackSucceeded: boolean): Promise<void> {
    this.closed = true;
    const { active } = this;
    if (active === undefined) return;
    if (callbackSucceeded) {
      this.fail(
        misuse(
          `the callback returned while an operation was running. Await every call of "tx".`
        )
      );
    }
    // Its failure is not an unhandled rejection: the transaction rejects.
    await active.catch(() => {});
  }
}

/** `db` whose errors are recorded in `scope`. */
export function recordDatabaseErrors<M extends GeneralEntityMap>(
  db: DbClient<M>,
  scope: TransactionScope
): DbClient<M> {
  return wrapMethods(db, DB_METHODS, (_name, call) => scope.database(call));
}

/** What `tx.getDbClient()` returns. */
export function guardDbClient<M extends GeneralEntityMap>(
  db: DbClient<M>,
  scope: TransactionScope
): DbClient<M> {
  return wrapMethods(db, DB_METHODS, (name, call) =>
    scope.operation(name, call)
  );
}

class TransactionSessionClient<
  AM extends GeneralAuthCommandMap,
> extends PhenylSessionClient<AM> {
  protected async discardExpired(id: string): Promise<void> {
    await this.delete(id);
  }
}

/** What `tx.createSessionClient()` returns. */
export function createTransactionSessionClient<
  AM extends GeneralAuthCommandMap,
>(
  db: DbClient<PhenylSessionEntityMap>,
  scope: TransactionScope
): PhenylSessionClient<AM> {
  return wrapMethods(
    new TransactionSessionClient<AM>(db),
    SESSION_METHODS,
    (name, call) => scope.operation(name, call)
  );
}

/** The transaction whose callback is running, and the one it runs in. */
type RunningTransaction = {
  scope: TransactionScope;
  dbClient: object;
  outer: RunningTransaction | undefined;
};

type AsyncContext<T> = {
  getStore(): T | undefined;
  run<R>(store: T, fn: () => R): R;
};

/**
 * Tells whether code runs inside the callback of a transaction. Taken from
 * `process.getBuiltinModule` (Node.js 20.16 or later), not imported: this
 * package is also bundled for browsers (with memory-db), where there is no
 * detection.
 */
const runningTransaction:
  AsyncContext<RunningTransaction | undefined> | undefined = (() => {
  const { process } = globalThis as {
    process?: { getBuiltinModule?: (id: string) => any };
  };
  const AsyncLocalStorage =
    process?.getBuiltinModule?.("node:async_hooks")?.AsyncLocalStorage;
  return AsyncLocalStorage == null ? undefined : new AsyncLocalStorage();
})();

/** Runs the callback `fn` of a transaction of `dbClient`. */
export async function runCallback<R>(
  scope: TransactionScope,
  dbClient: object,
  fn: () => Promise<R>
): Promise<R> {
  if (runningTransaction === undefined) return fn();
  const outer = runningTransaction.getStore();
  return runningTransaction.run({ scope, dbClient, outer }, fn);
}

/** Runs `fn`, and all it starts, as if no transaction were running. */
export function runOutsideTransaction<R>(fn: () => R): R {
  if (runningTransaction?.getStore() === undefined) return fn();
  return runningTransaction.run(undefined, fn);
}

/**
 * Makes the methods `names` of an ordinary entity client refuse a call made
 * inside the callback of a transaction of the same DbClient, to which it
 * would not belong. The transaction fails too, even if the callback catches
 * the error.
 *
 * Wrapped from outside, since the promise that the caller gets must be the
 * one of `refuse`: an async method would return another one.
 */
export function refuseInsideTransaction(
  prototype: object,
  names: string[]
): void {
  const methods = prototype as Record<
    string,
    (this: { dbClient: object }, ...args: unknown[]) => unknown
  >;
  for (const name of names) {
    const method = methods[name];
    Object.defineProperty(prototype, name, {
      configurable: true,
      writable: true,
      enumerable: false,
      value(this: { dbClient: object }, ...args: unknown[]) {
        const scope = openTransactionOf(this.dbClient);
        if (scope === undefined) return method.apply(this, args);
        return scope.refuseMisuse(
          `"${name}" of the outer entity client was called inside the callback of a transaction, to which it would not belong. Use "tx" instead (transactions cannot be nested). ` +
            `If the call does not come from the callback, something shared (a queue, a cached initialization) was started in it and still runs in its async context: start it with "entityClient.outsideTransaction(() => ...)".`
        );
      },
    });
  }
}

/** The transaction of `dbClient` in whose callback this code runs. */
function openTransactionOf(dbClient: object): TransactionScope | undefined {
  for (
    let running = runningTransaction?.getStore();
    running !== undefined;
    running = running.outer
  ) {
    if (running.dbClient === dbClient && !running.scope.closed) {
      return running.scope;
    }
  }
  return undefined;
}
