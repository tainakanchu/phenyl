# @phenyl/client

Phenyl サーバーとローカル状態（`LocalState`）を同期する、フレームワーク非依存のクライアント。
純粋な状態遷移は `@phenyl/sync-core` が持ち、このパッケージは通信・per-entity キュー・
lineage（世代）管理などの副作用側（`SyncEngine`）と、単体で使える Store / client API を持つ。
`@phenyl/redux` の middleware も同じ `SyncEngine` の薄いアダプターで、同期ロジックは一つしかない。

## 使い方

```ts
import { createClient, createLocalStore } from "@phenyl/client";
import PhenylHttpClient from "@phenyl/http-client";

const client = createClient<TypeMap>({
  transport: new PhenylHttpClient<TypeMap>({ url }), // push / pull / login / logout / delete を使う
  store: createLocalStore<TypeMap>(), // 省略時は新しい createLocalStore()
});

await client.useEntities(["user"]);

const user = client.entity("user", userId);
await user.follow(entity, versionId); // サーバーから取得済みの Entity を登録
user.commit({ $set: { name: "Alice" } }); // ローカルへは同期的に反映される
user.get(); // => { id, name: "Alice", ... }（head ?? origin。未 follow なら undefined）
await user.push();
await user.pull();

const unsubscribe = user.subscribe(() => {
  // この Entity の info（origin / commits / head / versionId）の参照が変わったときだけ呼ばれる
});

// React: useSyncExternalStore(client.subscribe, client.getState)
```

### client のメソッド

`follow` / `followAll` / `unfollow` / `commit` / `push` / `pull` / `commitAndPush` / `pushAndCommit` /
`repush` / `delete` / `login` / `logout` / `setSession` / `unsetSession` / `patch` / `resolveError` /
`online` / `offline` / `useEntities` は `@phenyl/redux` の同名 action の payload をそのまま引数に取る
（network request の tag は内部で生成する）。加えて `reset()`（同期）、`getState()`、`subscribe()`、`entity()`。

- 戻り値はすべて操作の完了（通信・追従 pull を含む）で resolve する `Promise<void>`。ローカルへの書き込みはメソッドが戻る前に同期的に終わっている。
- 失敗の扱いは Redux と同じ: push 系・delete・login の失敗は `state.error` に記録して resolve、pull と logout は reject。
  一度も follow していない Entity への `commit` / `push` / `pull` / `commitAndPush` / `pushAndCommit` は reject、`patch` は何もしない（no-op）。
- listener（`subscribe`）の例外で操作が reject することはない（Store の項を参照）。
- `client.entity(name, id)` は同じ Entity に対して同じ handle を返す（`handle.subscribe` などは参照として安定し、`useSyncExternalStore` にそのまま渡せる）。
  `handle.follow(entity, versionId)` は `entity.id` が handle の id と違えば throw する。
- `client.store` は読み取り専用（`Store<LocalStateOf<TM>>`）。書き込みはすべて client 経由で、LocalState のリセットは `client.reset()`。
  `store` オプションで渡した `LocalStore` にも client 以外から書き込まないこと（engine の lineage 管理を迂回するため）。

### Store

```ts
interface Store<S> {
  getState(): S;
  subscribe(listener: () => void): () => void; // useSyncExternalStore 互換
}
interface LocalStore<TM> extends Store<LocalStateOf<TM>> {
  apply(ops: GeneralUpdateOperation[]): LocalStateOf<TM>; // sp2 update（ADR-0008）
  reset(): LocalStateOf<TM>;
}
```

`createLocalStore(initial?, { onListenerError? })` の性質:

- 書き込みは同期的。listener は状態を設定した後に呼ばれる。
- `reset()` は `createInitialState()`（空の LocalState）に戻す（`initial` ではない）。
- 変化のない書き込み（operation なし、または結果が deep equal）は同一参照のままで通知しない。
- 書き込まれなかった部分は参照を保つ（structural sharing）。
- listener の中から書き込んでよい（再入）。通知は再帰せず、現在の通知が終わってから全 listener をもう一巡する。
  すべての listener が最終状態を見る。通知中の unsubscribe も安全。
  ただし毎回変化を書き込む listener は通知を終わらせない（無限ループ）。条件が満たされたら書き込まないこと。
- listener の例外は書き込み側に伝えない。例外を投げた listener があっても残りの listener と後続の巡回は続き、`apply` / `reset` は正常に戻る。
  例外は通知が終わってから投げられた順に `onListenerError` に渡す。既定は `queueMicrotask(() => { throw error })`
  （ホストの未処理例外として報告される）。`onListenerError` 自体が投げた例外は書き込み側に伝わる。
  Redux store（subscriber の例外が `dispatch` に伝わる）とは異なる。engine の書き込みは操作の途中で起きるので、
  書き込みが適用済みの操作が listener の例外で reject しないようにするため。

## SyncEngine を直接使う

```ts
import { SyncEngine } from "@phenyl/client";

const engine = new SyncEngine<TypeMap, W>({
  transport, // RestApiClient<TM> の push / pull / login / logout / delete
  getState, // () => LocalStateOf<TM>
  writer, // { apply(ops): W; reset(): W } — 同期的に状態を更新する
});

await engine.follow({ entityName: "user", entity, versionId });
await engine.commitAndPush({ entityName: "user", id, operation }, tag);
```

同期の規則は `docs/architecture.md` §3 と `docs/synchronization.md` を参照。
