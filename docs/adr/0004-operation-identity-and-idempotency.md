# ADR-0004: State explicitly that operation identity and idempotency cannot be guaranteed by the current protocol

- Status: Superseded by ADR-0012 (implemented in Phase 6)
- Date: 2026-12-17

## Context

The current protocol (`PushCommand = { entityName, id, versionId, operations }`) has no operation ID.
The server (`PhenylEntityClient.push` in `central-state`) does neither conflict detection by versionId nor deduplication;
it applies the received operations as they are to the latest Entity on the server.

Therefore the client alone cannot reliably determine the following cases (see `docs/synchronization.md`).

- Re-sending a push whose response was lost (timeout / disconnect) after the server saved it successfully
- Concurrent pushes to the same Entity

## Decision

- In Phase 1, implement and design what can be avoided on the client side (serializing pushes to the same Entity, discarding old responses).
- Make explicit, in the documentation and the API, the constraint that an "unknown" push is not something that may be re-sent automatically (the current `repush` can apply twice).
- Reliable idempotency is left to a protocol extension in Phase 6. Proposal:
  - The client generates an ID (UUID) per operation and sends them as `PushCommand.operationIds?: string[]` (an added field, so old servers can ignore it).
  - The server records them in `_PhenylMeta.versions[].opId` and treats a push containing a known opId as "already applied".
  - Add `appliedOperationIds` to `PushCommandResult`.
- The format of sp2's `UpdateOperation` itself does not change (the ID is kept outside the operation).

## Implementation (Phase 6)

The proposal was implemented in ADR-0012. Differences from the proposal: `opId` is recorded in `_PhenylMeta.versions[]`, and known IDs are skipped, with the rest applied, only when they form **a leading part of the command**
(any other pattern, or a base outside the window, applies nothing and is rejected with `"unknown"`). In addition to `appliedOperationIds`, the response carries `duplicateOperationIds`,
and if anything was skipped, the whole Entity is returned. The client sends only trustworthy IDs (ADR-0007), and re-sends an unknown push only after confirming from a response that the server deduplicates.

## Consequences

- Throughout Phases 1–5, the "unknown" state of non-idempotent operations must be reported to the application.
- Both server and client can be updated in stages (the new fields are optional).
