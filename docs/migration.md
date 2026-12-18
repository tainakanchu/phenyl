# 移行ガイド

現行 Phenyl（v4.x, `@phenyl/redux` 利用）から段階的に移行するための方針。
**現時点で API・データ形式の破壊的変更はない。** ただし配布物の動作要件が変わる（ES2022 出力、`engines.node >=20`。下記「ツールチェーン刷新で変わる配布物」）。

## 方針

1. データ形式（LocalState、HTTP プロトコル、MongoDB の `_PhenylMeta`）は Phase 5 まで変えない。
2. 公開 API は追加のみ。削除・改名は deprecation 期間を設ける。
3. 挙動の変更は「バグ修正」として `synchronization.md` とリリースノート（Changesets 導入後）に明記する。

## ツールチェーン刷新で変わる配布物（ADR-0006）

公開 API・型の意味は変わらない。変わるのは配布される JavaScript と動作要件。**ES5 の関数ベースのクラスから native class に変わるため、利用者によっては破壊的変更となる（下表）。次のリリースはメジャーバージョンとする。**

| 項目 | 旧 | 新 | 利用者への影響 |
|---|---|---|---|
| 出力 JS | ES5 + CommonJS | **ES2022** + CommonJS（ESM 出力はまだ無い） | ES2022 を実行できない環境（古いブラウザ、古い React Native / Hermes の構成など）ではアプリ側でトランスパイルが必要。Babel / Metro で `node_modules/@phenyl/*` を変換対象に含める |
| クラス | ES5 の関数として出力 | **native `class`** | `StandardUserDefinition` / `PhenylRestApiClient` などを継承するアプリが ES5 ターゲット（TS `target: es5` や Babel の class 変換）でコンパイルされていると、`Class constructor X cannot be invoked without 'new'` で失敗する。アプリ側を ES2015 以上のターゲットにするか、`@phenyl/*` も同じ変換に通さないこと |
| `engines.node` | 未指定 | **`>=20`** | Node 18 以前はサポート外 |
| 型定義 (`.d.ts`) | TS 4.3 で生成 | TS 7 で生成 | 内容は同じ（`declare type` → `type` などの表記のみ）。`/// <reference types="node" />` が付かなくなったため、`http-server` 等の型を使う場合は利用側に `@types/node` が必要（以前も実質必要だった） |
| `@phenyl/api-explorer-client` | ソースからビルド | **凍結**（ビルド不能な CRA のため。公開済み 4.2.0 をそのまま利用） | `@phenyl/api-explorer` は従来どおり動作（4.2.0 の `build/index.html` を配信） |

クラスフィールドは `useDefineForClassFields: false` で出力しており、ES5 出力時と同じ初期化順序を保つ。

## Phase 1 で変わる挙動（バグ修正）

`@phenyl/redux` の middleware が `@phenyl/sync-core` を使うようになり、以下の挙動が変わる。
多くは以前データ消失・二重適用・サーバーとの恒久的な乖離を起こしていたもの。action の形式、LocalState の形状、HTTP プロトコルは変わらない。
詳細と根拠となるテストは `synchronization.md`（§4, §7）を参照。

### 同期結果の変化

| ケース | 旧挙動 | 新挙動 |
|---|---|---|
| push 中に commit した後、サーバーが Entity 全体を返した | 後から commit した操作が消える | 後から commit した操作は未確定として残る |
| pull でサーバーが Entity 全体を返した | 未確定 commit がすべて消える | 未確定 commit を新しい origin に再適用 |
| `patch`（VersionDiff）適用 | versionId だけ進み、操作は適用されない（以後 pull しても取り戻せない） | operation があり prevVersionId が一致する場合のみ適用。それ以外は無視（versionId を進めない） |
| 未 follow の Entity への `patch` | reject | no-op で resolve |
| push 送信後に pull 等で versionId が進んでいた（stale） | origin に二重適用される | 確定した commit を取り除き、origin は変えない。同じ dispatch 内で pull してから resolve |
| stale push 後の反映順 | — | pull を先に行い、commit 除去と pull 結果を 1 回の assign で反映（操作が一時的に消えて見えない）。pull 中も push の tag は `network.requests` に残る。pull 失敗時は commit 除去のみ反映し、push の tag でエラーを記録（次の pull 成功まで head にその操作が無い） |
| 古い pull 応答（送信後に versionId が進んだ） | versionId が巻き戻る | 適用しない |
| pushAndCommit の送信中に commit | その commit が消える | 保持される |

### 通信の直列化（タイミングの変化）

| ケース | 旧挙動 | 新挙動 |
|---|---|---|
| 同一 Entity への push / commitAndPush / pushAndCommit / repush / pull / delete | 並行に送信 | 直列化（前の通信と、その後続 pull が終わってから開始）。別 Entity 間は並行のまま |
| 待機中の request の tag | dispatch 時に `network.requests` へ | 実行開始時に入る（commitAndPush のみ dispatch 時） |
| `push` の `until` | dispatch 時点の commits で数える | 実行開始時点の commits で数える |
| 先行する通信で送信済みになった commit | 再送され得る | 送らない（送るものが無ければ通信しない） |
| 応答の返らない request | 他の通信に影響しない | **Head-of-line blocking**: その Entity の後続通信がすべて待つ。middleware はタイムアウトを持たないため、client（Transport）側でタイムアウトさせること |
| 待機中に unfollow / logout された操作 | — | 通信せず resolve。resolve 値は `push` が元の action、それ以外は `phenyl/assign`（不揃いだが現状維持） |

### 系譜（generation）規則

| ケース | 旧挙動 | 新挙動 |
|---|---|---|
| push 送信中に `follow` / `followAll` / `setSession`・`login`（user あり）/ `unfollow` / `delete` 成功 / `logout` / `phenyl/reset` が行われた後の応答 | 新しい状態に適用される（同一内容の新しい commit を確定済みと誤認して削除し得る。ログアウト済みユーザーの Entity が復活する等） | 破棄。commit の確定・除去、origin の更新、後続 pull を行わず、tag のみ除去 |
| 上記の後に push が失敗 | error / `isOnline: false` / unreachedCommits を記録（存在しない Entity のエントリが残る） | 何も記録しない（tag のみ除去） |
| 上記の後の pull 応答 | 適用され得る | 破棄 |
| logout / 再 follow 後に delete が失敗 | error を記録 | 記録しない |
| `phenyl/replace` | — | generation を変えない（復元で同じ commits が戻る場合に確定を失わないため） |

### unreachedCommits / repush

| ケース | 旧挙動 | 新挙動 |
|---|---|---|
| `unfollow` / `delete` 成功 | エントリが残る | その Entity のエントリを除去（ある場合のみ assign payload に `$pull` が加わる） |
| repush で Entity が存在しないエントリ | 最初のエントリで reject し、以後のエントリに到達しない | そのエントリを除去して残りを続行 |
| repush で送る commit が無いエントリ | `operations: []` の push を送信 | 送信せずに除去 |

### その他

| ケース | 旧挙動 | 新挙動 |
|---|---|---|
| 未 follow の Entity への `pushAndCommit` | reject し、tag が `network.requests` に残る | reject（tag は残らない） |

### アプリケーション側で確認すべきこと

- `patch` を受けて「versionId が進んだこと」に依存したコードがある場合は見直すこと（旧挙動は不正確）。必要なら patch の後に pull する。
- push / pull 等の dispatch が以前より遅れて開始・resolve し得る（直列化、stale 後の pull）。`network.requests` を「送信中」表示に使っている場合は、待機中の request が含まれない（commitAndPush を除く）点に注意。
- client のタイムアウトが無い環境では、1 件の無応答が同一 Entity の同期を止める。Transport にタイムアウトを設定すること。
- 送信中に同じ Entity を `follow` し直すと、その送信の結果は LocalState に反映されない（サーバーには反映済み）。再取得したデータを正とする。
- LocalState の形状は変わらないため、redux-persist 等で永続化された状態はそのまま読み込める。

## Phase 2: sync engine の抽出（挙動変更なし）

- `@phenyl/redux` の middleware が持っていた同期ロジックを新パッケージ `@phenyl/client` の `SyncEngine` に移動した
  （`architecture.md` §3）。dispatch の戻り値・action の形式・LocalState の形式・タイミングは変わらない。
- `@phenyl/redux` の公開 API（`index.ts` の export）は変わらない。`LocalStateUpdater` / `LocalStateFinder` は
  `@phenyl/client` からの再 export になり、`@phenyl/redux` は `@phenyl/client` に依存する。
- deep import の注意: `@phenyl/redux/lib/keyed-queue`、`lib/sync-core-adapter`、`lib/utils` は無くなった
  （内部モジュール。`lib/local-state-updater`、`lib/local-state-finder`、`lib/middleware` は残る）。
- deep import の注意（`@phenyl/redux/lib/middleware` の `MiddlewareHandler`）: `MiddlewareHandler` は index から export されていないため、
  影響を受けるのは deep import して使っている場合だけである。
  - 各メソッドの戻り値の型が `Promise<AnyAction>` に広がった（値は従来どおり）。
  - private メンバー（`pushNow`、`runPush`、`generations` など）は `SyncEngine` に移り、handler には無い。
  - 内部の書き込みは handler の `assignToState` / `resetState` / `sessionId` を経由しなくなった（engine が直接 `next` に dispatch する）。
    サブクラスでのオーバーライドや spy は、アプリケーションから直接呼んだ場合しか観測できない。
- `createInitialState` は `@phenyl/client` に移り、`@phenyl/redux` は再 export する（`@phenyl/redux` の export と `lib/reducer` からの import は従来どおり使える）。
- `@phenyl/sync-core` と `fast-deep-equal` は `@phenyl/redux` の実行時依存ではなくなった（`@phenyl/client` 経由で使われる）。
- 新 API: `@phenyl/client` の `createClient` / `createLocalStore`（Redux を使わない front-end。同じ `SyncEngine` を使う）。
  使い方は `modules/client/README.md`、設計は `architecture.md` §4–§5 と ADR-0008。

### リリース時の注意

- `@phenyl/client` と `@phenyl/sync-core` は未公開のパッケージである。次に `@phenyl/redux` を公開するときは、
  同じ lerna の実行でこの二つも公開する（`@phenyl/redux` が `workspace:^` で依存しているため）。
- 公開前に `pnpm clean` を実行してから build する。`tsc` は削除済みのソースに対応する出力を消さないため、
  そのままでは `modules/redux/lib` に古い `keyed-queue.js`、`utils.js`、`sync-core-adapter.js` が残って公開されてしまう。

## 将来の移行（構想）

- Phase 3: `createRedux`（= `createPhenylRedux`）は維持したまま内部を sync engine に置き換える。
- Phase 4: Redux store を状態保持先にしたまま、新しい React Hooks を併用できるようにする。
  画面単位で `connect` / `useSelector` から `useEntity` へ移行し、最後に Redux を外す。
- Phase 6: Operation ID を含む新プロトコルはサーバー・クライアントの双方が対応した時点で有効化する（optional フィールドとして追加）。
