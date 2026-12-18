# @phenyl/react

`@phenyl/client` の LocalState を React から使うための Hooks。React 18 以上（`useSyncExternalStore`）。
React Native でも動く（`src` は DOM API と `react-dom` を使わない。後述）。

- **ローカル状態の購読**（`useEntity` / `useEntities` / `useSelector` / `useSession` / `useSyncStatus`）は
  `useSyncExternalStore` で LocalState を読むだけで、通信しない。
- **通信**（`useQuery` / `useCommand`）は明示的に呼ぶ関数を包むだけで、購読とは混ぜない。
  「Entity を取得して follow する」のは `useQuery`、「表示する」のは `useEntity`。

## 使い方

```tsx
import { createClient, PhenylClient } from "@phenyl/client";
import { createPhenylHooks } from "@phenyl/react";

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
| `useSyncStatus(name?, id?)` | `{ pendingCommits, unreachedCommits, requests, isSyncing, isOnline, error, errorKind, pushSucceeded, mustNotRecommit }`。`pendingCommits` / `unreachedCommits` は指定の範囲（Entity / Entity 名 / 全体）。`requests` と `error` は client 全体（LocalState が Entity ごとに持たないため） |
| `useQuery(fn, deps, { enabled? })` | `fn(client)` をマウント後と `deps` の変化時に実行。`{ status, data, error, isLoading, refetch }` |
| `useCommand(fn)` | `[run, state]`。`run(...args)` が `fn(client, ...args)` を実行し `{ ok, data \| error }` で resolve（reject しない）。`state` は最新の呼び出しの `{ status, data, error, isRunning, reset }` |

### `errorKind` / `pushSucceeded` / `mustNotRecommit`

`state.error` の種類（`@phenyl/client` が export するメッセージの接頭辞で判定。`syncErrorKind(error)` でも判定できる）:

- `"followUpPull"`: push は成功し、その後の pull が失敗した（`FOLLOW_UP_PULL_ERROR_PREFIX`）。pull すればよく、再 commit してはならない。
- `"pushResultWriteUnknown"`: push はサーバーで適用済みだが、結果が LocalState に書けたか不明（`PUSH_RESULT_WRITE_UNKNOWN_ERROR_PREFIX`）。再 commit してはならない。
- `"pushResultUnknown"`: push が timeout し（`requestTimeoutMs`）、サーバーが適用したか不明（`PUSH_RESULT_UNKNOWN_ERROR_PREFIX`、ADR-0009）。
  commit は残り、遅れた応答が届くまで push されない。再 commit してはならない。
- `"deleteResultUnknown"`: delete の同様の状態（`DELETE_RESULT_UNKNOWN_ERROR_PREFIX`）。
- `"timeout"`: pull などの request が timeout した（`REQUEST_TIMEOUT_ERROR_PREFIX`）。再試行してよい。
- `"other"`: それ以外（例: push の失敗。commit は残っているので `push` し直す）。

`pushSucceeded` は `followUpPull` / `pushResultWriteUnknown` のとき `true`。
`mustNotRecommit` はそれに `pushResultUnknown` を加えたとき `true`（再 commit すると二重適用になり得る）。

## 再 render と snapshot の性質

- すべての購読は `useSyncExternalStore`。`getSnapshot` は同じ状態に対して同じ値を返す（キャッシュ済み。"getSnapshot should be cached" 警告・render ループなし）。
- `useEntity` は `client.entity(name, id)`（同じ Entity に同じ handle）の `subscribe` を使う。別の Entity・別の Entity 名・
  network request の増減などへの書き込みでは再 render しない。
- `useEntities` / `useSelector` / `useSyncStatus` は selector の結果を前回の値と比較し、等しければ前回の参照を返す（再 render しない）。
- StrictMode の二重 render・effect の二重実行でも購読は正しく張り直される。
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

`@phenyl/client` の `PhenylClient` はこれを満たす。クラスではなくインターフェースなので、Redux store を状態保持先とする
アダプター（Phase 3）も plain object で実装できる（`docs/adr/0010-react-hooks-client-interface.md`、`docs/migration.md`）。
`useQuery` / `useCommand` の `fn` が受け取る client の型は `createPhenylHooks<TM, C>()` の `C`（既定 `PhenylReactClient<TM>`）。

## React Native

- `src` は DOM API（`window` / `document` / `navigator` / `localStorage` 等）と `react-dom` を使わない。
  build は `lib: ["ES2022"]`（DOM 型なし）で行い、oxlint（`no-restricted-imports` / `no-restricted-globals`）と
  `test/rn-compat.test.ts` でも検査している。
- 依存は `react`（peer）、`@phenyl/client`、`@phenyl/interfaces`、`sp2` のみ。
- テストは React DOM（`@testing-library/react` + happy-dom）で行っている。React Native 実機・`react-native` renderer での確認は未実施。

## 開発

```sh
pnpm --filter "@phenyl/react^..." build   # 依存パッケージの lib を作る
pnpm --filter @phenyl/react test          # console.error / console.warn を出したテストは失敗する
pnpm --filter @phenyl/react type-check    # type-test/ の型テストを含む
pnpm --filter @phenyl/react lint
```
