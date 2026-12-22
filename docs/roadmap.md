# Roadmap

Status: ✅ done / 🟡 in progress / ⬜ not started

Changes from the initial plan (project brief §10) are recorded under "Reason for change".

## Phase 0 — Analysis of the current state ✅

- ✅ Understand module responsibilities and dependencies (`current-architecture.md`)
- ✅ Run the existing tests (mongodb not run because `mongod` is absent; api-explorer-client cannot be built on Node 22)
- ✅ Inventory of the public API (`compatibility.md`)
- ✅ Analysis of the synchronization algorithm and tests reproducing its defects (`synchronization.md`, `modules/redux/test/spec/sync-reliability*.test.ts`)

## Phase 1 — Core extraction 🟡

- ✅ `@phenylene/sync-core` package (pure functions; depends only on `sp2` and `fast-deep-equal`)
- ✅ Unit tests, property-based tests, type tests
- ✅ Replace the computations in the Redux middleware with `sync-core` (action / LocalState formats kept)
- ✅ Tests comparing against the old implementation (differential test)
- ✅ Serialization of requests for the same Entity (KeyedQueue in the middleware)
- ✅ Discarding late responses: a generation per Entity in the middleware (updated by follow / followAll / setSession and login / unfollow / successful delete / logout / reset). After the generation changes, responses to and failures of push / pull, and failures of delete, confirm or record nothing (`phenyl/replace` is not covered)
- ✅ For a stale push, do the follow-up pull first, and reflect the removal of commits and the pull result in a single assign (no intermediate state showing a rollback)
- ✅ repush: discard entries whose Entity does not exist, and remove entries with nothing to send without sending them. Remove the matching entries on unfollow / successful delete

## Phase 1.5 — Toolchain overhaul (independent PRs) 🟡

Reason for change: to keep it separate from the changes to the synchronization algorithm (ADR-0005). Done after the Phase 1 regression tests are in place.
Versions and order are fixed in ADR-0006 (Node 26 / TS 7 / pnpm / Vitest / oxlint). At each step, the set of test names and results was compared against the baseline.

1. ✅ Removed the fixed test server port (8080) (`listen(0)`; redux no longer needs `--runInBand`)
2. ✅ pnpm workspace (pnpm 12, `workspace:^`, resolved versions kept with `pnpm import`, api-explorer-client excluded and frozen)
3. ✅ Vitest 5.1 (`isolatedModules` enabled, explicit imports from `"vitest"`)
4. ✅ Node 26 (development) / `engines.node >=20` for published packages
5. ✅ TypeScript 6.0 (target ES2022, node16, CJS output kept, type-only fixes) → ✅ TypeScript 7.0
6. ✅ ESLint → oxlint (`lint` only checks; `lint:fix` added). ✅ Prettier 3 (the bulk reformat is in a separate commit from the configuration change; registered in `.git-blame-ignore-revs`)
7. ✅ CI (GitHub Actions): pnpm + `.node-version`, lint / type-check / test (Node 26 + 22), mongodb in the Nix flake's dev shell (mongodb-ce 8.3.17, Nix store cache). Confirmed all jobs succeed on Actions (twice: without and with the cache)
8. ✅ Changesets (replaces lerna-lite. All packages are published as one `fixed` group; publishing is manual. ADR-0017, `docs/release.md`)
9. ✅ Dual ESM + CJS output (`tsc` twice, `lib/` = CommonJS and `lib/esm/` = ES modules; the stateful client / react / redux re-export CommonJS from ESM. ADR-0018)
10. ⬜ What to do with api-explorer-client (migrate to Vite, or keep it frozen)

## Phase 2 — Client overhaul ✅

Reason for change: Phase 1 showed that the functionality of a sync engine (serialization of requests, lineage, stale responses, the follow-up pull for N1/N2) was already complete inside the Redux middleware.
Writing a separate new engine would violate the requirement "do not duplicate synchronization logic between Redux and the new API", so it is **extracted** from the middleware.
As a result, "turn the middleware into a thin layer on top of the engine", which was originally the core of Phase 3, is completed ahead of schedule.

- ✅ Extracted `SyncEngine` into `@phenylene/sync-client` (all existing tests pass unchanged, and the set of test names and results is identical). The Redux middleware is a thin adapter
- ✅ Store interface (`getState` / `subscribe`) and the standalone Store `createLocalStore` (updates LocalState with sp2, notifies synchronously, reentrant, same reference if nothing changed). The write entry point is `apply(ops)` (ADR-0008)
- ✅ `createClient` / `client.entity()`
- ✅ Run the same scenarios through Redux and through `createClient` and verify the results match (confirming there is no duplicated implementation). Of 118 scenarios, 116 run on both paths and 2 are Redux-specific (`phenyl/replace` and identity of `next(action)`) (as of the end of Phase 2. Currently 129 of 169 run on all paths and 40 are Redux-specific. Phase 3 added the Redux-backed client as a third path)
- ✅ Client-internal operation IDs (`commitIds`, ADR-0007). The identity of a commit is determined by ID; a registry of confirmed IDs prevents resends in N3 and F1 (when the write of a push response does not land); unreachedCommits is made ID-based, which resolves H8/N4. The registry is in memory only (resends across app restarts are in Phase 6, like H7)
- ✅ Transport: `SyncTransport`, a subset of the existing `RestApiClient` (`PhenylHttpClient` satisfies it as is; type test). `createInMemoryTransport` (for tests and offline demos; the same encoding and JSON round trip as HTTP, verified to match `PhenylHttpClient` + a real HTTP server). The opt-in `requestTimeoutMs` removes head-of-line blocking, and a push that timed out is treated as "unknown" (result unknown) and not resent (ADR-0009). `subscribeVersionDiffs` (feeds VersionDiffs into `patch`, and pulls if opted in)

## Phase 3 — Redux compatibility ✅

- ✅ A client that uses the Redux store as its state holder: `createReduxPhenylClient(store, { storeKey })` / `createRedux(...).connect(store)` (ADR-0011).
  Same public API as `PhenylClient` (satisfies `PhenylReactClient`, and also has `*WithOutcome` / `resolveUnknown`), so Hooks can be used as is
  - The synchronization logic is the single engine in the middleware. Operations `store.dispatch` the existing actions (middleware before the phenyl middleware sees `phenyl/commit` / `phenyl/push`; middleware after it and the reducer see `phenyl/assign`. Tests check that both action sequences are the same as with a direct dispatch)
  - The engine is reached via a probe action (`phenyl/@@connect`), and outcomes are read from the engine by the tag of the dispatched action
  - `getState` is the phenyl slice, and `subscribe` notifies only when the slice reference changes (no notification for actions of other reducers. The slice reference is preserved, so there is no re-render either)
- ✅ Run the `@phenylene/react` tests with both `createClient` and the Redux-backed client (also on React 18). Includes `usePush` confirmed / failed / unknown, `useResolveUnknown`, and the end-to-end flow with the in-memory server
- ✅ No changes to the existing action format, dispatch return values or LocalState (the API is additive only)
- ✅ Expanded compatibility tests (action format, dispatch return values, LocalState structure, error storage; `compatibility-golden.test.ts`)
- ✅ Also run the synchronization scenarios through a third path (via the Redux-backed client) and verify they match the results through Redux (final LocalState, server state, request sequence).
  All 129 scenarios that are not Redux-specific match on all paths (the 40 Redux-specific `itReduxOnly` ones run through Redux only).
  The Redux-backed client is run in 2 ways: a path that replaces the actions' tags with the scenario's tags, and a path that keeps the client's own tags and compares
  LocalState and the request sequence after translating them with a tag mapping (which can detect defects where a request or `state.error.actionTag` gets the tag of a different action). This found and fixed a defect where `setSession` dropped `versionId` (added `versionId` to `ActionCreator.setSession`)
- ✅ More robust connection: connects even if middleware before phenyl discards `next`'s return value or is async (if it delays `next`, throws with an explanation of the cause),
  throws at creation if the reducer is not in place, identifies the connection by a `Symbol.for` brand (works even if `@phenylene/redux` is loaded twice), no warnings with Redux Toolkit's default middleware.
  The connection in the dispatch return value takes priority over the registry (connects to its own engine even if some middleware forwards the probe to a different store),
  throws "ambiguous connection" if there is no return value and the registrations disagree, and connects using the return value alone in environments where `globalThis` cannot be written
- ✅ Expanded old-vs-new differential tests (scenarios and random operation sequences; `redux/test/differential/random-operation-sequences.test.ts`)
  - With fast-check, generates random operation sequences on 2 Entities on a real in-memory server: commit / push / commitAndPush / pushAndCommit / pull / repush / re-follow (with a snapshot the server had) /
    unfollow / patch (with a VersionDiff the server created) / updates by others on the server side / delivering or holding responses (in any order) / NetworkFailed
  - (a) On the 3 paths, Redux, `createClient` and the Redux-backed client (with the client's own tags), the LocalState at each step, the settlement of each operation, the server state and the request sequence match
  - (b) At each step, invariants hold (origin = the server snapshot at versionId, head = update(origin, ...commits), no token applied twice, no commit lost),
    and at the end, after all communication is flushed, the state converges (no commits, origin / versionId match the server, every token is on the server exactly once)
  - (c) Runs the frozen v4.2.0 middleware in parallel on the same operation sequence, and checks that by the first step where they diverge, the preconditions of a known bug category (H2, H3/H4/H11, H6, H8, H9)
    hold (a divergence where none holds is a failure). About two thirds of the operation sequences satisfy none of the preconditions and match at every step.
    The categories are preconditions, not diagnoses (H3/H4/H11 cover overlapping requests for the same Entity in general, including "a push that waited reads the commits at the time it starts" from §7. H6 includes generation rule [A]. H8 (counting of unreachedCommits) is also included as a known defect).
    H1' and H5 are not reached because this generator does not trigger whole-entity responses (at the pure level, see `legacy-vs-core.test.ts`)
  - 100 runs by default (a few seconds). The number of runs and the seed can be set with `PHENYL_PROPERTY_RUNS` / `PHENYL_PROPERTY_SEED` (the seed is logged)

## Phase 4 — React integration 🟡

- ✅ `@phenylene/react`: `PhenylProvider` / `usePhenylClient` / `createPhenylHooks<TM, C>()` (typed; unknown Entity names are type errors)
- ✅ `useEntity` / `useEntities` / `useSelector` / `useSession` / `useSyncStatus` (subscribe only, `useSyncExternalStore`, cached snapshots and equality comparison so there are no extra re-renders)
- ✅ `useQuery` / `useCommand` (communication is explicit; run in an effect, stale results are discarded)
- ✅ Hooks depend on a minimal client interface, `PhenylReactClient` (ADR-0010). The Redux-backed client (Phase 3, ADR-0011) also satisfies it
- ✅ Tests: re-render counts, StrictMode, failing on console.error, follow → commit → push → pull with the in-memory server, type tests
- 🟡 React Native: independence from the DOM is checked by build, lint and tests. Behaviour on real devices / the RN renderer has not been verified
- ✅ Guide for gradual migration from Redux (`migration.md`; use Hooks together with the Redux-backed client, and switch to `createClient` at the end)

## Phase 5 — Server overhaul 🟡

- ✅ Compatibility tests for the old protocol (golden tests of HTTP requests / responses; `modules/express/test/wire-protocol.golden.test.ts`)
  - 43 cases: every http-rules method (find / findOne / get / getByIds / pull / insertOne / insertMulti / insertAndGet / insertAndGetMulti /
    updateById / updateMulti / updateAndGet / updateAndFetch / push / delete (single and multiple) / runCustomQuery / runCustomCommand / login / logout) and
    representative errors (BadRequest / Unauthorized / Forbidden / NotFound / InternalServer, `detail.writeResult` notApplied / unknown, decode failures and invalid JSON bodies, logout without a `sessionId`)
  - Starts real HTTP servers with 3 front ends (express's `createPhenylApiMiddleware` / `createPhenylMiddleware`, `@phenylene/http-server`) + memory-db,
    and checks that the status and JSON body match across all front ends and match the pinned expected values (`wire-protocol/expected.ts`). Only server-generated ids and stacks are normalized
  - Checks with a recording server that the requests `PhenylHttpClient` sends (method, URL, query, all headers (except the fetch implementation's defaults), body) match the expected values
  - Pins the response header names (except those of the server / express itself) for POST, PUT and errors, and the bodies of some responses as raw bytes. Invalid JSON bodies and paths other than `/api` are also pinned
  - Existing odd behaviours are pinned as they are and annotated `ODDITY` (Content-Type on single DELETE, the same versionId for all Entities in updateMulti,
    the intermediate prevVersionId of a multi-op push (D12), 500 for an invalid JSON body, differences in the charset of content-type between front ends)
- ✅ Bug fixes that change wire responses (`migration.md` "Phase 5"): the validation error message (D7; keeps the class, properties and `toJSON` of the thrown error),
  the `_PhenylMeta` leak with `hasEntity: 1` (D9), 201 for insertOne / insertMulti (D35. **A breaking change that changes the status: to be released in a major version**),
  the lock release `$unset` of a single-op push going into the version's op and being returned by pull / push (D36; it is also removed on read from versions stored by old servers)
- 🟡 Internal cleanup of the server (definition-executor / central-state): sharing Executor creation, extracting push's rollback (no behaviour change). No large restructuring
- ✅ Run the MongoDB adapter tests in CI (starts mongod in the same Nix flake dev shell as locally; `CONTRIBUTING.md`)
- ✅ Updated the MongoDB Node.js driver from 4.17 → 7.10.1 one major version at a time (ADR-0013. Meets 6.9 or later, which Atlas's migration to 8.0 requires. `@phenylene/mongodb` has `engines.node >=20.19.0`). Tests and CI run on a matrix of MongoDB 6.0 / 7.0 / 8.0 / 8.3 (the flake's `.#mongodb-<series>`)
- ✅ Decided (not changed; `migration.md` "Decided not to change in Phase 5"): the intermediate `prevVersionId` of a multi-op push (D12; because of old clients' D4. Reconsidered in Phase 6 and decided to keep as is),
  logout of an unknown session returns 200 (treated as intended idempotent behaviour, and the documentation was corrected)

## Phase 6 — Next-generation synchronization protocol ✅

- ✅ Wire support for operation IDs and server-side deduplication (ADR-0012; implements ADR-0004): `PushCommand.operationIds` (additive only), `_PhenylMeta.versions[].opId`;
  if the known IDs are a prefix, skip them and apply the rest (otherwise, or outside the window, reject with `"unknown"`); `appliedOperationIds` / `duplicateOperationIds` in the response. Tested on memory-db / mongodb, added to the golden tests
- ✅ Idempotent resends and settling pushes with an unknown result: the client sends only trustworthy IDs, all or nothing (`operationIdDedup`), and once it has confirmed deduplication from a response, it settles a push with an unknown result by resending it with the same IDs in the next push.
  H7 (repush after a lost response) and resends after an app restart are applied only once on new servers (checked with the deduplication mode of the random differential test with the H7 exception removed, 1000 runs × 3 seeds)
  Fixes after review: resend only pushes that were sent from the same base after proof was obtained, resolve even with a resend response without IDs, a recording mode for rolling deploys
  (`respondWithOperationIds: false` in `PhenylRestApi`), do not send `weak-` fallback IDs with `"auto"`
- ✅ Persistence (offline) and recovery after restart (ADR-0014; additive only): distinguishes durable state (`entities`, `unreachedCommits`, opt-in `session`) from per-process state
  (`network.requests`, `isOnline`, `error`, the engine's in-memory records). `toPersistedState` / `restoreLocalState` (versioned format, validates and repairs without throwing,
  recomputes `head`, also reads old LocalState without an envelope; property test), `createPersistence` (adapter, throttle, one save at a time, `flush`),
  `createPersistedClient`, `client.resume()` / `resumeOnOnline` (the Redux-backed client also has `resume`).
  Restart tests with a real in-memory server: even after in-flight, unknown-result and NetworkFailed pushes, a server that deduplicates applies them only once; double application on old servers (H7) is pinned as a known limitation
- ✅ Conflict classification and notification (same property / deleted / authorization rejected / validation rejected / unknown result; ADR-0015; additive only): picks no winner (no LWW), takes the server's order of receipt as the result as is,
  and classifies and notifies observed events per Entity as `samePath` (overlapping changed paths, `paths`) / `rebased` / `deleted` / `unauthorized` (`unauthenticated` / `forbidden`) / `invalid` / `unknown`.
  Pure functions in sync-core (changed paths for all sp2 operators, per-segment overlap, removal of echoes of one's own operations; property test: non-overlapping operations commute),
  `onSyncEvent` / `getConflicts` / `subscribeConflicts` / `dismissConflict` (in memory only; no additions to LocalState, actions or requests),
  resolution helpers `keepLocal` / `discardLocal` / `retryPush`, `useConflicts`. Tested with a real in-memory server on both `createClient` and the Redux-backed client, also on React 18
- ✅ DevTools (ADR-0016; additive only): the engine's observation channel `onDevtoolsEvent` / `getDevtoolsSnapshot` (operations that waited in the queue, request send / result / timeout,
  lineage updates, blocking by unknown results, the registry of confirmed IDs, outcomes, conflict events; persistence saves via `Persistence.onDevtoolsEvent`).
  With no listener it creates nothing and adds no awaits or writes to the engine's flow (events are delivered right after a write, at the end of an operation, or in its own microtask).
  New package `@phenylene/devtools`: `createSyncRecorder` (ring buffer, sync state per Entity, `format: 1` of `export()`,
  no session IDs, bodies only with `includeData`), `connectReduxDevtools` (for `createClient` apps, read-only, does nothing if the extension is absent),
  `usePhenylDevtools` (works with RN), `PhenylDevtoolsPanel` (`@phenylene/devtools/web`).
  Ran the synchronization scenarios and the random differential tests on all client front ends with a recorder attached (and listeners, subscribers and an extension that throw), and confirmed they match the uninstrumented Redux path
  (the timeout paths are covered by a separate test that compares each step with and without the recorder). Also tested on React 18
- ✅ Kept as is (decided): the intermediate `prevVersionId` of a multi-op push (D12; deferred from Phase 5 to Phase 6: `compatibility.md` §5-10, `migration.md` "Decided not to change in Phase 5").
  Reason for not changing it: the bug in v4.2.0 clients' patch (D4) assumes the intermediate version, and the push VersionDiff does not carry operations, so fixing it would bring no benefit to new clients

## Follow-ups

- Splitting large pushes on the client: it sends all commits of an entity in one push. On MongoDB, one of roughly 20,000–35,000 operations does not fit into a transaction (`transactionLifetimeLimitSeconds`) and fails each time it is sent, so the entity stays stuck until the
  server's limit is raised (ADR-0022). Send at most some thousand commits per push and the rest afterwards. To decide: what the outcome of the operation is when a later part fails, and keeping the commits of one local transaction (ADR-0020) in one push.
