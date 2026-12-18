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
  独自の `SyncWriter`（Redux など）が書き込みを適用した後に例外を投げた場合は、操作は続行し、`state.error` に記録せず、
  操作の終了後にその例外で reject する。適用前に投げた場合は操作が失敗する（docs/synchronization.md §7）。
  **この reject は「適用されなかった」を意味せず、push の結果について何も示さない**: `commitAndPush` / `push` / `pushAndCommit` がその例外で reject しても、
  commit は適用済みで push はサーバーに適用・確定済みのことがある（未送信・送信して失敗、もあり得る）。`.catch(() => 再試行)` で同じ operation を commit / push し直すと二重適用になる。
  push 自体の失敗は reject せず `state.error`（`actionTag` がその操作の tag）に記録される。reject の値が自分の writer / subscriber の例外と
  同一（`===`）かで区別し、再試行の要否は LocalState（未確定の commit は `commits` に残る。再 commit ではなく `push` を使う）で判断する。
- `client.entity(name, id)` は同じ Entity に対して同じ handle を返す（`handle.subscribe` などは参照として安定し、`useSyncExternalStore` にそのまま渡せる）。
  `handle.follow(entity, versionId)` は `entity.id` が handle の id と違えば reject する（同期的には throw しない。何も書き込まない）。
  handle は client の寿命の間キャッシュされ、unfollow / delete / reset 後も破棄しない（問い合わせた Entity の種類数だけ増える。
  handle は状態を持たない小さなオブジェクト。Entity の種類数が際限なく増える用途ではセッションごとに client を作る）。
- `client.store` は読み取り専用（`Store<LocalStateOf<TM>>`）。実行時も `getState` / `subscribe` だけを持つ freeze されたビューで、
  渡した `LocalStore` そのものではない。書き込みはすべて client 経由で、LocalState のリセットは `client.reset()`。
  `store` オプションで渡した `LocalStore` にも client 以外から書き込まないこと（engine の lineage 管理を迂回するため）。

### Operation ID（ADR-0007）

commit ごとにクライアント内部の ID を生成し、`LocalEntityInfo.commitIds`（`commits` と同じ長さ・順序）に持つ。サーバーには送らない。

- push 応答で確定した commit は ID で照合する（同一内容の別の commit を確定済みと誤認しない）。ID の無い状態（旧バージョンが永続化した状態）には
  `"legacy-"` で始まる ID を補完し、その場合は従来どおり deep equal で照合する。
- engine はサーバーが適用した push の ID と操作を Entity ごとにメモリに覚えており（Entity ごとに直近 1000 件。ただし追加中の push の ID と commits に残っている ID は忘れない。
  Entity は 1000 個までで、記録の古い Entity から忘れる（commits のある Entity は忘れない）。
  logout / reset でも消さない。アプリの再起動で空になる）、その ID を持ち同じ操作の commit が LocalState に戻ってきても（`phenyl/replace` での復元、
  push 応答の書き込みが着地しなかった等）送らずに除去して pull する。公開の `pull` も応答の適用時にそれらの commit を除く。
- 公開 `LocalStateUpdater.commit` / `revert` は、揃った `commitIds` の整列を保つ（`commit` は legacy ID を加え、`revert` は除いた commit の ID を除く。legacy ID の commit は deep equal で照合）。揃っていない `commitIds` は `$unset` する。
- 同じ ID が別の操作に付いている（アプリが LocalState を直接書き換えて整列が崩れた）場合、その state の ID は信用せず deep equal で照合する。
  JSON コピー（永続化・復元）で `undefined` の値や Date が変わった操作は、同じ操作として扱う。
- push の送信中にその Entity の commits を書き換える・取り消すことはサポートしない（二重適用・消失があり得る）。
- `phenyl/replace` 等で tag が消えた後の push 応答の書き込みで writer が例外を投げると、`PUSH_RESULT_WRITE_UNKNOWN_ERROR_PREFIX` で始まる error を
  push の tag で記録する。push はサーバーで適用済みなので、この error で再 commit しないこと。
- push 応答の形が正しくない場合は、適用されたか不明として error（`InvalidData`）を記録し commits を残す。`transport.push` の resolve は「サーバーが適用した」ことを意味する。
- `unreachedCommits` のエントリは届かなかった commit の ID（`commitIds`）を持ち、repush はその commit だけを送る。再 follow でその Entity のエントリは消える。
- ID の生成は `createClient({ createOperationId })` / `new SyncEngine({ createOperationId })`（Redux では `createRedux({ client, createOperationId })`）で差し替えられる
  （省略時 `crypto.randomUUID()`、無ければ `crypto.getRandomValues()`、それも無ければ時刻 + カウンタ + `Math.random()`。一意であること）。

詳細は `docs/synchronization.md` §3・§7、移行時の注意は `docs/migration.md`。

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
  例外は通知が終わってから投げられた順に `onListenerError` に渡す。既定は `reportListenerError`（`console.error`。どの実行環境でも致命的でない）。
  ブラウザの `error` イベント（`window.onerror` やエラー監視）に流したい場合は `onListenerError: reportListenerErrorToHost` を渡す
  （`globalThis.reportError` を使い、無ければ `console.error`。vitest 上の jsdom / happy-dom などでは `reportError` がテスト失敗になることがある）。
  非同期に再 throw してホストの未処理例外として扱わせたい場合は `onListenerError: rethrowListenerError` を渡す
  （`queueMicrotask`、無ければ `setTimeout` で再 throw。Node では `uncaughtException` でプロセスが終了し、React Native の release build でも致命的）。
  `onListenerError` 自体が投げた例外も書き込み側には伝えず、元の listener の例外とともに `reportListenerError` で報告し、残りの例外の処理を続ける。
  Redux store（subscriber の例外が `dispatch` に伝わる）とは異なる。engine の書き込みは操作の途中で起きるので、
  書き込みが適用済みの操作が listener の例外で reject しないようにするため。

## SyncEngine を直接使う

```ts
import { SyncEngine } from "@phenyl/client";

const engine = new SyncEngine<TypeMap, W>({
  transport, // RestApiClient<TM> の push / pull / login / logout / delete
  getState, // () => LocalStateOf<TM>
  writer, // { apply(ops): W; reset(): W } — 同期的に状態を更新する
  // createOperationId, // 省略可: commit の Operation ID の生成（ADR-0007）
});

await engine.follow({ entityName: "user", entity, versionId });
await engine.commitAndPush({ entityName: "user", id, operation }, tag);
```

同期の規則は `docs/architecture.md` §3 と `docs/synchronization.md` を参照。
