import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DependencyList } from "react";
import { usePhenylClient } from "./context.js";
import type { AnyPhenylReactClient } from "./types.js";
import type { OperationOutcome, OperationStatus } from "@phenylene/sync-client";

const IDLE = Object.freeze({
  status: "idle" as const,
  data: undefined,
  error: undefined,
});

export type QueryStatus = "idle" | "loading" | "success" | "error";

export type QueryResult<T> = {
  status: QueryStatus;
  /**
   * The result of the last successful run for the current `deps` /
   * `enabled` (kept while a refetch of the same deps runs; reset when they
   * change: the previous deps' data is never shown for new deps).
   */
  data: T | undefined;
  /** The error of the last run for the current `deps`, when it failed. */
  error: unknown;
  isLoading: boolean;
  /**
   * Runs the query again. Resolves when that run has settled (never
   * rejects: see `status` / `error`). Stable for a given client.
   */
  refetch(): Promise<void>;
};

export type UseQueryOptions = {
  /** When false, the query does not run on mount / deps change. Default true. */
  enabled?: boolean;
};

/**
 * Runs `fn(client)` after the component has mounted and whenever `deps`
 * change (never during render). Use it for network fetching, e.g. getting
 * entities and following them; the entities themselves are read with
 * `useEntity` / `useEntities`, which only subscribe to the LocalState.
 *
 * - Results of runs superseded by a newer run (deps changed, refetch) or
 *   finished after unmount are ignored.
 * - Under `<StrictMode>` in development React mounts effects twice, so
 *   `fn` runs twice on mount; the first run's result is ignored. `fn` must
 *   therefore be safe to repeat (pull / follow are).
 * - `fn` is read from the latest render; `deps` decide when it runs.
 * - The result is derived during render for the current `deps` / `enabled`:
 *   from the first render with new deps it is `loading` (or `idle` when
 *   disabled) without data or error, never the previous deps' result.
 */
export function useQuery<
  T,
  C extends AnyPhenylReactClient = AnyPhenylReactClient,
>(
  fn: (client: C) => Promise<T>,
  deps: DependencyList,
  options: UseQueryOptions = {}
): QueryResult<T> {
  const enabled = options.enabled ?? true;
  const client = usePhenylClient<C>();
  const fnRef = useRef(fn);
  useEffect(() => {
    fnRef.current = fn;
  });
  // The identity of what the query is about: a new object whenever the
  // client, `enabled` or `deps` change. The stored state belongs to one key;
  // a state of another key is never shown (see `derive`).
  const key = useMemo((): QueryKey => ({}), [client, enabled, ...deps]);
  const keyRef = useRef(key);
  useEffect(() => {
    keyRef.current = key;
  }, [key]);
  const runId = useRef(0);
  const [state, setState] = useState<StoredQueryState<T>>(() =>
    initialQueryState(key, enabled)
  );

  const run = useCallback(
    async (runKey: QueryKey): Promise<void> => {
      const current = ++runId.current;
      setState((s) =>
        s.key === runKey && s.status === "loading"
          ? s
          : {
              key: runKey,
              status: "loading",
              // Only a refetch of the same key keeps the data.
              data: s.key === runKey ? s.data : undefined,
              error: undefined,
            }
      );
      try {
        const data = await fnRef.current(client);
        if (current === runId.current) {
          setState({ key: runKey, status: "success", data, error: undefined });
        }
      } catch (error) {
        if (current === runId.current) {
          setState((s) => ({
            key: runKey,
            status: "error",
            data: s.key === runKey ? s.data : undefined,
            error,
          }));
        }
      }
    },
    [client]
  );
  const refetch = useCallback(() => run(keyRef.current), [run]);

  useEffect(() => {
    if (enabled) void run(key);
    return () => {
      // Ignore the results of the runs started so far.
      runId.current++;
    };
  }, [run, key, enabled]);

  // Derived during render: right after a key change (before the effect has
  // started the new run), the state of the previous key is not shown.
  const shown = state.key === key ? state : initialQueryState<T>(key, enabled);
  return useMemo(
    () => ({
      status: shown.status,
      data: shown.data,
      error: shown.error,
      isLoading: shown.status === "loading",
      refetch,
    }),
    [shown.status, shown.data, shown.error, refetch]
  );
}

type QueryKey = Record<string, never>;

type StoredQueryState<T> = {
  key: QueryKey;
  status: QueryStatus;
  data: T | undefined;
  error: unknown;
};

function initialQueryState<T>(
  key: QueryKey,
  enabled: boolean
): StoredQueryState<T> {
  return {
    key,
    status: enabled ? "loading" : "idle",
    data: undefined,
    error: undefined,
  };
}

export type CommandStatus = "idle" | "running" | "success" | "error";

export type CommandState<T> = {
  status: CommandStatus;
  data: T | undefined;
  error: unknown;
  isRunning: boolean;
  /** Back to `idle` (ignores the result of a running call). */
  reset(): void;
};

export type CommandResult<T> =
  { ok: true; data: T } | { ok: false; error: unknown };

/**
 * Wraps an explicit operation (push, a custom command, login, ...) for
 * event handlers: `const [run, state] = useCommand(fn)`.
 *
 * - `run(...args)` calls `fn(client, ...args)` and resolves with
 *   `{ ok, data | error }`; it never rejects (safe to call from an event
 *   handler without `.catch`). `run` is stable for a given client.
 * - `state` follows the latest call; results of earlier calls, of calls
 *   made before `reset()`, or finished after unmount do not update it.
 * - Nothing runs on render or on mount.
 * - `ok` / `error` only reflect whether `fn` rejected. `@phenylene/sync-client`'s
 *   push / commitAndPush / repush / delete / login do not reject on a
 *   network failure: it is recorded in `state.error` (read it with
 *   `useSyncStatus`), so wrapping them gives `ok: true` for a failed push.
 *   For a push or a delete, use `usePush` / `useDelete` instead (they tell
 *   confirmed / failed / unknown / nothing), or wrap the client's
 *   `pushWithOutcome` etc. and read `data.status`.
 */
export function useCommand<
  A extends unknown[],
  T,
  C extends AnyPhenylReactClient = AnyPhenylReactClient,
>(
  fn: (client: C, ...args: A) => Promise<T>
): [(...args: A) => Promise<CommandResult<T>>, CommandState<T>] {
  const client = usePhenylClient<C>();
  const fnRef = useRef(fn);
  useEffect(() => {
    fnRef.current = fn;
  });
  // No "mounted" guard: a child's mount effect may call `run` before this
  // component's effects ran, and React ignores updates after unmount.
  const callId = useRef(0);
  const [state, setState] = useState<{
    status: CommandStatus;
    data: T | undefined;
    error: unknown;
  }>(IDLE);

  const run = useCallback(
    async (...args: A): Promise<CommandResult<T>> => {
      const current = ++callId.current;
      const isLatest = () => current === callId.current;
      setState((s) => ({
        status: "running",
        data: s.data,
        error: undefined,
      }));
      try {
        const data = await fnRef.current(client, ...args);
        if (isLatest()) setState({ status: "success", data, error: undefined });
        return { ok: true, data };
      } catch (error) {
        if (isLatest()) {
          setState((s) => ({ status: "error", data: s.data, error }));
        }
        return { ok: false, error };
      }
    },
    [client]
  );

  const reset = useCallback(() => {
    callId.current++;
    setState(IDLE);
  }, []);

  const commandState = useMemo(
    () => ({ ...state, isRunning: state.status === "running", reset }),
    [state, reset]
  );
  return [run, commandState];
}

export type OutcomeCommandStatus =
  "idle" | "running" | OperationStatus | "error";

/** The state of `usePush` / `useDelete`. */
export type OutcomeCommandState = {
  /**
   * `idle` / `running`; once the latest call has finished, the outcome's
   * status (`confirmed` / `failed` / `unknown` / `nothing`, see
   * `OperationOutcome` of `@phenylene/sync-client`), or `error` when the call
   * rejected (e.g. an entity that was never followed, a client without the
   * outcome methods).
   */
  status: OutcomeCommandStatus;
  /** The outcome of the latest finished call (kept while a call runs). */
  outcome: OperationOutcome | undefined;
  /**
   * `failed` / `unknown`: the outcome's error; `error`: the rejection;
   * otherwise undefined (for `confirmed`, see `outcome.followUpError`).
   */
  error: unknown;
  isRunning: boolean;
  /** Back to `idle` (ignores the result of a running call). */
  reset(): void;
};

/** The client methods `usePush` / `useDelete` call (`PhenylClient` has them). */
type OutcomeClient = AnyPhenylReactClient & {
  pushWithOutcome?(payload: {
    entityName: string;
    id: string;
  }): Promise<OperationOutcome>;
  deleteWithOutcome?(payload: {
    entityName: string;
    id: string;
  }): Promise<OperationOutcome>;
};

type StoredOutcomeState = {
  /** The entity the call was about (`outcomeKey`). */
  key: string;
  status: OutcomeCommandStatus;
  outcome: OperationOutcome | undefined;
  error: unknown;
};

/** The identity of what an outcome command is about. */
function outcomeKey(entityName: string, id: string): string {
  return JSON.stringify([entityName, id]);
}

/**
 * `useCommand` over an outcome method of the client, keyed by the entity
 * (as `useQuery` by its deps): the state shown is that of the latest call
 * for the current `entityName` / `id`; after they change it is `idle` until
 * a call for the new entity is made, and a call for the previous entity
 * that settles later is not shown.
 */
function useOutcomeCommand(
  method: "pushWithOutcome" | "deleteWithOutcome",
  entityName: string,
  id: string
): [() => Promise<CommandResult<OperationOutcome>>, OutcomeCommandState] {
  const client = usePhenylClient<OutcomeClient>();
  const key = outcomeKey(entityName, id);
  const target = useRef({ entityName, id, key });
  useEffect(() => {
    target.current = { entityName, id, key };
  });
  const callId = useRef(0);
  const [state, setState] = useState<StoredOutcomeState>(() => ({
    key,
    ...IDLE_OUTCOME,
  }));

  const run = useCallback(async (): Promise<
    CommandResult<OperationOutcome>
  > => {
    const current = ++callId.current;
    const { entityName: name, id: entityId, key: callKey } = target.current;
    const isLatest = () => current === callId.current;
    setState((s) => ({
      key: callKey,
      status: "running",
      outcome: s.key === callKey ? s.outcome : undefined,
      error: undefined,
    }));
    try {
      const call = client[method];
      if (typeof call !== "function") {
        throw new TypeError(
          `The client has no ${method} (a PhenylClient of @phenylene/sync-client has it).`
        );
      }
      const outcome = await call.call(client, {
        entityName: name,
        id: entityId,
      });
      if (isLatest()) {
        setState({
          key: callKey,
          status: outcome.status,
          outcome,
          error: outcome.error,
        });
      }
      return { ok: true, data: outcome };
    } catch (error) {
      if (isLatest()) {
        setState((s) => ({
          key: callKey,
          status: "error",
          outcome: s.key === callKey ? s.outcome : undefined,
          error,
        }));
      }
      return { ok: false, error };
    }
  }, [client, method]);

  const reset = useCallback(() => {
    callId.current++;
    setState({ key: target.current.key, ...IDLE_OUTCOME });
  }, []);

  // Derived during render: the state of another entity is never shown.
  const shown = state.key === key ? state : { key, ...IDLE_OUTCOME };
  const outcomeState = useMemo(
    (): OutcomeCommandState => ({
      status: shown.status,
      outcome: shown.outcome,
      error: shown.error,
      isRunning: shown.status === "running",
      reset,
    }),
    [shown.status, shown.outcome, shown.error, reset]
  );
  return [run, outcomeState];
}

const IDLE_OUTCOME = Object.freeze({
  status: "idle" as const,
  outcome: undefined,
  error: undefined,
});

/**
 * Pushes the commits of one entity from an event handler and tells what
 * happened: `const [push, state] = usePush("memo", id)`.
 *
 * - `push()` calls the client's `pushWithOutcome` and resolves with
 *   `{ ok: true, data: outcome }` (or `{ ok: false, error }` when it
 *   rejected); it never rejects. `state.status` is the outcome's status:
 *   `confirmed`, `failed` (handled as not applied: the commits are kept and
 *   can be pushed again; see `OperationOutcome` for client-made failures),
 *   `unknown` (it may have been applied: do not commit again; ADR-0009) or
 *   `nothing` (nothing to push).
 * - As `useCommand`: `state` follows the latest call; calls made before
 *   `reset()` or finished after unmount do not update it. `push` is stable
 *   for a given client and pushes the entity of the latest render.
 * - The state is keyed by `entityName` / `id` (as `useQuery` by its deps):
 *   after they change, it is `idle` until `push` is called for the new
 *   entity; a call for the previous entity is never shown for the new one.
 * - The failure is also recorded in the LocalState's `state.error`, as for
 *   `push` (`useSyncStatus`).
 * - Needs a client with `pushWithOutcome` (`PhenylClient` of
 *   `@phenylene/sync-client`); with another client, a call ends in `error`.
 */
export function usePush(
  entityName: string,
  id: string
): [() => Promise<CommandResult<OperationOutcome>>, OutcomeCommandState] {
  return useOutcomeCommand("pushWithOutcome", entityName, id);
}

/**
 * Deletes one entity from an event handler and tells what happened
 * (`deleteWithOutcome`; see `usePush`): `confirmed` (deleted and
 * unfollowed), `failed`, or `unknown` (it may have been deleted; its pushes
 * are refused until a pull tells, `useResolveUnknown`, or it is followed
 * again).
 */
export function useDelete(
  entityName: string,
  id: string
): [() => Promise<CommandResult<OperationOutcome>>, OutcomeCommandState] {
  return useOutcomeCommand("deleteWithOutcome", entityName, id);
}

type ResolveUnknownClient = AnyPhenylReactClient & {
  resolveUnknown?(
    payload: { entityName: string; id: string },
    mode: "retry" | "discard"
  ): Promise<void>;
};

/**
 * The explicit exit from a push / delete of one entity whose result is
 * unknown (ADR-0009): `const [resolve, state] = useResolveUnknown("memo", id)`,
 * then `resolve("retry")` (unblock: the commits may be pushed again, and
 * may then be applied twice) or `resolve("discard")` (also remove the
 * commits that were sent, then pull). A `useCommand` over the client's
 * `resolveUnknown`: `resolve` never rejects, is stable for a given client
 * and acts on the entity of the latest render. The state is keyed by the
 * entity (as `usePush`): after `entityName` / `id` change, it is `idle`
 * until `resolve` is called for the new entity. Needs a client with
 * `resolveUnknown` (`PhenylClient` of `@phenylene/sync-client`); with another
 * client, a call ends in `error`. Use it when `useSyncStatus` reports
 * `pushResultUnknown` / `deleteResultUnknown` for the entity.
 */
export function useResolveUnknown(
  entityName: string,
  id: string
): [
  (mode: "retry" | "discard") => Promise<CommandResult<void>>,
  CommandState<void>,
] {
  const key = outcomeKey(entityName, id);
  const target = useRef({ entityName, id, key });
  useEffect(() => {
    target.current = { entityName, id, key };
  });
  // The entity of the latest call: the state of another entity is never
  // shown (as `usePush`).
  const [callKey, setCallKey] = useState<string | undefined>(undefined);
  const [run, state] = useCommand(
    async (
      client: ResolveUnknownClient,
      mode: "retry" | "discard",
      payload: { entityName: string; id: string }
    ) => {
      if (typeof client.resolveUnknown !== "function") {
        throw new Error(
          "useResolveUnknown: the client has no resolveUnknown (use PhenylClient of @phenylene/sync-client)."
        );
      }
      await client.resolveUnknown(payload, mode);
    }
  );
  const resolve = useCallback(
    (mode: "retry" | "discard") => {
      const { entityName: name, id: entityId, key: k } = target.current;
      setCallKey(k);
      return run(mode, { entityName: name, id: entityId });
    },
    [run]
  );
  const shown = useMemo(
    (): CommandState<void> =>
      callKey === key
        ? state
        : { ...IDLE, isRunning: false, reset: state.reset },
    [callKey, key, state]
  );
  return [resolve, shown];
}
