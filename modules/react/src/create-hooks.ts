import type { DependencyList, ReactElement, ReactNode } from "react";
import type {
  EntityNameOf,
  GeneralTypeMap,
  LocalStateOf,
  ResponseEntityOf,
} from "@phenylene/interfaces";
import { PhenylProvider, usePhenylClient } from "./context.js";
import {
  useEntities,
  useEntity,
  useSelector,
  useSession,
  useSyncStatus,
} from "./local-hooks.js";
import type { SyncStatus, UseEntityResult } from "./local-hooks.js";
import {
  useCommand,
  useDelete,
  usePush,
  useQuery,
  useResolveUnknown,
} from "./network-hooks.js";
import type {
  OperationOutcome,
  SyncConflict,
  Transaction,
  TransactionOptions,
  TransactionResult,
} from "@phenylene/sync-client";
import { useTransaction } from "./transaction-hooks.js";
import { useConflicts } from "./conflict-hooks.js";
import type {
  CommandResult,
  CommandState,
  OutcomeCommandState,
  QueryResult,
  UseQueryOptions,
} from "./network-hooks.js";
import type { PhenylReactClient } from "./types.js";

/** The hooks typed for one TypeMap (and client type), see `createPhenylHooks`. */
export interface PhenylHooks<
  TM extends GeneralTypeMap,
  C extends PhenylReactClient<TM>,
> {
  PhenylProvider(props: { client: C; children?: ReactNode }): ReactElement;
  usePhenylClient(): C;
  useEntity<EN extends EntityNameOf<TM>>(
    entityName: EN,
    id: string | null | undefined
  ): UseEntityResult<TM, EN>;
  useEntities<EN extends EntityNameOf<TM>>(
    entityName: EN
  ): readonly ResponseEntityOf<TM, EN>[];
  useEntities<EN extends EntityNameOf<TM>>(
    entityName: EN,
    ids: readonly string[]
  ): readonly (ResponseEntityOf<TM, EN> | undefined)[];
  useSelector<T>(
    selector: (state: LocalStateOf<TM>) => T,
    isEqual?: (a: T, b: T) => boolean
  ): T;
  useSession(): NonNullable<LocalStateOf<TM>["session"]> | null;
  useSyncStatus(): SyncStatus;
  useSyncStatus<EN extends EntityNameOf<TM>>(
    entityName: EN,
    id?: string | null
  ): SyncStatus;
  useQuery<T>(
    fn: (client: C) => Promise<T>,
    deps: DependencyList,
    options?: UseQueryOptions
  ): QueryResult<T>;
  useCommand<A extends unknown[], T>(
    fn: (client: C, ...args: A) => Promise<T>
  ): [(...args: A) => Promise<CommandResult<T>>, CommandState<T>];
  usePush<EN extends EntityNameOf<TM>>(
    entityName: EN,
    id: string
  ): [() => Promise<CommandResult<OperationOutcome>>, OutcomeCommandState];
  useDelete<EN extends EntityNameOf<TM>>(
    entityName: EN,
    id: string
  ): [() => Promise<CommandResult<OperationOutcome>>, OutcomeCommandState];
  useResolveUnknown<EN extends EntityNameOf<TM>>(
    entityName: EN,
    id: string
  ): [
    (mode: "retry" | "discard") => Promise<CommandResult<void>>,
    CommandState<void>,
  ];
  useConflicts(): readonly SyncConflict[];
  useConflicts<EN extends EntityNameOf<TM>>(
    entityName: EN,
    id?: string | null
  ): readonly SyncConflict[];
  /** See `useTransaction` (ADR-0020); `tx` typed with the TypeMap. */
  useTransaction<A extends unknown[], R>(
    fn: (tx: Transaction<TM>, ...args: A) => R | PromiseLike<R>,
    options?: TransactionOptions
  ): [
    (...args: A) => Promise<CommandResult<TransactionResult<TM, R>>>,
    CommandState<TransactionResult<TM, R>>,
  ];
}

/**
 * The hooks typed for the TypeMap `TM` (entity names are checked and entity
 * types inferred) and the client type `C` (what `useQuery` / `useCommand`
 * receive; default the minimal `PhenylReactClient<TM>`):
 *
 * ```ts
 * export const { PhenylProvider, useEntity, useQuery } =
 *   createPhenylHooks<TypeMap, PhenylClient<TypeMap>>();
 * ```
 *
 * All hook sets share one React context: the functions are the generic
 * hooks of this package, only typed.
 */
export function createPhenylHooks<
  TM extends GeneralTypeMap,
  C extends PhenylReactClient<TM> = PhenylReactClient<TM>,
>(): PhenylHooks<TM, C> {
  return {
    PhenylProvider: PhenylProvider as PhenylHooks<TM, C>["PhenylProvider"],
    usePhenylClient: usePhenylClient as () => C,
    useEntity,
    useEntities: useEntities as PhenylHooks<TM, C>["useEntities"],
    useSelector,
    useSession,
    useSyncStatus,
    useQuery,
    useCommand,
    usePush,
    useDelete,
    useResolveUnknown,
    useConflicts,
    useTransaction: useTransaction as PhenylHooks<TM, C>["useTransaction"],
  };
}
