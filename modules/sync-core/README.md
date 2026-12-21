# @phenylene/sync-core

Framework-independent, pure state transitions for keeping a local copy of an
entity in sync with a Phenyl server. No dependency on Redux, React or HTTP;
adapters (e.g. `@phenylene/redux`) call these functions and perform the I/O.

All updates are done with [sp2](https://github.com/phenyl/sp2)'s `update`.
Functions never mutate their input and return the same object reference when
nothing changed.

## State

```ts
type EntitySyncState<E> = {
  origin: E; // last state confirmed by the server at `versionId`
  versionId: string | null | undefined;
  commits: GeneralUpdateOperation[]; // local, unconfirmed, in order
  head: E | null; // update(origin, ...commits); null when commits is empty
};
```

Invariant: `head === null` iff `commits.length === 0`, otherwise
`head` deep-equals `update(origin, ...commits)`.

The shape is identical to `LocalEntityInfo` of `@phenylene/interfaces`.

## API

| Function | Description |
| --- | --- |
| `getHead(s)` | `head ?? origin` |
| `follow(entity, versionId)` | fresh state, no commits |
| `commit(s, op)` | append a local operation |
| `rebaseOnto(s, origin, versionId)` | replace origin, keep commits |
| `planPush(s, until?)` | `{ baseVersionId, operations }` or `null`; `until >= 0` pushes `commits.slice(0, until)` |
| `findConfirmedPrefixLength(commits, pushed)` | `pushed.length` if `pushed` is a prefix of `commits` (reference, then deep equality), else `-1` |
| `applyPushResult(s, sent, result)` | `{ state, outcome }` |
| `applyPullResult(s, sent, result)` | `{ state, outcome }` |
| `applyVersionDiff(s, diff)` | `{ state, outcome }` |

Outcomes: `{ type: "applied" }`, `{ type: "stale", needsPull: true }`,
`{ type: "ignored", needsPull: boolean }`. When `needsPull` is true, the
adapter should pull from the current `versionId`.

## Transition rules

### Push result

- **Normal** (`s.versionId === sent.baseVersionId` and `sent.operations` is a
  prefix of `s.commits`):
  - diff result: `origin = update(origin, ...result.operations, ...sent.operations)`
  - full entity result: `origin = result.entity`
  - `versionId = result.versionId`; the confirmed commits are removed, the
    remaining ones are **kept** in both cases.
- **Stale** (versionId moved meanwhile, or commits were replaced): the server
  has applied `sent.operations`, so they are removed from the front of
  `commits` (only as far as they match in order). `origin` and `versionId`
  are unchanged; outcome `stale` with `needsPull`. Keeping the commits would
  push them twice; applying the diff could apply operations twice on origin.

### Pull result

- If `s.versionId !== sent.baseVersionId`: unchanged, outcome `stale`.
- diff (`pulled: 1`): `origin = update(origin, ...operations)`.
- full entity: `origin = entity`.
- `versionId = result.versionId`; commits are always kept.

### Version diff

- Applied only if `diff.operation` exists and `s.versionId === diff.prevVersionId`:
  `origin = update(origin, operation)`, `versionId = diff.versionId`.
- Otherwise unchanged, outcome `ignored` with
  `needsPull = s.versionId !== diff.versionId`.

`head` is recomputed after every change to `origin` or `commits`.

## Conflict detection (ADR-0015)

Pure functions for notification. They do not decide which side wins (the server applies operations in the order it receives them, and a push is applied on top of the latest version).

| Function | Description |
| --- | --- |
| `changedPaths(op)` | Paths changed by an update operation (dot notation; `a[0].b` becomes `a.0.b`). An operation without an operator is treated as `$set`; `$rename` yields both the source and the new name. Invalid input is ignored and no exception is thrown |
| `pathsOverlap(a, b)` | Same path, or a prefix by segment (`a.b` overlaps `a.b.c` but not `a.bc`) |
| `overlappingPaths(local, remote)` | Paths on both sides that overlap each other (sorted, no duplicates). If empty, the two sides commute |
| `removeOwnOperations(incoming, own)` | Removes your own operations (echoes) from the server-originated operations as an ordered subsequence. Compares after normalization and through JSON, and also removes a single operation that combines your own operations (VersionDiff) |
| `classifyRebase({ local, incoming, own? })` | `samePath` (overlapping paths) / `rebased` (no overlap) / `undefined` (no local operations or no operations from others) |

## Caveats

- Keep at most one push per entity in flight.
- **Lineage.** Apply a push response only to a state that descends from the
  state the push was planned from. If the application replaced the state while
  the request was in flight (re-follow, reset, logout), discard the response
  instead of calling `applyPushResult`: its stale path would match the sent
  operations against unrelated new commits (deep equality) and could drop a
  new commit that equals a sent one. `@phenylene/redux` enforces this with a
  per-entity generation counter; the stale path (matching leading commits) is
  kept for the remaining in-lineage cases, e.g. when the versionId moved
  because of a pull or a version diff.
- Operations are matched by reference and then by deep equality (commits may
  be rehydrated or copied). Consequently a later local commit that deep-equals
  a pushed operation can be taken as confirmed and removed, e.g. when the same
  push response is applied twice, or when commits were reset at the same
  versionId while a push was in flight and an identical op was committed again
  (e.g. two `{ $inc: { count: 1 } }`). Apply each push response once, and discard
  responses of an older lineage (see above).
