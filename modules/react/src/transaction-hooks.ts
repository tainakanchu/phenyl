import type { GeneralTypeMap } from "@phenylene/interfaces";
import type {
  Transaction,
  TransactionOptions,
  TransactionResult,
} from "@phenylene/sync-client";
import { useCommand } from "./network-hooks.js";
import type { CommandResult, CommandState } from "./network-hooks.js";
import type { AnyPhenylReactClient } from "./types.js";

/**
 * A client that can run local transactions (ADR-0020): `PhenylClient` of
 * `@phenylene/sync-client` and the Redux-backed client of `@phenylene/redux`.
 * Not required by `PhenylReactClient`: `useTransaction` on a client without
 * `transaction` resolves `{ ok: false }`.
 */
export interface PhenylTransactionClient<TM extends GeneralTypeMap> {
  transaction<R>(
    fn: (tx: Transaction<TM>) => R | PromiseLike<R>,
    options?: TransactionOptions
  ): Promise<TransactionResult<TM, R>>;
}

/**
 * Wraps a local transaction for event handlers, as `useCommand` does:
 * `const [run, state] = useTransaction((tx, ...args) => { tx.commit(...) })`.
 *
 * `run(...args)` runs `client.transaction((tx) => fn(tx, ...args), options)`
 * and resolves with `{ ok: true, data: { value, commits, entities } }`, or
 * `{ ok: false, error }`; it never rejects. `ok: false` means nothing was
 * applied (`fn` threw, the batch was refused, the client has no
 * `transaction`), except for a `TransactionWriteError` whose `applied` is
 * `true`: the writer threw after the batch landed (e.g. a throwing Redux
 * subscriber), so do not retry it. The
 * commits are applied in one write, so subscribed components re-render
 * once and never see part of the batch. Nothing is pushed (ADR-0020).
 * `fn` and `options` are read at each call (the latest render's).
 */
export function useTransaction<
  A extends unknown[],
  R,
  TM extends GeneralTypeMap = GeneralTypeMap,
>(
  fn: (tx: Transaction<TM>, ...args: A) => R | PromiseLike<R>,
  options?: TransactionOptions
): [
  (...args: A) => Promise<CommandResult<TransactionResult<TM, R>>>,
  CommandState<TransactionResult<TM, R>>,
] {
  return useCommand((client: AnyPhenylReactClient, ...args: A) => {
    const target = client as Partial<PhenylTransactionClient<TM>>;
    if (typeof target.transaction !== "function") {
      return Promise.reject(
        new TypeError(
          "useTransaction: the client given to PhenylProvider has no transaction() (use a PhenylClient or a Redux-backed client of this version)"
        )
      );
    }
    return target.transaction<R>((tx) => fn(tx, ...args), options);
  });
}
