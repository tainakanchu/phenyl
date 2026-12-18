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
  /** The result of the last successful run (kept while a refetch runs). */
  data: T | undefined;
  /** The error of the last run, when it failed. */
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
  const runId = useRef(0);
  const [state, setState] = useState<{
    status: QueryStatus;
    data: T | undefined;
    error: unknown;
  }>(() => ({
    status: enabled ? "loading" : "idle",
    data: undefined,
    error: undefined,
  }));

  const run = useCallback(async (): Promise<void> => {
    const current = ++runId.current;
    setState((s) =>
      s.status === "loading" && s.error === undefined
        ? s
        : { status: "loading", data: s.data, error: undefined }
    );
    try {
      const data = await fnRef.current(client);
      if (current === runId.current) {
        setState({ status: "success", data, error: undefined });
      }
    } catch (error) {
      if (current === runId.current) {
        setState((s) => ({ status: "error", data: s.data, error }));
      }
    }
  }, [client]);

  useEffect(() => {
    if (enabled) {
      void run();
    } else {
      // Disabled (possibly while a run was in flight, now ignored).
      setState((s) =>
        s.status === "loading"
          ? { status: "idle", data: s.data, error: undefined }
          : s
      );
    }
    return () => {
      // Ignore the results of the runs started so far.
      runId.current++;
    };
  }, [run, enabled, ...deps]);

  return useMemo(
    () => ({
      ...state,
      isLoading: state.status === "loading",
      refetch: run,
    }),
    [state, run]
  );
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
  const callId = useRef(0);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [state, setState] = useState<{
    status: CommandStatus;
    data: T | undefined;
    error: unknown;
  }>(IDLE);

  const run = useCallback(
    async (...args: A): Promise<CommandResult<T>> => {
      const current = ++callId.current;
      const isLatest = () => mounted.current && current === callId.current;
      if (mounted.current) {
        setState((s) => ({
          status: "running",
          data: s.data,
          error: undefined,
        }));
      }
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
