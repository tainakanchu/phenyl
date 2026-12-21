# @phenylene/react

Hooks for using the LocalState of `@phenylene/sync-client` from React. Requires React 18 or later (`useSyncExternalStore`).
Also works on React Native (`src` does not use DOM APIs or `react-dom`; see below).

- **Subscribing to local state** (`useEntity` / `useEntities` / `useSelector` / `useSession` / `useSyncStatus`) only
  reads the LocalState through `useSyncExternalStore` and does no network communication.
- **Communication** (`useQuery` / `useCommand`) only wraps functions that you call explicitly, and is not mixed with subscriptions.
  "Fetch an entity and follow it" is `useQuery`; "display it" is `useEntity`.

## Usage

```tsx
import { createClient, PhenylClient } from "@phenylene/sync-client";
import { createPhenylHooks } from "@phenylene/react";

// Hooks typed for your TypeMap (checks entity names and infers entity types)
export const { PhenylProvider, useEntity, useEntities, useQuery, useCommand, useSyncStatus } =
  createPhenylHooks<TypeMap, PhenylClient<TypeMap>>();

const client = createClient<TypeMap>({ transport: new PhenylHttpClient<TypeMap>({ url }) });
await client.useEntities(["user"]);

function App() {
  return (
    <PhenylProvider client={client}>
      <UserEditor userId="..." />
    </PhenylProvider>
  );
}

function UserEditor({ userId }: { userId: string }) {
  // Communication: fetch and follow after mount (and when userId changes). Never runs during render
  const query = useQuery(
    async (client) => {
      const { entity, versionId } = await api.get({ entityName: "user", id: userId });
      await client.entity("user", userId).follow(entity, versionId);
    },
    [userId]
  );
  // Local state: re-renders only when this entity's info changes
  const user = useEntity("user", userId);
  const status = useSyncStatus("user", userId);

  if (query.status === "error") return <ErrorView error={query.error} onRetry={query.refetch} />;
  if (!user.data) return <Loading />;
  return (
    <>
      <TextInput
        value={user.data.name}
        onChangeText={(name) => user.commit({ $set: { name } })}
        onBlur={() => user.push()}
      />
      {status.pendingCommits > 0 && <Text>{status.pendingCommits} unsent</Text>}
    </>
  );
}
```

Instead of `client.entity(...).follow`, you can also use `client.pull(...)` (for an already-followed entity), `client.followAll(...)`, etc.
Generic Hooks that do not use `createPhenylHooks` (`useEntity`, etc., with `GeneralTypeMap` as the TypeMap) are also exported directly from the package.
Both use the same React context.

## API

| Hook | Description |
|---|---|
| `PhenylProvider({ client })` / `usePhenylClient()` | Provides the client to descendants / retrieves it (throws if there is no Provider) |
| `useEntity(name, id)` | `{ data, info, isFollowed, hasPendingCommits, commit, push, pull, follow, handle }`. `data` is `head ?? origin` (`undefined` if not followed). Callbacks are stable per entity. If `id` is `null` / `undefined`, it subscribes to nothing and operations reject |
| `useEntities(name)` / `useEntities(name, ids)` | All followed entities / the entities in the order of `ids` (`undefined` for those not followed). Returns the same array reference if the contents did not change (`ids` may be an inline array) |
| `useSelector(selector, isEqual?)` | Subscribes to part of the LocalState. Does not re-render if equal by `isEqual` (default `Object.is`). Pass `shallowEqual` for a selector that returns a new object |
| `useSession()` | `state.session` (`null` if absent) |
| `useSyncStatus()` / `useSyncStatus(name)` / `useSyncStatus(name, id)` | `{ pendingCommits, unreachedCommits, requests, isSyncing, isOnline, error, errorKind, pushSucceeded, mustNotRecommit }`. `pendingCommits` / `unreachedCommits` cover the given scope (all / entity name / entity). `id` requires an entity name (because `id` is unique only per entity name; `useSyncStatus(undefined, id)` is a type error and also throws at runtime). `id: null` means "no entity", as in `useEntity` (the counts are 0). **`requests` and `error` are client-wide values even when a scope is given** (because the LocalState does not hold them per entity; failures of other entities are visible too) |
| `useQuery(fn, deps, { enabled? })` | Runs `fn(client)` after mount and when `deps` change. `{ status, data, error, isLoading, refetch }`. The result is for the current `deps` / `enabled`: from the first render after `deps` change it is `loading` (`idle` if disabled), and the `data` / `error` of the previous `deps` are not shown. `data` is kept only during a `refetch` with the same `deps` |
| `useCommand(fn)` | `[run, state]`. `run(...args)` runs `fn(client, ...args)` and resolves with `{ ok, data \| error }` (never rejects). `state` is `{ status, data, error, isRunning, reset }` of the latest call. `error` only when `fn` rejects (**a failed push becomes `success`. Use `usePush` / `useDelete` for push / delete; see the next section**) |
| `usePush(name, id)` / `useDelete(name, id)` | `[run, state]`. A `useCommand` that calls the client's `pushWithOutcome` / `deleteWithOutcome`. `state.status` is `idle` / `running`, or the result of a finished call: `confirmed` / `failed` / `unknown` / `nothing` (`OperationOutcome`; see the `@phenylene/sync-client` README), or `error` if it rejected (entity not followed, or a client without these methods). `state.outcome` is the result; `state.error` is the error of `failed` / `unknown` or the rejection value. `run` resolves with `{ ok: true, data: outcome }` or `{ ok: false, error }` |
| `useResolveUnknown(name, id)` | `[resolve, state]`. A `useCommand` that calls the client's `resolveUnknown`. `resolve("retry")` clears the "unknown" result block and the error (commits remain and can be pushed again; this accepts the risk of double application); `resolve("discard")` additionally removes the sent commits and then pulls (ADR-0009). `error` on a client without `resolveUnknown`. The block exists only in in-process memory and is lifted on restart |
| `useTransaction(fn, options?)` | `[run, state]`. A `useCommand` that runs a local transaction (see below) |
| `useConflicts()` / `useConflicts(name)` / `useConflicts(name, id)` | Current conflicts (ADR-0015; `samePath` / `deleted` / `unauthorized` / `invalid` / `unknown`). Uses `useSyncExternalStore` over the client's `subscribeConflicts` / `getConflicts` and re-renders only when conflicts change. Each element has `kind`, the entity, `paths`, a formatted error and `resolutions`, and is resolved with the client's `keepLocal` / `discardLocal` / `retryPush` / `resolveUnknown` / `dismissConflict`. `id` requires an entity name; `id: null` gives an empty list. Always empty on a client without the conflict API. No winner is decided (the order in which the server receives operations is the result). `rebased` is not a conflict and is not included (receive it through the client's `onSyncEvent`) |

### Local transactions (`useTransaction`, ADR-0020)

`useTransaction((tx, ...args) => ..., options?)` returns `[run, state]` like `useCommand`: `run(...args)` runs
`client.transaction((tx) => fn(tx, ...args), options)` and resolves with `{ ok: true, data: { value, commits, entities } }`, or
`{ ok: false, error }` (never rejects). `ok: false` means nothing was applied, **except** for a `TransactionWriteError` with `applied: true`
(the store's writer threw after the batch landed, e.g. a throwing Redux subscriber): check `isTransactionWriteError(error) && error.applied`
before retrying, or the commits are applied twice. The commits are applied in one write, so a component subscribed to
several of the entities re-renders once and never sees part of the batch. Nothing is pushed (use `usePush` per entity), and there
is no atomicity on the server. A client without `transaction()` (a minimal `PhenylReactClient`) gives `{ ok: false }`.

```tsx
const [move] = useTransaction((tx, itemId: string) => {
  tx.commit({ entityName: "list", id: "a", operation: { $pull: { items: { $eq: itemId } } } })
  tx.commit({ entityName: "list", id: "b", operation: { $push: { items: itemId } } })
})
```

### Caution: failures of push / delete / login become `success` in `useCommand` (use `usePush` / `useDelete`)

`push` / `commitAndPush` / `repush` / `delete` / `login` of `@phenylene/sync-client` **do not reject** on communication failure. The failure is
recorded in `state.error` of the LocalState (`actionTag` is the request tag of that operation), and the promise resolves (for a push, the commits remain).
Therefore `useCommand((c) => c.entity("user", id).push())` becomes `{ ok: true }` / `status: "success"` even if the push fails.

- Judge failures by `error` / `errorKind` and `pendingCommits` of `useSyncStatus("user", id)` (if they remain after the push, they are unconfirmed).
  However, `error` is a single client-wide value (see the next section), so it may be the failure of a different operation.
- `ok` / `error` of `useCommand` are meaningful only for work where `fn` rejects (your own API calls, `pull`, a pull that timed out, etc.).
- Get the success or failure of each call with `usePush(name, id)` / `useDelete(name, id)` (or check `data.status` with `useCommand((c) => c.pushWithOutcome({ entityName, id }))`):

```tsx
const [push, pushState] = usePush("memo", id)
// pushState.status: "confirmed" | "failed" (you may push again) | "unknown" (do not commit again) | "nothing"
```

  For `login`, check `data.status` with `useCommand((c) => c.loginWithOutcome(payload))`.

### `errorKind` / `pushSucceeded` / `mustNotRecommit`

The kind of `state.error` (determined by the predicate functions of `@phenylene/sync-client`, such as `isFollowUpPullError`, based on the message prefix; `syncErrorKind(error)` can also determine it):

- `"followUpPull"`: the push succeeded and the subsequent pull failed (`FOLLOW_UP_PULL_ERROR_PREFIX`). Pulling is enough; do not commit again.
- `"pushResultWriteUnknown"`: the push has been applied on the server, but it is unknown whether the result could be written to the LocalState (`PUSH_RESULT_WRITE_UNKNOWN_ERROR_PREFIX`). Do not commit again.
- `"pushResultUnknown"`: the push timed out (`requestTimeoutMs`), or the server failed without indicating the result (an `"unknown"` mark, an `InternalServer` without a mark, a malformed response),
  a pull could not confirm it either, and it is unknown whether the server applied it (`PUSH_RESULT_UNKNOWN_ERROR_PREFIX`, ADR-0009).
  The commits remain and are not pushed until the result becomes known (a late response, or a pull of that entity returns the versionId at the time of sending), or until `useResolveUnknown` / following again. Do not commit again.
- `"deleteResultUnknown"`: the same state for a delete (`DELETE_RESULT_UNKNOWN_ERROR_PREFIX`).
- `"timeout"`: a request such as a pull timed out (`REQUEST_TIMEOUT_ERROR_PREFIX`). You may retry.
  A pull that timed out rejects and is not written to `state.error`, so **`errorKind` of `useSyncStatus` is never `"timeout"`**.
  It is obtained only with `syncErrorKind(query.error)` (the error received by `useQuery` / `useCommand`). A push / delete that timed out
  becomes `"pushResultUnknown"` / `"deleteResultUnknown"`.
- `"other"`: anything else (e.g. a push failure; the commits remain, so `push` again).

`pushSucceeded` is `true` for `followUpPull` / `pushResultWriteUnknown`.
`mustNotRecommit` is `true` for those plus `pushResultUnknown` (committing again could apply twice).

**There is only one `state.error`** (overwritten by the latest error). If another operation (such as a pull of another entity) fails after `pushResultUnknown`,
`errorKind` / `mustNotRecommit` reflect that new error, and the information "do not commit again" disappears from `useSyncStatus`
(the push block itself remains in the client). `mustNotRecommit` being `false` does not mean "you may commit again".
Failed commits remain in the LocalState, so as a rule, the application should `push` again rather than commit again.

## Re-rendering and snapshot properties

- All subscriptions use `useSyncExternalStore`. `getSnapshot` returns the same value for the same state (cached; no "getSnapshot should be cached" warning and no render loop).
- `useEntity` uses `subscribe` of `client.entity(name, id)` (the same handle for the same entity). Writes to another entity, another entity name,
  changes in the number of network requests, etc. do not re-render it.
- `useEntities` / `useSelector` / `useSyncStatus` compare the selector result with the previous value and return the previous reference if equal (no re-render).
- Subscriptions are correctly re-established under StrictMode's double render and double effect execution.
- Tests run on both React 19 and React 18 (`modules/react-react18` runs the same tests with React 18 aliased, and is included in `turbo test`).
  Each runs in two ways: with `createClient` and with the Redux-backed client (`createReduxPhenylClient`) (`vitest.redux.config.mts`).
- Under StrictMode (in development), `useQuery` runs `fn` twice on mount and discards the result of the first run. Make `fn` safe to repeat (pull / follow are).
  It also discards results of runs made stale by a deps change or refetch, and results after unmount.

## Client interface (using with Redux)

All the Hooks require of the client is `PhenylReactClient<TM>`:

```ts
interface PhenylReactClient<TM> {
  getState(): LocalStateOf<TM>;            // same reference if nothing changed
  subscribe(listener: () => void): () => void;
  entity<EN>(name: EN, id: string): EntityHandle<TM, EN>; // same handle for the same entity
}
```

`PhenylClient` of `@phenylene/sync-client` satisfies this. To use the Hooks while keeping the Redux store as the place that holds the state, pass
`createReduxPhenylClient` of `@phenylene/redux` (or `createRedux(...).connect(store)`). It has the same public API as `PhenylClient`, and
`usePush` / `useDelete` / `useResolveUnknown` also work (`docs/adr/0011-redux-backed-client.md`; for migration steps, see `docs/migration.md`).

```tsx
const phenylRedux = createRedux<TypeMap>({ client: httpClient });
const store = createStore(
  combineReducers({ phenyl: phenylRedux.reducer, todos }),
  applyMiddleware(phenylRedux.middleware)
);
const client = phenylRedux.connect(store);
export const hooks = createPhenylHooks<TypeMap, ReduxPhenylClient<TypeMap>>();

<Provider store={store}>
  <hooks.PhenylProvider client={client}>
    <App />
  </hooks.PhenylProvider>
</Provider>;
```

Operations of the Hooks are dispatched as the existing actions (`phenyl/commit` / `phenyl/push` ...). Actions of other reducers do not cause re-renders.
The type of the client received by `fn` of `useQuery` / `useCommand` is `C` of `createPhenylHooks<TM, C>()` (default `PhenylReactClient<TM>`).

## React Native

- `src` does not use DOM APIs (`window` / `document` / `navigator` / `localStorage`, etc.) or `react-dom`.
  The build uses `lib: ["ES2022"]` (no DOM types), and this is also checked by oxlint (`no-restricted-imports` (`react-dom` and `react-dom/*`) /
  `no-restricted-globals` on `src/**/*.{ts,tsx}`) and by `test/rn-compat.test.ts` (scans everything under `src` recursively; also detects side-effect imports, dynamic imports and `require`).
- Dependencies are only `react` (peer), `@phenylene/sync-client`, `@phenylene/interfaces` and `sp2`.
- Tests run on React DOM (`@testing-library/react` + happy-dom). Verification on real React Native devices or with the `react-native` renderer has not been done.

### Persistence (React Native example)

Persisting the LocalState and recovering after a restart is done with `createPersistedClient` / `resume()` of `@phenylene/sync-client` (ADR-0014; for adapter examples, see the `@phenylene/sync-client` README).
Pass the client to `PhenylProvider` after it has been fully created:

```tsx
function Root() {
  const [ready, setReady] = useState<{ client: PhenylClient<TypeMap>; persistence: Persistence }>();
  const [failed, setFailed] = useState<unknown>();
  useEffect(() => {
    let cancelled = false;
    createPersistedClient<TypeMap>({
      transport,
      resumeOnOnline: true,
      persistence: { adapter: asyncStorageAdapter("phenyl"), session: true },
    })
      .then(({ client, persistence, report }) => {
        if (cancelled) return persistence.stop();
        // Discarded parts (may contain entity contents or the session id, so do not log them as they are)
        if (report.status === "repaired") handleRestoreIssues(report);
        setReady({ client, persistence });
        void client.resume();
      })
      .catch((e) => {
        // A load failure, an unreadable snapshot (UnreadablePersistedStateError), or a snapshot whose commits could not be restored (PersistedCommitsDroppedError).
        // Show an error screen (the saved data has not been overwritten), or, if the user chooses, recreate it with discardUnreadable: true
        if (!cancelled) setFailed(e);
      });
    return () => {
      cancelled = true;
    };
  }, []);
  useEffect(() => {
    if (!ready) return;
    const sub = AppState.addEventListener("change", (s) => {
      if (s !== "active") void ready.persistence.flush();
    });
    return () => sub.remove();
  }, [ready]);
  if (failed) return <RestoreError error={failed} />;
  if (!ready) return <Splash />;
  return (
    <hooks.PhenylProvider client={ready.client}>
      <App />
    </hooks.PhenylProvider>
  );
}
```

## Development

```sh
pnpm --filter "@phenylene/react^..." build   # builds lib of the dependency packages (including @phenylene/redux in devDependencies)
pnpm --filter @phenylene/react test          # runs twice: createClient and the Redux-backed client. A test that outputs console.error / console.warn fails
pnpm --filter @phenylene/react test:react18  # runs the same tests on React 18 (the lowest supported version) (modules/react-react18)
pnpm --filter @phenylene/react type-check    # includes the type tests in type-test/
pnpm --filter @phenylene/react lint
```
