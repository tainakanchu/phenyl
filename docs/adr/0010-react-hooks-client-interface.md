# ADR-0010: React Hooks depend on a minimal client interface (`PhenylReactClient`) and separate subscription from communication

- Status: Accepted
- Date: 2026-12-18
- Related: ADR-0007, ADR-0008

## Context

Phase 4 adds `@phenyl/react`. Requirements:

1. Subscribe to LocalState per Entity, as in `useEntity('user', id)`, without re-rendering on unrelated writes.
2. Clearly separate subscribing to local state from fetching over the network (`architecture.md` §6).
3. Allow Hooks to be used while Redux (`@phenyl/redux`) remains the place where state is held (gradual migration; the Redux adapter is Phase 3).
4. Work on React Native (no dependency on the DOM).

The following shapes were considered for the client that the Hooks depend on.

- A. Depend directly on the `PhenylClient<TM>` class of `@phenyl/client`.
- B. Depend on a structural interface `PhenylReactClient<TM>` (`getState` / `subscribe` / `entity`) with only the members the Hooks use.
- C. Receive a `Store<LocalStateOf<TM>>` and a set of functions that dispatch operations, separately.

## Decision

Adopt B.

```ts
interface PhenylReactClient<TM> {
  getState(): LocalStateOf<TM>;
  subscribe(listener: () => void): () => void;
  entity<EN extends EntityNameOf<TM>>(name: EN, id: string): EntityHandle<TM, EN>;
}
```

Contract:

- `getState()` returns the same reference as long as LocalState does not change (a requirement of `useSyncExternalStore`).
- `entity(name, id)` returns the same handle for the same Entity, and `handle.subscribe` is referentially stable.
  `handle.info()` returns the same reference as long as that Entity's info does not change, and the listener of `handle.subscribe` is called only when that reference changes.
  - The Redux reducer does not necessarily keep the reference on a write with no change (ADR-0008). Hooks decide whether to re-render not by the reference of the whole LocalState but
    by the reference of each Entity's info and the equality (`isEqual`) of the selector's result, so no extra re-render happens in that case either.
- `PhenylClient<TM>` satisfies this interface (type test `modules/react/type-test/hooks.tsx`).
  The class has private members, so with A a plain-object adapter could not be passed. With B, the Redux adapter only needs to implement
  `getState` / `subscribe` from the Redux store and the handles of `entity()` with dispatch.

Division of the Hooks:

- Subscription (no communication): `useEntity` / `useEntities` / `useSelector` / `useSession` / `useSyncStatus`. All use `useSyncExternalStore`.
  Snapshots are cached per state reference, and if the selector's result is equal to the previous one by `isEqual`, the previous reference is returned.
- Communication (explicit): `useQuery(fn, deps)` / `useCommand(fn)`. `fn` is the user's function, which receives the client.
  `SyncTransport` has only push / pull / login / logout / delete (no find / customQuery), and the client does not expose the transport either, so
  the user writes the fetching (e.g. `api.get` → `client.entity(...).follow`). `useQuery` runs only inside an effect, and
  discards the results of old runs (deps changed, refetch, unmount). `useCommand`'s `run` does not reject; it resolves with `{ ok, data | error }`.
- Typing: `createPhenylHooks<TM, C>()` returns the same Hooks typed with the TypeMap and the client type (the implementation is shared, and there is one context).
  An unknown Entity name is a type error. `PhenylProvider` accepts `AnyPhenylReactClient` so that it can receive a client of any TypeMap.

C is not adopted, because it would redefine the set of operations (commit / push / pull / follow ...) on the Hooks side, duplicating `EntityHandle`.

## Consequences

- The runtime dependencies of `@phenyl/react` are only `react` (peer), `@phenyl/client` (constants such as `FOLLOW_UP_PULL_ERROR_PREFIX`, and types), `@phenyl/interfaces` and `sp2` (types).
  It does not use DOM APIs or `react-dom` (the build has no DOM types; checked by oxlint and the `rn-compat` test).
- The Redux adapter (Phase 3) can use the Hooks as is by implementing `PhenylReactClient`. `connect` / Redux's `useSelector` and the new Hooks see the same state.
  → Implemented: `createReduxPhenylClient` (ADR-0011).
- `requests` and `error` of `useSyncStatus` are client-wide values (LocalState does not associate network requests and errors with Entities).
  Even if a scope is specified with `useSyncStatus(name, id)`, `error` may be a failure of another Entity or another operation. An Entity name is required with `id`
  (`id` is unique only per Entity name; enforced by type overloads and a runtime throw). `id: null` means "no Entity", as with `useEntity`.
- `state.error` is a single slot, overwritten by the latest failure. `errorKind` / `mustNotRecommit` represent only the latest error, so
  if another operation fails after `pushResultUnknown`, `mustNotRecommit` goes back to `false` (the push block remains inside the client).
  `false` does not mean "it is OK to re-commit". The failed commits remain, so the application should push again without re-committing.
- `errorKind: "timeout"` cannot be obtained from `useSyncStatus`. A timed-out pull rejects and is not written to `state.error`
  (push / delete timeouts are `pushResultUnknown` / `deleteResultUnknown`). It can be determined only with `syncErrorKind(query.error)`.
- **`useCommand` cannot detect failures of push / delete / login.** These client operations do not reject on communication failures;
  they record them in `state.error` (`actionTag` = the request tag of that operation) and resolve. The request tag is generated inside the client
  (`EntityHandle.push(): Promise<void>`) and is not returned to the caller, so the Hooks cannot tell whether `state.error` belongs to their own call.
  Reading `state.error` after `push` is not adopted, because it would wrongly attribute earlier errors and errors of concurrent operations, and would also treat `followUpPull` /
  `pushResultWriteUnknown` (where the push itself succeeded) as failures. Per-call success/failure (`usePush` etc.) will be added once
  the client has an API that returns the result of an operation (e.g. `{ tag }` or `"confirmed" | "failed" | "unknown" | "nothing"`).
  → Added: `pushWithOutcome` / `deleteWithOutcome` etc. in `@phenyl/client` (returning the `OperationOutcome` recorded where the engine branched), and
  on top of them `usePush(name, id)` / `useDelete(name, id)` (and `useResolveUnknown(name, id)`, the way out of an unknown result; ADR-0009). The `useCommand` docs recommend these. They are not added to `PhenylReactClient`
  (so as not to widen the minimal interface; with a client lacking the methods, the call results in `error`).
- The result of `useQuery` is derived during render, keyed by the current `deps` / `enabled`. Saved state is keyed, and state for another key
  (`data` / `error` / `success` of previous `deps`) is not shown. Only `refetch` with the same key keeps `data`.
- `useCommand` does not stop state updates with a "mounted" flag. Even if `run` is called from a child's mount effect (which runs before the parent's effect),
  `running` / `success` are shown. React ignores updates after unmount.
- The same tests are also run on React 18 (the lowest supported version) (`modules/react-react18`: runs `modules/react/test` with aliases to React 18 and to
  `@testing-library/react` installed as its peer. Included in `turbo test`; if the alias is not in effect,
  `test/react-version.test.ts` fails).
- `useQuery` runs twice on mount in StrictMode (development). Make `fn` idempotent (pull / follow are). It has no deduplication or caching (react-query-like features).
- `useEntities(name)` scans all info for the Entity name, so it does O(count) computation on every state change (without re-rendering). If needed, per-Entity-name subscription will be added to the client.
