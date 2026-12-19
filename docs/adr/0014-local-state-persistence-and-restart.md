# ADR-0014: LocalState の永続化と再起動後の復帰

- Status: Implemented（Phase 6）
- Date: 2026-12-19
- Related: ADR-0007（`commitIds` は LocalState に永続化される）、ADR-0008（LocalState の形式）、ADR-0009（結果不明の push はメモリ上の記録）、
  ADR-0011（Redux-backed client）、ADR-0012（Operation ID による重複排除）

## Context

LocalState はこれまでアプリが redux-persist や独自のコードで丸ごと保存し、`createLocalStore(initial)` や `phenyl/replace` に戻していた。
LocalState には、プロセスをまたぐと意味を失う部分が混ざっている:

- `network.requests`: 送信中の request の tag。再起動後は対応する request が存在しないので、丸ごと戻すと tag が永久に残り、
  同期状態（`useSyncStatus` の `requests`）が「送信中」のままになる（`modules/client/test/restart.test.ts` の最初のテストで固定）。
- `network.isOnline`: 保存した時点の値で、再起動後の通信状態とは関係ない。
- `error`: 前のプロセスの request（`actionTag`）についての記録。
- `head`: `origin` と `commits` から計算できる（I1）。壊れた・古い `head` を信じる理由が無い。

engine のメモリ上の記録（lineage、確定済み ID レジストリ、結果不明の push、重複排除の証明）は元々永続化されない（ADR-0007・0009・0012）。
再起動後に残った commits をどう送るかは文書化されておらず、アプリが `repush` を呼ぶ例しかなかった。`repush` は `unreachedCommits`
（NetworkFailed になった push）しか送らないので、**送信中にプロセスが終わった commit**（`unreachedCommits` に入っていない）は次の push まで残る。

## Decision

### 永続化する部分（durable）とプロセスごとの部分（per-process）

| 部分 | 扱い |
|---|---|
| `entities`（`origin` / `versionId` / `commits` / `commitIds`） | 永続化する。`head` は保存せず、復元時に `update(origin, ...commits)` で計算し直す |
| `unreachedCommits` | 永続化する |
| `session` | **アプリが明示的に選ぶ**（`session: true / false` は必須の引数）。下記「session」 |
| `error` | 永続化しない（前のプロセスの request についての記録） |
| `network.requests` | 永続化しない。復元時は空 |
| `network.isOnline` | 永続化しない。復元時は `true`。アプリが通信状態を検出して `offline()` / `online()` を呼ぶ |
| engine のメモリ上の記録 | 従来どおり永続化しない（再起動で空になる） |

### スナップショットの形式と復元（`@phenyl/client`、純粋関数）

- `toPersistedState(state, { session })` → `{ format: 1, state: { entities, unreachedCommits, session? } }`。
  `entities` の各 info は `origin` / `versionId` / `commits` / `commitIds`（あれば）だけ。状態の部分は共有する（コピーしない）。
- `restoreLocalState(snapshot, { session? })` → `{ state, report }`。**例外を投げない**（読めない入力は初期状態と report）。
  - `null` / `undefined`: 初期状態、`status: "empty"`。
  - 形式 1、または封筒の無い LocalState 全体（形式 0。redux-persist 等で保存していた `state.phenyl`）を読む。
    それ以外（オブジェクトでない、未知・新しい `format`、`entities` がオブジェクトでない）は初期状態で `status: "rejected"`。
  - Entity の info ごとに検査し、使えないものは捨てて `issues` に記録する（捨てた値を `dropped` に入れ、アプリが救出できる）:
    `origin` がオブジェクトでない・`origin.id` がキーと違う・`versionId` が文字列・`null`・無し のどれでもない・`commits` が配列でない。
  - commits は、操作（オブジェクト）であり順に `origin` に適用できる（sp2 が投げない）**最長の先頭部分**を残す。最初に適用できない commit から後
    （その上に作られた commit）は `commitIds` とともに捨て、`dropped: { commits, commitIds? }` で報告する。Entity 自体は残す
    （以前は 1 つの commit のために Entity の info 全体を捨て、開始時の書き直しでストレージからも消していた）。
    例: `$pull` の `$regex` に使った `RegExp` は JSON の adapter で `{}` になり、復元時に適用できない。
    commits は adapter の直列化を経ても同じでなければならない（JSON は `RegExp`・`Date`・`undefined` を保てない）。型を保つ adapter を使うか、そうした値を commit に使わない。
  - commits を捨てた issue には `commitsDropped: true` を付け、`report.commitsDropped` にまとめる（読めない Entity の info・Entity 名ごとの値を捨てた場合も、
    commits を含み得るなら付ける）。`dropped` と `UnreadablePersistedStateError` の `snapshot` は Entity の内容・session id を含み得るので、アプリはそのままログに出さない。`versionId` の無い info（`versionId` 無しで follow した Entity。JSON は `undefined` のキーを落とす）は
    `undefined` のまま残す。sp2 が無視する未知の演算子を含む commit は適用できるので残り、そのまま送られる（サーバーの判断に任せる）。
  - **commit は書き換えない**（キーの並べ替えや除去をしない）。重複排除するサーバーは再送された操作を記録した操作の `JSON.stringify` と比べる（ADR-0012）ので、
    正規化すると `"unknown"` で拒否され Entity が止まる。
  - `commitIds` は、空でない文字列で、一意で、`commits` と同じ長さのときだけ残す。それ以外は捨てる（`ensureCommitIds` の意味論:
    engine が読むときに legacy ID を付け、その commits の push は ID を送らない。この Entity については H7 が残る）。
    復元で ID を生成しないのは、純粋・冪等にするため。
  - `unreachedCommits` の形の不正なエントリは捨てる（commits は Entity に残り、`resume` が送る）。`id` が文字列でない session は捨てる。
  - **前方互換**: 封筒・本体・info の未知のキーは無視する。後の版は「古い読み手が無視してよい」追加だけを形式 1 の中で行い、
    無視してはいけない変更は `format` を上げる（この版はそれを `"rejected"` にする）。古い読み手は保存し直すときに未知のフィールドを落とすので、
    形式 1 の中での追加は「読むときに無視してよい」だけでなく「書き直しで失われてよい」ものに限る。
  - 結果は検証済みで、冪等（`restore(toPersisted(restore(x).state))` と `restore(restore(x).state)` は `restore(x).state` と等しい）。
    property test で、任意の値（`fc.anything()`）と正しいスナップショットの 1 か所を任意の値に置き換えたものについて、例外を投げない・
    不変条件（I1、per-process 部分の初期化）を満たす・冪等・その状態で client が commit / push / resume できることを確かめる。

### session

session の `id` はすべての request を認証する bearer credential。保存すると再起動後もログインしたままになるが、
ストレージを読める者が使え、サーバーで失効するまで有効。保存しない場合、復元した client はセッション無しで request を送り（サーバーの認可次第で失敗する）、
アプリが再ログイン（`login` / `setSession`）すれば、残った commits をその後に送れる。
再ログインは user の Entity の commits を捨てない（以前は user を follow し直して commits と `unreachedCommits` のエントリを捨てていた。
復元した commits が唯一の写しであり得るので改めた）:

- user の Entity に commits が無い（follow していない）: 従来どおり follow する（エントリも消す）。
- commits があり、その Entity の request が送信中・待機中でなく、結果不明の push（ADR-0009）にブロックされていない:
  `origin` / `versionId` をログインで得た user に置き換え、commits と `commitIds` をその上に載せ直す（`head` を計算し直す）。
  commits は変わらないので `unreachedCommits` のエントリも残す。lineage は新しくする。
- それ以外（request が送信中・待機中、結果不明の push がブロックしている、commits を新しい user に適用できない）: Entity の info をそのまま残し、
  lineage も変えず、session だけを設定する。新しい lineage にすると送信中の push の応答が破棄され（その commits は次の push で再送され、
  ID が無い・旧サーバーなら二重に適用し得る）、結果不明の push のブロックも外れる（ADR-0009）ため。request が送信中・待機中だった場合は、その応答か次の push / pull で最新になる。
  commits を新しい user に適用できない場合は push / pull でも追いつかない（競合）ので、アプリが明示的に `follow` し直す（ローカルの commits は捨てる）か解消する必要がある。
どちらが正しいかはアプリ（ストレージの保護、端末の共有、セッションの寿命）によるので、既定値を置かず `session` を必須にした。
session を保存しないことはプライバシーの境界ではない（Entity の内容は保存される）。保護が必要なら暗号化されたストレージの adapter を使う。
失効時刻（`expiredAt`）による除去はしない（サーバーが判断する）。

### 保存（`createPersistence`）

- `PersistenceAdapter { load(): Promise<unknown | null>; save(snapshot): Promise<void>; clear?(): Promise<void> }`。
  依存を増やさないため、React Native の AsyncStorage / MMKV、ブラウザの localStorage / IndexedDB 用の実装は提供せず、文書に例を置く（`@phenyl/client` の README）。
  テスト用に `createInMemoryPersistenceAdapter()`（JSON 文字列で保持）。
- `createPersistence({ adapter, store, session, throttleMs = 1000, onError })`。`store` は `getState` / `subscribe` を持つもの
  （`PhenylClient`、`ReduxPhenylClient`、`LocalStore`）。
  - 書き込みを止めない: listener は予約するだけで、スナップショットは保存を始める時点で取る。
  - durable な部分（`entities` / `unreachedCommits` / 選んだ場合の `session`）の参照が変わったときだけ保存する（通信の tag・オンライン状態・error だけの変化は保存しない）。
  - 保存は一度に一つ。保存中の変化はその後に最新の状態として保存する（last write wins。古いスナップショットが新しいものを上書きしない。
    logout の後に前のユーザーのデータが書き戻されることもない）。
  - adapter の error は `onError`（既定 `console.error`）へ。store・engine には投げない。失敗した保存は、未保存の変化がある間タイマーで再試行する
    （`max(throttleMs, 1 秒)` から失敗ごとに倍、最大 60 秒。成功で戻す）。`flush()` でもすぐに再試行する。失敗した `clear()` は再試行しない
    （消すはずだった状態を保存し直さない。次の変化で保存する）。
  - `flush()`（アプリがバックグラウンドに入る・終了する時に呼ぶ。最新の状態を保存し終えたら `true`、失敗したら `false`。reject しない）、
    `clear()`（保存済みのスナップショットを消す。`adapter.clear` が無ければ初期状態を保存。保存中の書き込みの後に行い、その間の変化は後で保存する。
    `true` / `false` で resolve）、`stop()`（購読をやめ、予約した保存を取り消し、保存中の書き込みが終わったら resolve する。
    その後の `flush()` / `clear()` は何も書かず `false`）。logout で保存をやめる場合は `await persistence.clear(); await persistence.stop();`。
- `createPersistedClient({ transport, ..., persistence: { adapter, session, throttleMs, onError, restore, discardUnreadable } })`:
  `load` → `restoreLocalState` → `createLocalStore(state)` の client → `createPersistence`。`{ client, persistence, report }` を返す。
  復元の `session` は既定で保存の `session` に従う（保存しない設定なら、スナップショットにある session も復元しない）。
  スナップショットが今保存するものと違う場合（形式 0、修復した、`session: false` なのに session を含み得る）は、開始時に一度書き直す
  （`createPersistence` の `saveOnStart`。これが無いと、次の変化までストレージに session id が残る）。ただし commits を捨てた場合
  （`report.commitsDropped`）は、既定で `PersistedCommitsDroppedError`（`report` と元の値を持つ）で reject し、何も作らない。
  開始後の最初の保存で唯一の写し（捨てた commits を含むスナップショット）が上書きされ、ローカルの変更が失われるため（整合性を優先）。
  アプリが救出してから `acceptDroppedCommits: true` で開始する。その場合も開始時には書き直さない（`rewriteRepaired: true` で書き直す）が、
  次に durable な部分が変わると上書きされる（その間 session id も残り得る）。明示した `undefined`（`saveOnStart`・`restore.session`）は既定値として扱う。
  `load` が reject したら reject する。スナップショットが読めない（`"rejected"`。例: 新しい版が書いた形式に戻した）ときは、
  上書きして消さないように `UnreadablePersistedStateError`（`report` と元の値を持つ）で reject する。`discardUnreadable: true` なら初期状態から始め、最初の保存で上書きする。
  復元しただけでは何も送らない（`resume()` はアプリが呼ぶ）。

### 再起動・オフラインからの復帰（`resume`）

- `client.resume()`（`PhenylClient` と `ReduxPhenylClient`。構造的な `resumePendingPushes(client)` も export）:
  commits のある Entity ごとに通常の push（`pushWithOutcome`）を並行して送り、Entity ごとの結果（`ResumedPush[]`）で resolve する。reject しない
  （push が reject した Entity は `error` に入り、他の Entity は続ける）。
  - push は Entity の全 commits を送るので、`unreachedCommits` の commit も、**送信中にプロセスが終わった commit**（`unreachedCommits` に無い）も含む。
    全 commits の push が成功すると、その Entity の `unreachedCommits` は消える。
  - その後、`unreachedCommits` のエントリの Entity がどれも commits を持たない（何も送られない）場合だけ `repush` を呼び、古いエントリを request 無しで消す。
    push が失敗した Entity のエントリは残す（`repush` を呼ぶと直ちにもう一度送ってしまうため）。
  - push はいつもの push なので、per-entity キュー・確定済み commit の除去・結果不明の push による拒否（ADR-0009）をそのまま通る。
- `ClientOptions.resumeOnOnline`（既定 `false`）: `online()` が状態をオンラインにした後に `resume()` し、その完了で resolve する。
  通信状態の検出はアプリの仕事（React Native の NetInfo、ブラウザの `online` / `offline` イベント。README に例）。
- push の自動の再試行（タイマー）は入れない（保存の再試行とは別）。

#### 何が安全か（重複排除するサーバー / 旧サーバー）

- **ID を送る条件は ADR-0012 のまま**（信頼できる ID が全部揃っていれば送る。証明の有無によらない）。再起動直後のプロセスは証明を持たないが、
  証明が要るのは「このプロセスで結果不明になった push を止めずに再送するか」の判断だけで、再起動後の push は証明なしでも ID を送る。
  重複排除はサーバー側で行われるので、**重複排除するサーバー**では、送信中にクラッシュした push（サーバーが適用済み）の再送は飛ばされ、
  未着だったものは 1 回だけ適用される。送信後に追加した commit は、適用済みの先頭部分を飛ばして残りだけ適用される。
- **旧サーバー（`operationIds` を無視する）**: 送信中にクラッシュした push をサーバーが適用していた場合、`resume` の push は二重に適用する（H7 と同じ。
  `restart.test.ts` で既知の制限として固定）。throttle のため、確定した push の後のスナップショットが保存される前にクラッシュした場合も同じ
  （`flush()` で窓を狭められるが、なくせない）。
- 「1 回だけ」は ADR-0012 の窓（その Entity の直近 100 version）の中に限る。再送の base（復元した `versionId`）が窓から外れていると
  （再起動までに他のクライアントが 100 回以上更新した等）、サーバーは再送を何も適用せずに拒否する（既定の validator は "Too many diffs" の
  `BadRequest` で、push は `failed`、commits は残る。寛容な独自 validator では `"unknown"` の印）。拒否された再送そのものは二重に適用されないが、
  サーバーの窓からはその ID が消えているので、pull して新しい base から push し直すと、送信中に適用済みだった commit は**もう一度適用される**
  （`restart.test.ts` で既知の制限として固定）。この場合に再送すべきかはアプリが判断する（適用済みと分かれば follow し直して commits を捨てる）。
- 結果不明の記録（ADR-0009）はメモリのみなので、再起動するとブロックは外れ、`resume` はその commits を ID 付きで再送する。重複排除するサーバーでは（窓の中なら）1 回だけ適用される。
  旧サーバーでは二重適用し得る（再起動前の `PUSH_RESULT_UNKNOWN` の error は永続化されないので、必要ならアプリが別に記録する）。
- legacy ID・`weak-` の ID（`"auto"`）・`commitIds` を捨てて復元した Entity の commits は ID 無しで送られ、重複排除されない（H7）。
- `pushAndCommit` の操作は送信が成功するまで commits に入らないので、送信中にクラッシュするとローカルからは消える。
  サーバーが適用していれば pull で現れる（`restart.test.ts`）。
- 未保存の変化（throttle の窓の中の commit）は、クラッシュで失われる。

### Redux

`@phenyl/redux` は redux-persist に依存しない。

- 推奨: 起動時に `restoreLocalState(await adapter.load(), { session })` の `state` を `createStore` の preloaded state（`{ phenyl: state }`）にし（`report` を確かめる）、
  `createPersistence({ store: createReduxPhenylClient(store), ... })` で保存する。
- `phenyl/replace` は `{ ...state, ...payload }` とマージするので、復元した状態に無いキー（`error`・`session`）は消えない。
  起動直後以外で使う場合は `phenyl/reset` の後に `phenyl/replace` する（テストで固定）。
- redux-persist を使い続ける場合は、ルートの reducer を `persistReducer` で包み、`phenyl` キーに
  `createTransform((s) => toPersistedState(s, { session }), (raw) => restoreLocalState(raw, { session }).state, { whitelist: ["phenyl"] })` を使う（`report` も確かめる。例は `@phenyl/client` の README）
  （transform はキーごとに適用される。phenyl の reducer だけを `persistReducer` で包むと transform が LocalState の各キーに適用されるので不可）。
  session を保存しない設定では、復元側も `restoreLocalState(raw, { session: false })` にする（既定は session を復元する）。`report` も確かめる。
- `ReduxPhenylClient` に `resumeOnOnline` は無い。`online()` を dispatch した後に `reduxClient.resume()` を呼ぶ。
  この例は redux-persist 自体でのテストはしていない（依存を追加しないため）。

## Consequences

- 再起動後に残った commits の扱いが 1 つの操作（`resume`）になり、送信中だった commit も送られる。重複排除するサーバーでは 1 回だけ適用される。
- 再起動後に送信中の tag・前のプロセスの error が残らない。
- 既存の、LocalState を丸ごと保存するアプリはそのまま動く（形式 0 として読める）。API はすべて追加。
- 限界: 旧サーバーでの H7、窓（直近 100 version）の外からの再送の拒否、adapter の直列化で失われる commit（先頭部分だけ残る）、throttle の窓の中の変化の消失、`pushAndCommit` の送信中の操作のローカルからの消失、session の保存の判断はアプリ、
  adapter の実装はアプリ（例のみ）、React Native の実機・redux-persist 自体でのテストは未実施。
- テスト: `modules/client/test/persistence.test.ts`（純粋関数・property test・`createPersistence`）、`modules/client/test/restart.test.ts`
  （実 in-memory サーバーで、送信中・結果不明・NetworkFailed の後の再起動、旧サーバーの二重適用、`pushAndCommit`、`resume`、`resumeOnOnline`、`createPersistedClient`）、
  `modules/redux/test/spec/persistence.test.ts`（preloaded state・`phenyl/replace` での復元と `ReduxPhenylClient.resume`）、`modules/react/test/persistence.test.tsx`（復元した状態を Hooks で。`createClient` と Redux-backed client の両方、React 18 でも）。
