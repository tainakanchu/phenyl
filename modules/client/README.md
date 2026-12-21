# @phenylene/sync-client

Phenyl サーバーとローカル状態（`LocalState`）を同期する、フレームワーク非依存のクライアント。
純粋な状態遷移は `@phenylene/sync-core` が持ち、このパッケージは通信・per-entity キュー・
lineage（世代）管理などの副作用側（`SyncEngine`）と、単体で使える Store / client API を持つ。
`@phenylene/redux` の middleware も同じ `SyncEngine` の薄いアダプターで、同期ロジックは一つしかない。

## 使い方

```ts
import { createClient, createLocalStore } from "@phenylene/sync-client";
import PhenylHttpClient from "@phenylene/http-client";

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
`online` / `offline` / `useEntities` は `@phenylene/redux` の同名 action の payload をそのまま引数に取る
（network request の tag は内部で生成する）。加えて `reset()`（同期）、`getState()`、`subscribe()`、`entity()`、`resume()`（下記「永続化と再起動後の復帰」）。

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

### 操作の結果（`pushWithOutcome` など）

`pushWithOutcome` / `commitAndPushWithOutcome` / `pushAndCommitWithOutcome` / `deleteWithOutcome` / `loginWithOutcome` は、
同名の操作と同じことをし（LocalState への書き込み・`state.error` への記録も同じ）、`Promise<void>` の代わりに結果 `OperationOutcome` で resolve する
（追加の API。`push()` などの戻り値と、`@phenylene/redux` の dispatch の戻り値は変わらない）。reject する条件は同名の操作と同じ。

```ts
const { status, error, followUpError, tag } = await client.pushWithOutcome({ entityName: "memo", id })
```

| `status` | 意味 | アプリの扱い |
|---|---|---|
| `"confirmed"` | サーバーが適用した（delete: 削除した、login: ログインした）。送信後に follow し直す・reset して応答を破棄した場合と、サーバーが適用済みと分かっている commit を除いただけで送るものが無かった場合も含む | 済み。`followUpError` があれば、適用後の処理が失敗した（stale な応答の後の追従 pull・破棄した応答の追いつき pull の失敗、結果の書き込みが観測できない）。`state.error` にも記録される。再 commit しない（pull すればよい） |
| `"failed"` | 「適用していない」として扱う失敗。`error` は request の error。`isNotAppliedError(error)` が true（サーバーが `detail.writeResult: "notApplied"` と印を付けた error、または印の無い `InternalServer` 以外のサーバーの error）なら適用していない。結果不明の push / delete を pull で確かめて、適用されていないと分かった場合もこれ。`NetworkFailed` などクライアント側の失敗は従来どおり送信失敗として扱うが、サーバーが適用した可能性は残る（H7） | commits は残る。`push` し直す（再 commit しない。クライアント側の失敗では二重適用の可能性がある） |
| `"unknown"` | 適用されたか分からない（タイムアウト、`"unknown"` の印または印の無い `InternalServer` で、pull でも確かめられなかった、形の不正な応答）。または、先行する push / delete の結果が不明なため送らずに拒否した。`error` は結果不明の error（`isPushResultUnknownError` / `isDeleteResultUnknownError`） | **再 commit しない**（ADR-0009）。ブロックが解けるまで push は拒否される（解き方は下記「タイムアウト」） |
| `"nothing"` | 何も送らず、何も記録しなかった（push する commit が無い、先に並んだ push が送信済み、待っている間に unfollow / reset された） | 何もしない |

- 結果を決めるのはその操作自身の request だけ。タイムアウトの後に届いた遅れた応答は、返した結果（`unknown`）を変えない（LocalState には従来どおり反映される）。
- engine は、操作が分岐した場所で結果を記録する（`SyncEngine.trackOutcome(tag)` / `takeOutcome(tag)`）。`state.error` を後から読む方式ではないので、
  並行する操作の error を取り違えない。tag を追跡しない操作（`@phenylene/redux` の action など）は何も記録しない。
- `repush` には無い（一つの tag で複数のエントリを送るため）。
- 独自の `SyncWriter` の例外で操作が reject した場合は結果を返さない（`reject` の扱いは上記のとおり）。

### 開発用の観測（ADR-0016）

`client.onDevtoolsEvent(listener)` は engine の事象（キューで待った操作、request の送信・結果・タイムアウト、lineage の更新、
結果不明のブロック、確定した Operation ID、outcome、競合の事象）を、`client.getDevtoolsSnapshot()` は engine のメモリ上の記録の
写しを返す。観測だけで、同期の挙動は変わらない。セッション ID・資格情報は含まず、Entity の本文と操作は `data` の下に参照で入る。
通常は `@phenylene/devtools` の `createSyncRecorder` / `connectReduxDevtools` / `usePhenylDevtools` から使う（整形とコピーをする）。

### 競合の分類と通知（ADR-0015）

サーバーは push を最新版の上に適用する（受信順。`versionId` による競合検出はしない）。client は勝者を決めず（LWW にしない）、
観測した事象を Entity ごとに分類して通知する。LocalState・action・request は増えない（メモリのみ。再起動で消える）。

```ts
const off = client.onSyncEvent((e) => log(e.kind, e.entityName, e.id, e.paths))
const conflicts = client.getConflicts("memo", id) // 変わるまで同じ凍結した配列
const unsubscribe = client.subscribeConflicts(() => render())
```

| `kind` | 意味 | `resolutions`（推奨する解決） |
|---|---|---|
| `rebased`（通知のみ） | サーバーに他者の操作があったが、ローカルの操作と変更パスが重ならなかった | — |
| `samePath`（`paths`） | 他者の操作とローカルの操作（送った操作と残っている commits）の変更パスが重なった（`a.b` と `a.b.c` も）。送った操作はサーバーが他者の後に適用済み、まだ push していない commits は push すると他者の後に適用される | まだ push していない commits が関わる: `keepLocal` / `discardLocal` / `dismiss`。送った操作だけ: `dismiss` |
| `deleted` | 追従中の Entity にサーバーが NotFound（サーバーで削除された） | `unfollow` |
| `unauthorized`（`reason`） | Unauthorized（`unauthenticated`: セッション無し・失効、`authorize` が false）/ Forbidden（`forbidden`: 定義が投げた） | `reauthenticate` → `retryPush`、`discardLocal`（pull の失敗: `reauthenticate` → `pull`、forbidden は `unfollow`） |
| `invalid` | 検証で拒否された（`"Validation Failed."`、その他の BadRequest）。同じ commits はまた拒否される | `discardLocal`（pull の失敗: `pull`） |
| `unknown`（`reason`） | 結果不明の push / delete、push 結果の書き込み不明、push 後の pull の失敗、pull のタイムアウト | `resolveUnknown` / `pull` |

- 事象には `source`（`push` / `pull` / `patch` / `delete`）、`tag`（あれば）、整形したエラー（`type` / `at` / `message` / `writeResult` だけ。
  stack と `detail` は含めない）が付く。事象は対応する LocalState の書き込みの直後に配られる。listener の例外は `onSyncListenerError`
  （既定は `console.error`）に報告され、操作は続く。
- 自分の操作のエコー（送信中の push の VersionDiff、古くなった push の後の pull に含まれる自分の push）は他者の操作として扱わない。
  push 応答の他者の操作（push の base から push までのもの）は、適用済みかもしれない操作を再送した push のときだけエコーを除く。
  それ以外では、送った操作と同じ他者の操作（両方が `$inc {n: 1}`）も `samePath` として報告する。
- 失敗の競合は追従中の Entity についてだけ保持する。
  全体の Entity を返す応答（`hasEntity: 1` など）では `samePath` / `rebased` を判定しない。
- NetworkFailed は競合ではない（`unreachedCommits` に入り、再送の対象）。
- 競合は、成り立たなくなったとき（push の確定で失敗の競合と `keepLocal` を勧める `samePath`、pull の成功で `deleted` と pull で解ける `unknown`、ブロックの解除）、
  Entity の follow し直し・unfollow・delete・`resolveUnknown`・logout・reset、`dismissConflict(entity, kind?)` で消える。
- `state.error` は従来どおり記録される。`classifySyncFailure(error)` は outcome の `error` にも使える。

解決の補助（アプリが明示的に呼ぶ。既存の操作の組み合わせで、Redux-backed client でも同じ）:

| メソッド | すること |
|---|---|
| `keepLocal(entity)` | commits をそのまま push する（サーバーは他者の後に適用する。何もマージしない）。`samePath` は push の確定で消える（失敗・拒否なら残る）。push の outcome で resolve |
| `discardLocal(entity)` | commits を捨ててサーバーの状態を取る: 確定済みの origin / versionId で follow し直し、pull する。結果不明の push はサーバーで適用されているかもしれない。`deleted` には使わない（unfollow する） |
| `retryPush(entity, { acceptDoubleApply? })` | 失敗の競合を消して push し直す（再ログイン後など）。結果不明の push / delete があるときは、既定ではサーバーが重複排除を証明済みのときだけ送り、そうでなければ拒否される（outcome `unknown`、競合は残る）。`acceptDoubleApply: true` のときだけ先に `resolveUnknown(entity, "retry")`（二重適用の可能性を受け入れる）。push の outcome で resolve |

### Operation ID（ADR-0007）

commit ごとにクライアント内部の ID を生成し、`LocalEntityInfo.commitIds`（`commits` と同じ長さ・順序）に持つ。Phase 6 からは push の `operationIds` としてサーバーにも送る（下記「サーバー側重複排除」）。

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

### サーバー側重複排除（`operationIdDedup`、ADR-0012）

push は、送るすべての commit が信頼できる ID（legacy ID でない）を持つとき、その ID を `PushCommand.operationIds` として送る（全部か無し）。
重複排除するサーバー（Phase 6 の `@phenylene/central-state`）は、既に適用した ID の操作を飛ばす。

- 応答が失われた push の repush（H7）、アプリ再起動後の再送（ID は LocalState に永続化される）、`resolveUnknown(..., "retry")` の後の push は、1 回だけ適用される。
- 応答の `appliedOperationIds` でサーバーが重複排除することを確かめた後は、結果不明の push で Entity を止めず、次の push が同じ ID で再送して確定する
  （再送の error では確定しない。pushAndCommit・delete の結果不明は従来どおりブロック）。旧サーバー（`operationIds` を無視する）・記録モードのサーバー
  （`respondWithOperationIds: false`）では従来どおり。再送するのは証明を得た後に送った push だけで、Entity の versionId が動いた（pull した）後は再送しない
  （`resolveUnknown` で抜ける）。
- `operationIdDedup`（`createClient` / `new SyncEngine` / `createRedux`）: `"auto"`（既定。既定の ID 生成器が Web Crypto を使えるときだけ送る。
  `createOperationId` を指定した場合と、Web Crypto の無い環境の fallback が作った `weak-` で始まる ID は送らない）、
  `"on"`（独自の生成器・`weak-` の ID でも送る。ID がクライアント間で衝突しないことはアプリが保証する）、`"off"`（送らない）。
- `"on"` で弱い生成器（`Math.random` の fallback など）を使うと、別のクライアントの ID と衝突し得る。衝突した ID の操作が同じなら、サーバーはそれを
  適用済みとして飛ばし、**黙って消失する**。別の操作なら push は拒否され続け（`"unknown"`）、Entity を follow し直す（commits を捨てる）か `"off"` のクライアントで送るまで、その commits は送れない。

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

## 永続化と再起動後の復帰（ADR-0014）

LocalState のうち永続化するのは `entities`（`origin` / `versionId` / `commits` / `commitIds`。`head` は復元時に再計算）、`unreachedCommits`、
選んだ場合の `session` だけ。`network.requests`（送信中の tag）・`network.isOnline`・`error`・engine のメモリ上の記録は次のプロセスに引き継がない。

```ts
import { createPersistedClient } from "@phenylene/sync-client";

const { client, persistence, report } = await createPersistedClient<TypeMap>({
  transport,
  persistence: {
    adapter,          // 下の例
    session: true,    // session id（bearer credential）を保存するか。必須
    throttleMs: 1000, // 変化から保存までの最小の間隔（既定 1000）
    onError: (e) => log(e), // adapter の error（既定 console.error）。store・engine には投げない
  },
});
if (report.status === "repaired") {
  // 捨てた・直した部分。issues[].dropped は Entity の内容や session id を含み得るので、そのままログに出さない
  handleRestoreIssues(report); // report.commitsDropped なら、ローカルの変更（commits）が失われている
}
await client.resume(); // commits のある Entity をすべて push（ログイン・オンラインになってから）

// アプリがバックグラウンドに入る・終了する時
await persistence.flush();
// logout 後に保存済みのデータを消す（以後の変化はまた保存される）
await persistence.clear();
// 保存もやめる場合（clear の後に stop。stop は保存中の書き込みが終わるまで待つ）
await persistence.clear();
await persistence.stop();
```

- `createPersistedClient` は、読めないスナップショット（新しい版が書いた形式など）なら `UnreadablePersistedStateError` で reject する。
  この error の `snapshot` と `report` も Entity の内容・session id を含み得る。`discardUnreadable: true` にすると初期状態から始め、
  **新しい版が書いたスナップショットを最初の保存で上書きする**（版を戻すと、その版で保存した変更は失われる）。
- commit を適用できない Entity は、適用できる先頭部分の commits（と `commitIds`）だけを残し、残りを `dropped: { commits, commitIds? }` で報告する
  （`report.commitsDropped`）。その場合 `createPersistedClient` は既定で `PersistedCommitsDroppedError`（`report` と元の値を持つ）で reject し、
  何も作らない（唯一の写しであるスナップショットを上書きしない）。救出してから `acceptDroppedCommits: true` で開始する。
  開始後も既定ではスナップショットを開始時には書き直さない（`rewriteRepaired: true` で書き直す）が、durable な部分が次に変わると上書きされる。`session: false` なのに残っていた session も、それまでストレージに残る。

個別に使う場合:

```ts
const { state, report } = restoreLocalState<TypeMap>(await adapter.load(), { session: false }); // 例外を投げない
if (report.status === "rejected") {
  // 初期状態が返る。このまま createPersistence すると、読めなかった（新しい版が書いたかもしれない）スナップショットを上書きする
  throw new Error("unreadable persisted state");
}
if (report.status === "repaired") handleRestoreIssues(report);
const client = createClient<TypeMap>({ transport, store: createLocalStore<TypeMap>(state) });
const persistence = createPersistence<TypeMap>({ adapter, store: client, session: false });
```

- `restoreLocalState` は `toPersistedState` の形式（`{ format: 1, state }`）と、封筒の無い LocalState 全体（以前に丸ごと保存していたもの）を読む。
  壊れた Entity・エントリは捨てて `report.issues` に記録し、読めない入力（未知・新しい `format` など）は初期状態と `status: "rejected"`。
  `createPersistedClient` は読めないスナップショットを上書きしないよう `UnreadablePersistedStateError` で reject する（`discardUnreadable: true` で初期状態から始める）。
- `createPersistence` は書き込みを止めない（スナップショットは保存の開始時に取る）。保存は一度に一つで、最新の状態が最後に保存される。
  durable な部分が変わらない変化（通信の tag・オンライン状態・error）は保存しない。throttle の窓の中の変化はクラッシュで失われるので、`flush()` を呼ぶ。
  失敗した保存は、未保存の変化がある間タイマーで再試行する（`max(throttleMs, 1 秒)` から失敗ごとに倍、最大 60 秒）。失敗した `clear()` は再試行しない。
  `flush()` / `clear()` は成功で `true`、失敗（error は `onError`）・`stop()` の後で `false` に resolve する。
- **commits は adapter の直列化を経ても同じでなければならない**。JSON は `RegExp`（`{}` になる）・`Date`（文字列になる）・`undefined`（キーが消える）を
  そのまま保存できない。例: `$pull` の `$regex` に `RegExp` を使った commit は、JSON の adapter では復元時に適用できなくなり、その commit 以降が捨てられる。
  そうした値を commit に使う場合は、reviver / replacer で型を保つ adapter（または structured clone で保存する IndexedDB）を使うか、文字列で表す。
- **session**: 保存すると再起動後もログインしたまま（ストレージを読める者が使える credential が残る）。保存しなければ、再ログインまで request はセッション無しで送られ、
  commits は残る。再ログイン（`login` / `setSession` に user を渡す）も user の Entity の commits を捨てない（新しい user の上に載せ直すか、
  その Entity の request が送信中などのときは info をそのまま残す。ADR-0014）。保存しないことはプライバシーの境界ではない（Entity は保存される）。必要なら暗号化されたストレージの adapter を使う。

### `resume()`

`client.resume()` は commits のある Entity ごとに通常の push を送り、Entity ごとの結果（`{ entityName, id, outcome | error }[]`）で resolve する（reject しない）。
`repush` と違い、送信中にプロセスが終わった commit（`unreachedCommits` に無い）も送る。`createClient({ resumeOnOnline: true })` なら `online()` が続けて呼ぶ。

- 信頼できる Operation ID がある commits は ID 付きで送る。**重複排除するサーバー**（ADR-0012）では、送信中にクラッシュした push は 1 回だけ適用される。
  ただしサーバーが ID を確かめられるのは、その Entity の直近 100 version の窓（ADR-0012）の中だけ。再送の base（復元した `versionId`）が窓から外れていると
  （再起動までの間に他のクライアントが 100 回以上更新した等）、再送は何も適用されずに拒否される（既定では "Too many diffs" で `failed`、commits は残る）。
  そこから pull して push し直すと、送信中に適用済みだった commit はもう一度適用される（ID が窓から消えているため）。再送すべきかはアプリが判断する。
- **旧サーバー**（`operationIds` を無視する）では、送信中にサーバーが適用していた push は二重に適用し得る（H7）。legacy ID・`weak-` ID の commits も同じ。
- 前のプロセスでの結果不明（ADR-0009）のブロックは引き継がれない（メモリのみ）。`resume` はその commits も送る。
- 送信中の `pushAndCommit` の操作は commits に入っていないので、クラッシュするとローカルからは消える（サーバーが適用していれば pull で現れる）。

### adapter の例（依存ではない。アプリに書く）

```ts
import type { PersistenceAdapter } from "@phenylene/sync-client";

// 壊れた JSON は例外にせず、オブジェクトでない値を返す（復元は "rejected" と報告し、createPersistedClient は上書きせずに reject する）
const parse = (json: string): unknown => {
  try {
    return JSON.parse(json);
  } catch {
    return "unparsable";
  }
};

// React Native: @react-native-async-storage/async-storage
const asyncStorageAdapter = (key: string): PersistenceAdapter => ({
  async load() {
    const json = await AsyncStorage.getItem(key);
    return json == null ? null : parse(json);
  },
  save: (snapshot) => AsyncStorage.setItem(key, JSON.stringify(snapshot)),
  clear: () => AsyncStorage.removeItem(key),
});

// React Native: react-native-mmkv（同期 API）
const mmkvAdapter = (storage: MMKV, key: string): PersistenceAdapter => ({
  async load() {
    const json = storage.getString(key);
    return json === undefined ? null : parse(json);
  },
  async save(snapshot) {
    storage.set(key, JSON.stringify(snapshot));
  },
  async clear() {
    storage.delete(key);
  },
});

// ブラウザ: localStorage（容量は小さい。大きな状態は IndexedDB）
const localStorageAdapter = (key: string): PersistenceAdapter => ({
  async load() {
    const json = localStorage.getItem(key);
    return json == null ? null : parse(json);
  },
  async save(snapshot) {
    localStorage.setItem(key, JSON.stringify(snapshot));
  },
  async clear() {
    localStorage.removeItem(key);
  },
});

// ブラウザ: IndexedDB（structured clone で保存。idb-keyval などの小さなラッパーで）
const indexedDbAdapter = (key: string): PersistenceAdapter => ({
  load: async () => (await get(key)) ?? null,
  save: (snapshot) => set(key, snapshot),
  clear: () => del(key),
});
```

### 通信状態とバックグラウンド（アプリの仕事）

```ts
// React Native: @react-native-community/netinfo と AppState
NetInfo.addEventListener((s) => (s.isConnected ? client.online() : client.offline()));
AppState.addEventListener("change", (s) => {
  if (s !== "active") void persistence.flush();
});

// ブラウザ
window.addEventListener("online", () => client.online());
window.addEventListener("offline", () => client.offline());
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") void persistence.flush();
});
```

`isOnline` は push を止めない（記録だけ）。`resumeOnOnline: true` なら `online()` が `resume()` まで行う。

### Redux

`@phenylene/redux` は redux-persist に依存しない。preloaded state に `{ phenyl: restoreLocalState(raw, { session }).state }` を渡し
（`report` も上と同じに確かめる）、`createPersistence({ store: createReduxPhenylClient(store), adapter, session })` で保存して、`reduxClient.resume()` を呼ぶ。
`ReduxPhenylClient` には `resumeOnOnline` が無いので、オンラインになったら `online()` を dispatch した後に `reduxClient.resume()` を呼ぶ。
redux-persist を使う場合はルートの reducer を `persistReducer` で包み、`phenyl` キーに transform を付ける
（session は保存する場合だけ両方を `true` にする。`restoreLocalState` の `session` の既定は `true` なので、保存しない設定では `false` を渡す）:

```ts
const session = false; // session id を保存するか（ADR-0014「session」）
createTransform(
  (state) => toPersistedState(state, { session }),
  (raw) => {
    const { state, report } = restoreLocalState(raw, { session });
    // "rejected" なら初期状態になり、redux-persist が読めなかった値を上書きする
    if (report.status !== "restored" && report.status !== "empty") handleRestoreIssues(report);
    return state;
  },
  { whitelist: ["phenyl"] }
);
```

`phenyl/replace` は既存の状態とマージする（復元した状態に無い `error` / `session` は消えない）ので、起動直後以外は `phenyl/reset` の後に使う。

## Transport

`transport` は `SyncTransport<TM>`（既存 `RestApiClient<TM>` の `push` / `pull` / `login` / `logout` / `delete`）。
`push` の resolve は「サーバーが適用した」、reject は「適用していない」を意味する。
ただし、クライアント側で作られた reject（`NetworkFailed` など）は、応答だけが失われた場合もある（H7）。タイムアウト後の遅れた応答では、
サーバーが返した error（`isServerError`）だけを「適用していない」とみなす（下記）。

- `new PhenylHttpClient<TM>({ url })`（`@phenylene/http-client`）はそのまま `SyncTransport` を満たす。
- `createInMemoryTransport<TM>(restApi, { latencyMs })`（**`@phenylene/sync-client/in-memory`** から import する）は同じプロセスの `PhenylRestApi`（`handleRequestData` を持つもの）に届く
  `RestApiClient` で、テストとオフラインデモ用。request / response は HTTP と同じ符号化（`@phenylene/http-rules`）で JSON を往復するので、
  Date や `undefined` を含む操作、サーバーエラー（同じ error オブジェクトで reject）は `PhenylHttpClient` と同じ形になる。
  クライアントとサーバーがオブジェクトを参照で共有することもない。`NetworkFailed` にはならない。`latencyMs` は request と response をそれぞれ遅らせる。
  別エントリにしているのは、`@phenylene/sync-client` 本体が `@phenylene/http-rules` を読み込まないようにするため（本体だけを使うアプリのバンドルに入らない）。

```ts
import { createInMemoryTransport } from "@phenylene/sync-client/in-memory";

const client = createClient<TypeMap>({
  transport: createInMemoryTransport<TypeMap>(new PhenylRestApi(functionalGroup, { entityClient })),
});
```

### タイムアウト（`requestTimeoutMs`、ADR-0009）

`createClient({ requestTimeoutMs })`（`new SyncEngine({ requestTimeoutMs })`、`createRedux({ client, requestTimeoutMs })`）で、
Entity ごとのキューに入る request（push 系・pull・delete・push 後の追従 pull）にタイムアウトを付ける。既定はタイムアウト無し。
付けない場合、応答の返らない request はその Entity の後続の通信をすべて止める。login / logout は対象外。

- **push のタイムアウトは「結果不明」**。サーバーは適用したかもしれない。操作は終わる（tag は消え、promise は resolve する）。
  `PUSH_RESULT_UNKNOWN_ERROR_PREFIX` で始まる error（`type: "InvalidData"`、`isPushResultUnknownError(error)` で判定）を記録し、commits は残す。`unreachedCommits` には入れない。
  **この error で再 commit しないこと**（二重適用になる）。
- 結果が分かるまで、その Entity の push / commitAndPush / pushAndCommit / repush は送信せず、同じ prefix の error を記録する。
  結果が分かるのは、遅れた応答が **正しい形の成功応答**（適用された）か **適用していないことを示すサーバーの error**（`isNotAppliedError`）の場合。
  これらは時間内の応答と同じに処理する（成功なら commits が確定して除かれる。サーバーの error なら commits を再び push できる）。
  結果が分かり、その Entity をブロックしているものが無くなると、その Entity について記録した結果不明の error（タイムアウト・拒否した push のもの）が
  `state.error` に残っていれば消える（時間内に処理した push の応答の後も同じ）。
- 遅れた応答が **クライアント側で作られた失敗**（`NetworkFailed`、502 / 504 の HTML を JSON として読めなかった `SyntaxError` など）、
  結果を示さないサーバーの error、形の不正な応答なら、結果は不明のまま。ブロックは続き、`unreachedCommits` にも入れない（結果不明の error を記録する）。
- **サーバーの印**: サーバー（`@phenylene/rest-api` / `@phenylene/central-state`）は、失敗した request の error の `detail.writeResult` に
  `"notApplied"`（書き込む前の失敗・ロールバックできた失敗）か `"unknown"`（書き込んだ後の失敗）を付ける（`writeResultOf(error)` で読める）。
  `"notApplied"` は型が `InternalServer` でも失敗（再び push できる）。
- **`"unknown"` の印、印の無い `InternalServer`（旧サーバー）、形の不正な応答は `requestTimeoutMs` が無くても結果不明**。結果不明の error を記録して
  その Entity の push を拒否し、**すぐに pull で確かめる**。サーバーは適用した操作ごとに version を進めるので、送信時の versionId が返れば適用していない:
  ブロックを外し、失敗（`failed`）として扱う（再び push できる。outcome の error には `"notApplied"` の印が付き、`isNotAppliedError` が true）。
  別の versionId（他のクライアントの書き込みでも動く）や pull の失敗なら結果不明のまま。この確認はクライアントが送信時にサーバーの最新にいたことを前提にし、
  遅れていた（他のクライアントが先に書き込んでいた）場合は `resolveUnknown` か follow し直しでしか解けない。
  その後にアプリが呼んだその Entity の pull でも同じ確認をする（応答がまだ来ていないタイムアウトした request は、まだ適用され得るので pull では解除しない）。
  delete の確認では、`NotFound` なら削除済みとして unfollow し、Entity があれば versionId によらず削除されていない（失敗）。
- Transport 自身のタイムアウト（`NetworkFailed` で reject）は通常の送信失敗として repush の対象になるため、タイムアウトは `requestTimeoutMs` で設定する。
- 結果が分からないままの場合は、`client.resolveUnknown({ entityName, id }, mode)` で明示的に解く（Redux: `actions.resolveUnknown(...)`、React: `useResolveUnknown`）。
  `"retry"` はブロックと結果不明の error を消す（commits は残り、再び push できる。二重適用の危険を受け入れる）。`"discard"` は加えて、その push が送った commits を除いてから pull する
  （適用されなかった可能性を受け入れる）。結果不明の記録があれば、どちらも系譜を新しくするので（記録が無ければ error を消すだけ）、まだ届いていない遅れた成功応答はその commits を確定済みとして記録する（再送しない）。
  または、Entity をサーバーから取り直して follow し直す（新しい系譜になり、push できるようになる。結果不明の error も消える）。
- ブロックの記録はプロセス内のメモリだけにある。アプリを再起動すると失われ、ブロックも外れる。
- pull はできるが、サーバーが適用済みだった場合、結果が分かるまでその操作は head に二重に見える。
- pull のタイムアウトは reject（`type: "NetworkFailed"`、`REQUEST_TIMEOUT_ERROR_PREFIX`、`isRequestTimeoutError`）。遅れた応答は無視する。
- delete のタイムアウトは `DELETE_RESULT_UNKNOWN_ERROR_PREFIX` の error（`isDeleteResultUnknownError`）を記録する。結果が分かるまで（push と同じ条件）、
  その系譜の push は送信せず同じ prefix の error を記録する。delete の成功（時間内でも遅れても）は、送信時と同じ系譜の場合だけ unfollow する
  （途中で follow し直した Entity は、その後の commits を失わないよう残す）。
- `requestTimeoutMs` はサーバーの push ロック待ち（最悪およそ 3.0〜3.8 秒、ADR-0009）より長くすること。短いと、ロック待ちの push が結果不明になる。

error の判定には prefix の代わりに `isPushResultUnknownError` / `isDeleteResultUnknownError` / `isFollowUpPullError` /
`isPushResultWriteUnknownError` / `isRequestTimeoutError` / `isServerError` を使える（`state.error` のような plain object も受け付ける）。
`isNotAppliedError` / `writeResultOf` は outcome の error（や reject の値）に使う。`state.error` には `detail` が入らないので印は読めない
（`state.error` に記録されたサーバーの error は、push / delete については常に「適用していない」。結果不明なら結果不明の error が記録される）。

### VersionDiff の購読

```ts
const stop = subscribeVersionDiffs(webSocketClient, client, { pullOnNeedsPull: true });
```

`VersionDiffSubscriber`（`PhenylWebSocketClient` など）が受け取る diff を `client.patch`（または `SyncEngine.patch`）に流す。
サーバーが push / updateById で発行する diff は `operation` を持たないので、そのままでは何も変わらない。
`pullOnNeedsPull: true` を指定すると、適用できず versionId が遅れたままの Entity を pull する。opt-in で、自分の push の diff が応答より先に届いた場合も 1 回 pull する。
pull 中に届いた diff は、終了後に高々 1 回の pull にまとめる。pull の失敗は `onError`（省略時は `console.error`）に渡す。
`VersionDiffSubscriber` には listener を外す口が無いので、戻り値の `stop()` は listener を無効にする
（`PhenylWebSocketClient` は listener を 1 つしか持たず、後から `subscribeVersionDiff` すると置き換わる）。

## SyncEngine を直接使う

```ts
import { SyncEngine } from "@phenylene/sync-client";

const engine = new SyncEngine<TypeMap, W>({
  transport, // RestApiClient<TM> の push / pull / login / logout / delete
  getState, // () => LocalStateOf<TM>
  writer, // { apply(ops): W; reset(): W } — 同期的に状態を更新する
  // createOperationId, // 省略可: commit の Operation ID の生成（ADR-0007）
  // requestTimeoutMs, // 省略可: リクエストのタイムアウト（ADR-0009）
  // operationIdDedup, // 省略可: "auto"（既定）/ "on" / "off"（ADR-0012）
});

await engine.follow({ entityName: "user", entity, versionId });
await engine.commitAndPush({ entityName: "user", id, operation }, tag);
```

同期の規則は `docs/architecture.md` §3 と `docs/synchronization.md` を参照。
