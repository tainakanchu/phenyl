# ADR-0008: The sync engine writes state with sp2 operations (`apply(ops)`)

- Status: Accepted
- Date: 2026-12-18
- Related: ADR-0002, ADR-0007

## Context

In Phase 2, `SyncEngine` was extracted from the Redux middleware so that it can also write to stores other than Redux (`createLocalStore`).
For the shape of the write interface from the engine to the store, the original design proposal (`architecture.md` §4)
assumed `setState(updater: (prev) => next)`. As a result of the extraction, all of the engine's writes
are sp2 `GeneralUpdateOperation[]` produced by `LocalStateUpdater`, and Redux passes them
to the reducer (`update(state, ...ops)`) as a `phenyl/assign` action.

Options:

1. `SyncWriter<W> { apply(ops): W; reset(): W }` — pass a list of sp2 operations.
2. `setState(updater)` — pass a function that computes the next state.

## Decision

Adopt option 1.

- **A single computation path**: the operations the engine produces are applied, identically and by the same function, both in Redux (`phenyl/assign` → the reducer's `update`) and in the standalone store
  (`createLocalStore().apply` → the same `update`). With the `updater` approach there would be
  two paths, operations on the Redux side and functions on the standalone store side, which would make it hard to verify the requirement "do not duplicate the synchronization logic".
- **Compatibility with the existing action format**: the `phenyl/assign` payload (a list of operations) is a format visible to existing Redux users (logging, devtools,
  redux-persist's migrate, etc.) and must be kept. As long as the engine outputs operations, the Redux adapter can dispatch them without conversion.
- **Compatibility with persisted state**: because writes are limited to sp2 operations against the LocalState format,
  the store implementation can be swapped without changing the LocalState format (as saved by redux-persist etc.). Additions such as ADR-0007's `commitIds` are also expressed as operations.
- **Serializable**: operations are data, so they can be used for recording, replay and differential testing.

`apply` must update the state synchronously (the engine reads `getState()` right after writing).
It is also called with an empty list of operations. Whether to notify in that case is up to the store: the Redux adapter
dispatches the action as before, and `createLocalStore` keeps the same reference and does not notify.

## Consequences

- The engine's writes are limited to what sp2 can express. If a change that cannot be expressed becomes necessary, `LocalStateUpdater` lowers it into operations (e.g. replacing an array with `$set`).
- The standalone store reuses references in the result of `update` (deep-equal parts keep the previous reference) and returns the same reference for writes with no change. The Redux reducer does not do this (as before). As values, the states are identical.
- To write to an external store of the `setState(updater)` kind (zustand etc.), implement `apply(ops)` as `setState(prev => update(prev, ...ops))`.
