import { GeneralUpdateOperation, update } from "sp2";
import { GeneralTypeMap, LocalStateOf } from "@phenylene/interfaces";
import { createInitialState } from "./initial-state.js";

/**
 * A readable, subscribable state container. Compatible with React's
 * `useSyncExternalStore(store.subscribe, store.getState)`: `getState()`
 * returns the same reference as long as the state has not changed.
 */
export interface Store<S> {
  getState(): S;
  /**
   * Registers a listener called after each change of the state. Returns the
   * function that unregisters it.
   */
  subscribe(listener: () => void): () => void;
}

/**
 * The store the standalone client writes to. Writes are expressed as sp2
 * operations on the LocalState (the same operations `@phenylene/redux` dispatches
 * as `phenyl/assign`), see ADR-0008.
 */
export interface LocalStore<TM extends GeneralTypeMap> extends Store<
  LocalStateOf<TM>
> {
  /**
   * Applies the operations (sp2 `update`) synchronously and returns the new
   * state. When nothing changes, the state reference is kept and listeners
   * are not notified.
   */
  apply(ops: GeneralUpdateOperation[]): LocalStateOf<TM>;
  /**
   * Replaces the state with `createInitialState()` (same notification rule).
   * This is the empty LocalState, not the `initial` state the store was
   * created with.
   */
  reset(): LocalStateOf<TM>;
}

export type LocalStoreOptions = {
  /**
   * Receives each exception thrown by a listener, once the notification has
   * finished (see `createLocalStore`). Defaults to `reportListenerError`
   * (`console.error`, non-fatal in every runtime). Opt-ins:
   * `reportListenerErrorToHost` (`globalThis.reportError`: in browsers an
   * `error` event, the page keeps running; some test environments, e.g.
   * jsdom / happy-dom under vitest, treat it as a test failure) and
   * `rethrowListenerError` (rethrown asynchronously, so that it reaches the
   * host's unhandled-error handling: fatal on Node and in React Native
   * release builds).
   * An exception thrown by `onListenerError` itself never reaches the
   * writer: it is reported with `reportListenerError`, together with the
   * listener error it was handling.
   */
  onListenerError?: (error: unknown) => void;
};

/**
 * The default `onListenerError`: reports the error with `console.error`.
 * Non-fatal in every runtime (unlike `globalThis.reportError`, which some
 * runtimes and test environments treat as an uncaught error; see
 * `reportListenerErrorToHost`). Never throws.
 */
export function reportListenerError(error: unknown): void {
  try {
    const { console } = globalThis as {
      console?: { error?: (...args: unknown[]) => void };
    };
    if (console && typeof console.error === "function") {
      console.error("A LocalStore listener threw:", error);
    }
  } catch {
    // Nowhere left to report it.
  }
}

/**
 * Opt-in `onListenerError`: reports the error with `globalThis.reportError`
 * when the runtime provides it (browsers: an `error` event on the global,
 * seen by `window.onerror` and error monitoring, the page keeps running),
 * otherwise with `reportListenerError`. Whether `reportError` is fatal
 * depends on the host: jsdom / happy-dom under vitest, for example, fail
 * the test run. Never throws.
 */
export function reportListenerErrorToHost(error: unknown): void {
  try {
    const report = (globalThis as { reportError?: (e: unknown) => void })
      .reportError;
    if (typeof report === "function") {
      report(error);
      return;
    }
  } catch {
    // Fall back to the console.
  }
  reportListenerError(error);
}

/**
 * Opt-in `onListenerError`: rethrows the error asynchronously (in a
 * microtask, or a timer when the runtime has no `queueMicrotask`), so that
 * it reaches the host's unhandled-error handling (`window.onerror`, Node's
 * `uncaughtException`, React Native's global handler) without failing the
 * write. On Node and in React Native release builds this is fatal by
 * default. Never throws synchronously.
 */
export function rethrowListenerError(error: unknown): void {
  const rethrow = () => {
    throw error;
  };
  const g = globalThis as {
    queueMicrotask?: (callback: () => void) => void;
    setTimeout?: (callback: () => void, ms?: number) => unknown;
  };
  if (typeof g.queueMicrotask === "function") {
    g.queueMicrotask(rethrow);
  } else if (typeof g.setTimeout === "function") {
    g.setTimeout(rethrow, 0);
  } else {
    reportListenerError(error);
  }
}

/**
 * Creates a `LocalStore` holding a LocalState in memory, starting from
 * `initial` (default `createInitialState()`).
 *
 * - Writes are synchronous: `getState()` reflects a write as soon as
 *   `apply` / `reset` returns, and listeners are called after the state is
 *   set.
 * - A write that changes nothing (no operation, or operations whose result is
 *   deep-equal to the current state) keeps the same state reference and
 *   notifies nobody.
 * - Structural sharing: parts of the state that a write does not change keep
 *   their references (e.g. other entities' infos), so per-entity subscribers
 *   can compare references.
 * - Re-entrancy: a listener may write. The write is applied immediately; the
 *   notification it causes is deferred until the current notification pass
 *   ends, and another pass over all listeners follows. Every listener is
 *   therefore eventually called with the final state, without recursion.
 *   A listener that writes a change on every call never lets the
 *   notification end (an infinite loop, as with a Redux subscriber that
 *   always dispatches): a listener must write only until its condition holds.
 * - A listener unsubscribed during a pass is not called afterwards; one
 *   subscribed during a pass is called from the next pass on.
 * - Listener exceptions do not reach the writer: a listener that throws does
 *   not stop the pass (the other listeners, and the passes caused by
 *   re-entrant writes, still run, so every listener still sees the final
 *   state), and `apply` / `reset` return normally. Once the notification has
 *   finished, each exception is passed, in the order thrown, to
 *   `options.onListenerError` (see `LocalStoreOptions`). This differs from a
 *   Redux store, whose `dispatch` throws a subscriber's exception: the sync
 *   engine writes from inside its operations, and an operation whose write
 *   was applied must not fail because of a listener.
 *   An exception thrown by `onListenerError` itself does not reach the
 *   writer either: it is reported with `reportListenerError`, after the
 *   listener error it was handling, and the remaining errors are still
 *   passed to `onListenerError`.
 */
export function createLocalStore<TM extends GeneralTypeMap>(
  initial: LocalStateOf<TM> = createInitialState<TM>(),
  options: LocalStoreOptions = {}
): LocalStore<TM> {
  const onListenerError = options.onListenerError ?? reportListenerError;
  let state = initial;
  const listeners = new Set<() => void>();
  let notifying = false;
  let changedDuringNotification = false;

  const notify = () => {
    if (notifying) {
      changedDuringNotification = true;
      return;
    }
    notifying = true;
    const errors: unknown[] = [];
    try {
      do {
        changedDuringNotification = false;
        for (const listener of Array.from(listeners)) {
          if (!listeners.has(listener)) continue;
          try {
            listener();
          } catch (error) {
            errors.push(error);
          }
        }
      } while (changedDuringNotification);
    } finally {
      notifying = false;
      changedDuringNotification = false;
    }
    for (const error of errors) {
      try {
        onListenerError(error);
      } catch (handlerError) {
        reportListenerError(error);
        reportListenerError(handlerError);
      }
    }
  };

  const setState = (next: LocalStateOf<TM>): LocalStateOf<TM> => {
    const shared = preserveReferences(state, next);
    if (shared !== state) {
      state = shared;
      notify();
    }
    return state;
  };

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    apply(ops) {
      if (ops.length === 0) return state;
      return setState(update(state, ...ops) as LocalStateOf<TM>);
    },
    reset() {
      return setState(createInitialState<TM>());
    },
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Returns `next` with every part deep-equal to the corresponding part of
 * `prev` replaced by `prev`'s reference; returns `prev` itself when the whole
 * value is deep-equal. sp2 already keeps untouched branches, so only the
 * branches the operations rebuilt are visited. It also catches operations that
 * rebuild a branch without changing it (e.g. `$unset` of a missing key).
 */
export function preserveReferences<T>(prev: T, next: T): T {
  if (Object.is(prev, next)) return prev;
  if (Array.isArray(prev) && Array.isArray(next)) {
    let same = prev.length === next.length;
    const result = next.map((item, i) => {
      const shared = i < prev.length ? preserveReferences(prev[i], item) : item;
      if (shared !== prev[i]) same = false;
      return shared;
    });
    return (same ? prev : result) as T;
  }
  if (isPlainObject(prev) && isPlainObject(next)) {
    const nextKeys = Object.keys(next);
    let same = nextKeys.length === Object.keys(prev).length;
    // Same prototype as `next` (Object.prototype or null). Keys are defined,
    // not assigned, so that an own "__proto__" key stays an own key.
    const result = Object.create(Object.getPrototypeOf(next)) as Record<
      string,
      unknown
    >;
    for (const key of nextKeys) {
      const hasPrev = Object.prototype.hasOwnProperty.call(prev, key);
      const shared = hasPrev
        ? preserveReferences(prev[key], next[key])
        : next[key];
      if (!hasPrev || shared !== prev[key]) same = false;
      Object.defineProperty(result, key, {
        value: shared,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return (same ? prev : result) as T;
  }
  return next;
}
