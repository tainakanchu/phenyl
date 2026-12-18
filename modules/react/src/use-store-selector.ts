import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";

type Subscribable<S> = {
  getState(): S;
  subscribe(listener: () => void): () => void;
};

/**
 * `useSyncExternalStore` over a selection of the store's state.
 *
 * - The snapshot is cached per state reference, so `getSnapshot` returns the
 *   same value until the state changes (no "getSnapshot should be cached"
 *   warning, no render loop).
 * - When the state changes but the new selection is `isEqual` to the one last
 *   rendered, the previous selection is returned: the component does not
 *   re-render and keeps its reference.
 * - `selector` / `isEqual` may be inline functions: a new selector only
 *   rebuilds the cache, `isEqual` still keeps the rendered reference.
 *
 * `subscribe` must be a stable reference (a new one resubscribes).
 */
export function useStoreSelector<S, T>(
  store: Subscribable<S>,
  subscribe: (listener: () => void) => () => void,
  selector: (state: S) => T,
  isEqual: (a: T, b: T) => boolean = Object.is
): T {
  // The selection last committed (written in an effect, never during render).
  const committed = useRef<{ value: T } | null>(null);
  const getSnapshot = useMemo(() => {
    let memo: { state: S; selection: T } | null = null;
    return (): T => {
      const state = store.getState();
      if (memo && Object.is(memo.state, state)) return memo.selection;
      let selection = selector(state);
      const previous = memo ? { value: memo.selection } : committed.current;
      if (previous && isEqual(previous.value, selection)) {
        selection = previous.value;
      }
      memo = { state, selection };
      return selection;
    };
  }, [store, selector, isEqual]);
  const value = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  useEffect(() => {
    committed.current = { value };
  }, [value]);
  return value;
}

/** Shallow equality of arrays (same length, `Object.is` items). */
export function shallowEqualArrays<T>(
  a: readonly T[],
  b: readonly T[]
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

/** Shallow equality of plain objects (same keys, `Object.is` values). */
export function shallowEqual<T>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true;
  if (
    typeof a !== "object" ||
    a === null ||
    typeof b !== "object" ||
    b === null
  ) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      shallowEqualArrays(a as unknown[], b as unknown[])
    );
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (
      !Object.prototype.hasOwnProperty.call(b, key) ||
      !Object.is(
        (a as Record<string, unknown>)[key],
        (b as Record<string, unknown>)[key]
      )
    ) {
      return false;
    }
  }
  return true;
}
