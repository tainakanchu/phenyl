import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DependencyList } from "react";
import { usePhenylClient } from "./context";
import type { AnyPhenylReactClient } from "./types";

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
  C extends AnyPhenylReactClient = AnyPhenylReactClient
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
  | { ok: true; data: T }
  | { ok: false; error: unknown };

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
 * - `ok` / `error` only reflect whether `fn` rejected. `@phenyl/client`'s
 *   push / commitAndPush / repush / delete / login do not reject on a
 *   network failure: it is recorded in `state.error` (read it with
 *   `useSyncStatus`), so wrapping them gives `ok: true` for a failed push.
 */
export function useCommand<
  A extends unknown[],
  T,
  C extends AnyPhenylReactClient = AnyPhenylReactClient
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
