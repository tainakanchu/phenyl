# ADR-0002: Extract a pure, Redux-independent sync core, `@phenyl/sync-core`

- Status: Accepted
- Date: 2026-12-17

## Context

The synchronization logic (commit / applying push results / pull / rebase / applying VersionDiff) is scattered across
`modules/redux/src/middleware.ts` and `local-state-updater.ts`,
which causes the following problems (details in `docs/synchronization.md`).

- The logic is written as "generate sp2 operations against the whole LocalState", which presupposes Redux's `phenyl/assign`.
- Because `this.state` is re-read before and after each `await`, it is implicit "which point in time's state" a transition is computed against.
- Unit tests need a server or a Redux Store.

## Decision

- Create a new package `@phenyl/sync-core` and define the synchronization rules as pure functions over the sync state of one Entity, `EntitySyncState<E>` (structurally identical to the existing `LocalEntityInfo`: `origin / versionId / commits / head`).
- Its only dependencies are `sp2` and `fast-deep-equal`. It does not depend on Redux / React / HTTP / `@phenyl/interfaces`.
- State updates are always done with sp2's `update()` (no custom operator implementations).
- Transition functions take "what was sent at send time (`baseVersionId` and the operations sent)" as arguments and check it against the state at the time the response arrives. This makes it possible to detect misapplication that depends on the order in which responses arrive.
- By keeping the same shape as the existing `LocalEntityInfo`, the Redux side can use it as an adapter without conversion. The LocalState persistence format does not change either.

## Alternatives

- Fix only the bugs inside the Redux middleware: rejected, because it does not prevent recurrence and would lead to a duplicate implementation in the new client.
- Change the internal state to a new shape (commits with operation IDs, etc.): deferred in Phase 1 because it breaks compatibility of the LocalState format. Leave room to extend `EntitySyncState` internally in Phase 2 (ADR-0004).

## Consequences

- The synchronization rules can be unit-tested and property-based-tested without a server.
- The Redux version and a future framework-agnostic client share the same rules.
- The old convention that `head === null` means "no commits" is kept (for compatibility).
