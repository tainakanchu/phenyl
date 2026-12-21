# @phenylene/react

`@phenylene/sync-client` の LocalState を React から使うための Hooks。React 18 以上（`useSyncExternalStore`）。
React Native でも動く（`src` は DOM API と `react-dom` を使わない。後述）。

- **ローカル状態の購読**（`useEntity` / `useEntities` / `useSelector` / `useSession` / `useSyncStatus`）は
  `useSyncExternalStore` で LocalState を読むだけで、通信しない。
- **通信**（`useQuery` / `useCommand`）は明示的に呼ぶ関数を包むだけで、購読とは混ぜない。
  「Entity を取得して follow する」のは `useQuery`、「表示する」のは `useEntity`。

## 使い方

```tsx
import { createClient, PhenylClient } from "@phenylene/sync-client";
import { createPhenylHooks } from "@phenylene/react";

// TypeMap に合わせて型付けした Hooks（Entity 名の検査と Entity 型の推論）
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
  // 通信: マウント後（と userId の変化時）に取得して follow する。render 中には実行しない
  const query = useQuery(
    async (client) => {
      const { entity, versionId } = await api.get({ entityName: "user", id: userId });
      await client.entity("user", userId).follow(entity, versionId);
    },
    [userId]
  );
  // ローカル状態: この Entity の info が変わったときだけ再 render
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
      {status.pendingCommits > 0 && <Text>未送信 {status.pendingCommits} 件</Text>}
    </>
  );
}
```

`client.entity(...).follow` の代わりに `client.pull(...)`（follow 済みの Entity）、`client.followAll(...)` なども使える。
`createPhenylHooks` を使わない汎用の Hooks（`useEntity` など、TypeMap は `GeneralTypeMap`）もパッケージから直接 export している。
どちらも同じ React context を使う。

## API

| Hook | 内容 |
|---|---|
| `PhenylProvider({ client })` / `usePhenylClient()` | client を配下に渡す / 取り出す（Provider が無ければ throw） |
| `useEntity(name, id)` | `{ data, info, isFollowed, hasPendingCommits, commit, push, pull, follow, handle }`。`data` は `head ?? origin`（未 follow なら `undefined`）。callback は Entity ごとに安定。`id` が `null` / `undefined` なら何も購読せず、操作は reject |
| `useEntities(name)` / `useEntities(name, ids)` | follow 済みの全 Entity / `ids` の順の Entity（未 follow は `undefined`）。中身が変わらなければ同じ配列参照を返す（`ids` はインライン配列でよい） |
| `useSelector(selector, isEqual?)` | LocalState の一部を購読。`isEqual`（既定 `Object.is`）で等しければ再 render しない。新しいオブジェクトを返す selector には `shallowEqual` を渡す |
| `useSession()` | `state.session`（無ければ `null`） |
| `useSyncStatus()` / `useSyncStatus(name)` / `useSyncStatus(name, id)` | `{ pendingCommits, unreachedCommits, requests, isSyncing, isOnline, error, errorKind, pushSucceeded, mustNotRecommit }`。`pendingCommits` / `unreachedCommits` は指定の範囲（全体 / Entity 名 / Entity）。`id` には Entity 名が必須（`id` は Entity 名ごとにしか一意でないため。`useSyncStatus(undefined, id)` は型エラー・実行時も throw）。`id: null` は `useEntity` と同じく「Entity なし」（件数は 0）。**`requests` と `error` は範囲を指定しても client 全体の値**（LocalState が Entity ごとに持たないため。別の Entity の失敗も見える） |
| `useQuery(fn, deps, { enabled? })` | `fn(client)` をマウント後と `deps` の変化時に実行。`{ status, data, error, isLoading, refetch }`。結果は現在の `deps` / `enabled` のもの: `deps` が変わった最初の render から `loading`（無効なら `idle`）で、前の `deps` の `data` / `error` は見せない。`data` を残すのは同じ `deps` の `refetch` 中だけ |
| `useCommand(fn)` | `[run, state]`。`run(...args)` が `fn(client, ...args)` を実行し `{ ok, data \| error }` で resolve（reject しない）。`state` は最新の呼び出しの `{ status, data, error, isRunning, reset }`。`fn` が reject したときだけ `error`（**push の失敗は `success` になる。push / delete には `usePush` / `useDelete` を使う。次節**） |
| `usePush(name, id)` / `useDelete(name, id)` | `[run, state]`。client の `pushWithOutcome` / `deleteWithOutcome` を呼ぶ `useCommand`。`state.status` は `idle` / `running` と、終わった呼び出しの結果 `confirmed` / `failed` / `unknown` / `nothing`（`OperationOutcome`。`@phenylene/sync-client` README）、reject した場合（未 follow の Entity、これらのメソッドの無い client）は `error`。`state.outcome` は結果、`state.error` は `failed` / `unknown` の error か reject の値。`run` は `{ ok: true, data: outcome }` か `{ ok: false, error }` で resolve |
| `useResolveUnknown(name, id)` | `[resolve, state]`。client の `resolveUnknown` を呼ぶ `useCommand`。`resolve("retry")` は結果不明のブロックと error を消す（commit は残り、push し直せる。二重適用の危険を受け入れる）、`resolve("discard")` は加えて送った commit を除いてから pull する（ADR-0009）。`resolveUnknown` の無い client では `error`。ブロックはプロセス内のメモリだけにあり、再起動で外れる |
| `useConflicts()` / `useConflicts(name)` / `useConflicts(name, id)` | 現在の競合（ADR-0015。`samePath` / `deleted` / `unauthorized` / `invalid` / `unknown`）。client の `subscribeConflicts` / `getConflicts` の `useSyncExternalStore` で、競合が変わったときだけ再 render する。各要素は `kind`・Entity・`paths`・整形したエラー・`resolutions` を持ち、client の `keepLocal` / `discardLocal` / `retryPush` / `resolveUnknown` / `dismissConflict` で解く。`id` には Entity 名が必須、`id: null` は空。競合の API の無い client では常に空。勝者は決めない（サーバーの受信順がそのまま結果）。`rebased` は競合ではないので含まない（client の `onSyncEvent` で受け取る） |

### 注意: push / delete / login の失敗は `useCommand` では `success` になる（`usePush` / `useDelete` を使う）

`@phenylene/sync-client` の `push` / `commitAndPush` / `repush` / `delete` / `login` は、通信の失敗で **reject しない**。失敗は
LocalState の `state.error`（`actionTag` はその操作の request tag）に記録され、promise は resolve する（push なら commit は残る）。
そのため `useCommand((c) => c.entity("user", id).push())` は push が失敗しても `{ ok: true }` / `status: "success"` になる。

- 失敗は `useSyncStatus("user", id)` の `error` / `errorKind` と `pendingCommits`（push 後も残っていれば未確定）で判断する。
  ただし `error` は client 全体の一つの値（次節）なので、別の操作の失敗のこともある。
- `useCommand` の `ok` / `error` が意味を持つのは、`fn` が reject する処理（利用者の API 呼び出し、`pull`、timeout した pull など）だけ。
- 呼び出しごとの成否は `usePush(name, id)` / `useDelete(name, id)`（または `useCommand((c) => c.pushWithOutcome({ entityName, id }))` で `data.status` を見る）で得る:

```tsx
const [push, pushState] = usePush("memo", id)
// pushState.status: "confirmed" | "failed"（push し直してよい）| "unknown"（再 commit しない）| "nothing"
```

  `login` は `useCommand((c) => c.loginWithOutcome(payload))` で `data.status` を見る。

### `errorKind` / `pushSucceeded` / `mustNotRecommit`

`state.error` の種類（`@phenylene/sync-client` の判定関数 `isFollowUpPullError` などで判定。メッセージの接頭辞による。`syncErrorKind(error)` でも判定できる）:

- `"followUpPull"`: push は成功し、その後の pull が失敗した（`FOLLOW_UP_PULL_ERROR_PREFIX`）。pull すればよく、再 commit してはならない。
- `"pushResultWriteUnknown"`: push はサーバーで適用済みだが、結果が LocalState に書けたか不明（`PUSH_RESULT_WRITE_UNKNOWN_ERROR_PREFIX`）。再 commit してはならない。
- `"pushResultUnknown"`: push が timeout した（`requestTimeoutMs`）か、サーバーが結果を示さずに失敗し（`"unknown"` の印、印の無い `InternalServer`、形の不正な応答）、
  pull でも確かめられず、サーバーが適用したか不明（`PUSH_RESULT_UNKNOWN_ERROR_PREFIX`、ADR-0009）。
  commit は残り、結果が分かる（遅れた応答、その Entity の pull で送信時の versionId が返る）か、`useResolveUnknown` / follow し直しまで push されない。再 commit してはならない。
- `"deleteResultUnknown"`: delete の同様の状態（`DELETE_RESULT_UNKNOWN_ERROR_PREFIX`）。
- `"timeout"`: pull などの request が timeout した（`REQUEST_TIMEOUT_ERROR_PREFIX`）。再試行してよい。
  timeout した pull は reject し、`state.error` には書かれないので、**`useSyncStatus` の `errorKind` が `"timeout"` になることはない**。
  `syncErrorKind(query.error)`（`useQuery` / `useCommand` が受け取った error）でだけ得られる。timeout した push / delete は
  `"pushResultUnknown"` / `"deleteResultUnknown"` になる。
- `"other"`: それ以外（例: push の失敗。commit は残っているので `push` し直す）。

`pushSucceeded` は `followUpPull` / `pushResultWriteUnknown` のとき `true`。
`mustNotRecommit` はそれに `pushResultUnknown` を加えたとき `true`（再 commit すると二重適用になり得る）。

**`state.error` は一つしかない**（最後のエラーで上書きされる）。`pushResultUnknown` の後に別の操作（別 Entity の pull など）が失敗すると、
`errorKind` / `mustNotRecommit` はその新しいエラーのものになり、「再 commit してはならない」という情報は `useSyncStatus` から消える
（push の block 自体は client 内に残る）。`mustNotRecommit` が `false` であることは「再 commit してよい」ことを意味しない。
失敗した commit は LocalState に残るので、アプリケーションは再 commit せず `push` し直すのを原則にする。

## 再 render と snapshot の性質

- すべての購読は `useSyncExternalStore`。`getSnapshot` は同じ状態に対して同じ値を返す（キャッシュ済み。"getSnapshot should be cached" 警告・render ループなし）。
- `useEntity` は `client.entity(name, id)`（同じ Entity に同じ handle）の `subscribe` を使う。別の Entity・別の Entity 名・
  network request の増減などへの書き込みでは再 render しない。
- `useEntities` / `useSelector` / `useSyncStatus` は selector の結果を前回の値と比較し、等しければ前回の参照を返す（再 render しない）。
- StrictMode の二重 render・effect の二重実行でも購読は正しく張り直される。
- テストは React 19 と React 18 の両方で実行する（`modules/react-react18` が同じテストを React 18 に alias して実行し、`turbo test` に含まれる）。
  それぞれ `createClient` と Redux-backed client（`createReduxPhenylClient`）の 2 通りで実行する（`vitest.redux.config.mts`）。
- `useQuery` は StrictMode（開発時）ではマウント時に `fn` を 2 回実行し、1 回目の結果を捨てる。`fn` は繰り返してよい処理にする（pull / follow はそう）。
  deps の変化・refetch で古くなった実行の結果、アンマウント後の結果も捨てる。

## client のインターフェース（Redux との併用）

Hooks が client に求めるのは `PhenylReactClient<TM>` だけ:

```ts
interface PhenylReactClient<TM> {
  getState(): LocalStateOf<TM>;            // 変化がなければ同一参照
  subscribe(listener: () => void): () => void;
  entity<EN>(name: EN, id: string): EntityHandle<TM, EN>; // 同じ Entity に同じ handle
}
```

`@phenylene/sync-client` の `PhenylClient` はこれを満たす。Redux store を状態保持先にしたまま Hooks を使うには、`@phenylene/redux` の
`createReduxPhenylClient`（または `createRedux(...).connect(store)`）を渡す。`PhenylClient` と同じ公開 API を持ち、
`usePush` / `useDelete` / `useResolveUnknown` も使える（`docs/adr/0011-redux-backed-client.md`、移行手順は `docs/migration.md`）。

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

Hooks の操作は従来の action（`phenyl/commit` / `phenyl/push` ...）として dispatch される。他の reducer の action では再 render しない。
`useQuery` / `useCommand` の `fn` が受け取る client の型は `createPhenylHooks<TM, C>()` の `C`（既定 `PhenylReactClient<TM>`）。

## React Native

- `src` は DOM API（`window` / `document` / `navigator` / `localStorage` 等）と `react-dom` を使わない。
  build は `lib: ["ES2022"]`（DOM 型なし）で行い、oxlint（`src/**/*.{ts,tsx}` に `no-restricted-imports`（`react-dom` と `react-dom/*`）/
  `no-restricted-globals`）と `test/rn-compat.test.ts`（`src` 以下を再帰的に走査。副作用 import・動的 import・`require` も検出）でも検査している。
- 依存は `react`（peer）、`@phenylene/sync-client`、`@phenylene/interfaces`、`sp2` のみ。
- テストは React DOM（`@testing-library/react` + happy-dom）で行っている。React Native 実機・`react-native` renderer での確認は未実施。

### 永続化（React Native の例）

LocalState の永続化と再起動後の復帰は `@phenylene/sync-client` の `createPersistedClient` / `resume()`（ADR-0014。adapter の例は `@phenylene/sync-client` の README）。
client を作り終えてから `PhenylProvider` に渡す:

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
        // 捨てた部分（Entity の内容・session id を含み得るので、そのままログに出さない）
        if (report.status === "repaired") handleRestoreIssues(report);
        setReady({ client, persistence });
        void client.resume();
      })
      .catch((e) => {
        // load の失敗、読めないスナップショット（UnreadablePersistedStateError）、commit を復元できなかったスナップショット（PersistedCommitsDroppedError）。
        // error 画面を出す（保存されたデータは上書きされていない）か、利用者が選べば discardUnreadable: true で作り直す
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

## 開発

```sh
pnpm --filter "@phenylene/react^..." build   # 依存パッケージ（devDependencies の @phenylene/redux を含む）の lib を作る
pnpm --filter @phenylene/react test          # createClient と Redux-backed client の 2 回。console.error / console.warn を出したテストは失敗する
pnpm --filter @phenylene/react test:react18  # 同じテストを React 18（サポートする下限）で実行（modules/react-react18）
pnpm --filter @phenylene/react type-check    # type-test/ の型テストを含む
pnpm --filter @phenylene/react lint
```
