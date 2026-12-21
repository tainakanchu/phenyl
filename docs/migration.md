# 移行ガイド

現行 Phenyl（v4.x, `@phenyl/redux` 利用）から段階的に移行するための方針。
**API・データ形式の破壊的変更は、HTTP の 3 点**: Phase 5 の HTTP ステータスコード（insertOne / insertMulti の成功が 200 → 201、D35。下記「Phase 5」）、
クエリ文字列の値が文字列でないリクエスト（同じキーの繰り返しなど）の 400 での拒否（D45。下記「クエリ文字列の非文字列値の拒否」）、
`StandardUserDefinition` のユーザー Entity で、パスワードを `$set` 以外の方法で書く update / push の 400 での拒否（D48。下記「パスワードの暗号化の修正」）。メジャーバージョン（5.0.0）でリリースする。
ほかに配布物の動作要件が変わる（ES2022 出力、`engines.node >=20`。下記「ツールチェーン刷新で変わる配布物」）。
配布物の形も変わる（ES modules 版の追加と全パッケージの `exports`。deep import の範囲と、Node.js の ESM からの default import が変わる。下記「ES modules と CommonJS の両方の出力」）。
`@phenylene/mongodb` は MongoDB Node.js ドライバのメジャーが 4 → 7 に変わり、公開しているドライバの型と動作要件（`engines.node >=20.19.0`）が変わる（下記「`@phenylene/mongodb`: MongoDB ドライバの更新」）。
`@phenylene/standards` のセキュリティ修正で、`.` を含む（入れ子の）`passwordPropName` のパスワードの保存位置が変わり、パスワードを `$set` 以外で書く update / push は 400 で拒否される。ユーザー Entity の `updateMulti` の VersionDiff は operation を含まなくなる。既存データの確認と修復が要る場合がある（下記「パスワードの暗号化の修正」）。

5.0.0 から、パッケージは npm の `@phenylene` スコープで公開する（`@phenyl/*` からの名前の変更。下記「パッケージ名の変更（npm スコープ）」）。

## パッケージ名の変更（npm スコープ）（ADR-0019）

5.0.0 から、すべてのパッケージを npm の `@phenylene` スコープで公開する。`@phenyl` スコープの npm org は上流のメンテナーのもので、
このリポジトリからは公開できないため。名前は接尾辞をそのまま残す（`@phenyl/<name>` → `@phenylene/<name>`）。
例外は、`@phenyl` では公開していなかった Redux を使わない同期エンジンで、`@phenylene/sync-client` とする
（`http-client` / `websocket-client` のような通信手段の名前と区別するため）。

| 旧（4.x まで） | 新（5.0.0 から） | 備考 |
|---|---|---|
| `@phenyl/api-explorer` | `@phenylene/api-explorer` | |
| `@phenyl/central-state` | `@phenylene/central-state` | |
| `@phenyl/express` | `@phenylene/express` | |
| `@phenyl/http-client` | `@phenylene/http-client` | |
| `@phenyl/http-rules` | `@phenylene/http-rules` | |
| `@phenyl/http-server` | `@phenylene/http-server` | |
| `@phenyl/interfaces` | `@phenylene/interfaces` | |
| `@phenyl/lambda-adapter` | `@phenylene/lambda-adapter` | |
| `@phenyl/memory-db` | `@phenylene/memory-db` | |
| `@phenyl/mongodb` | `@phenylene/mongodb` | |
| `@phenyl/redux` | `@phenylene/redux` | |
| `@phenyl/rest-api` | `@phenylene/rest-api` | |
| `@phenyl/standards` | `@phenylene/standards` | |
| `@phenyl/state` | `@phenylene/state` | |
| `@phenyl/utils` | `@phenylene/utils` | |
| `@phenyl/websocket-client` | `@phenylene/websocket-client` | |
| `@phenyl/websocket-server` | `@phenylene/websocket-server` | |
| （未公開。開発中の名前は `@phenyl/client`） | `@phenylene/sync-client` | 新パッケージ。subpath は `@phenylene/sync-client/in-memory` |
| （未公開。開発中の名前は `@phenyl/sync-core`） | `@phenylene/sync-core` | 新パッケージ |
| （未公開。開発中の名前は `@phenyl/react`） | `@phenylene/react` | 新パッケージ |
| （未公開。開発中の名前は `@phenyl/devtools`） | `@phenylene/devtools` | 新パッケージ。subpath は `@phenylene/devtools/react` / `@phenylene/devtools/web` |
| `@phenyl/api-explorer-client` | （変更なし） | 凍結（下記「ツールチェーン刷新で変わる配布物」）。`@phenylene/api-explorer` は公開済みの `@phenyl/api-explorer-client` に 4.2.0 に固定して依存する |

- 移行: `package.json` の依存と import / require のパッケージ名を置き換え、すべてのパッケージを同じバージョンで入れる。
  `@phenyl/*` と `@phenylene/*` を混ぜない（`@phenylene/redux` などは `@phenylene/*` にだけ依存し、`@phenyl/*` の型やクラスとは別物として読み込まれる）。
  **一つのアプリに `@phenyl/*`（4.x）と `@phenylene/*`（5.x）を両方入れず、すべてのパッケージを一度に移行する。** 例えば `@phenyl/redux` と
  `@phenylene/redux` を同じ store に組み込むと、両方の middleware / reducer が同じ `phenyl/*` の action と既定の storeKey `"phenyl"` を扱い、
  クラスや React context も 2 つずつ読み込まれる。
  Babel / Metro で `node_modules/@phenyl/*` を変換対象に入れていた場合は `node_modules/@phenylene/*` に変える。
- バージョンは 4.x から続けて 5.0.0 とする。`@phenyl/*` の npm 上のパッケージはこのリポジトリからは更新されない（最後の版は 4.x のまま）。
- 実行時の識別子は変えない。保存形式（`_PhenylMeta`）、HTTP / WebSocket のワイヤ、Redux の action type（`phenyl/...`）、
  エラーの `type` は従来どおりで、4.x のサーバー・クライアントと通信でき、既存のデータをそのまま読める。
- `Symbol.for` のキー（`@phenylene/utils` の `"@phenyl/utils/markedServerErrorJSON/error"`、`@phenylene/redux` の
  `"phenyl.reduxConnection"` / `"phenyl.reduxConnectRegistry"` / `"phenyl.reduxConnectAmbiguous"`）は 5.0.0 で加えたもので、4.x には無い。
  スコープの変更後も文字列はそのまま残す（5.x の CommonJS 版と ES modules 版のコピーが同じキーを使うため）。

## 方針

1. データ形式（LocalState、HTTP プロトコル、MongoDB の `_PhenylMeta`）は Phase 5 まで変えない。HTTP 応答の変更は「Phase 5」の表と「クエリ文字列の非文字列値の拒否」（D45）の表に限る（保存形式は変えない）。
2. 公開 API は追加のみ。削除・改名は deprecation 期間を設ける。
3. 挙動の変更は「バグ修正」として `synchronization.md` とリリースノート（changeset と、そこから生成される各パッケージの `CHANGELOG.md`。`docs/release.md`）に明記する。

## ツールチェーン刷新で変わる配布物（ADR-0006）

公開 API・型の意味は変わらない。変わるのは配布される JavaScript と動作要件。**ES5 の関数ベースのクラスから native class に変わるため、利用者によっては破壊的変更となる（下表）。次のリリースはメジャーバージョンとする。**

| 項目 | 旧 | 新 | 利用者への影響 |
|---|---|---|---|
| 出力 JS | ES5 + CommonJS | **ES2022** + CommonJS と ES modules（下記「ES modules と CommonJS の両方の出力」） | ES2022 を実行できない環境（古いブラウザ、古い React Native / Hermes の構成など）ではアプリ側でトランスパイルが必要。Babel / Metro で `node_modules/@phenylene/*` を変換対象に含める |
| クラス | ES5 の関数として出力 | **native `class`** | `StandardUserDefinition` / `PhenylRestApiClient` などを継承するアプリが ES5 ターゲット（TS `target: es5` や Babel の class 変換）でコンパイルされていると、`Class constructor X cannot be invoked without 'new'` で失敗する。アプリ側を ES2015 以上のターゲットにするか、`@phenylene/*` もアプリと同じ変換に通すこと（継承元も ES5 の関数になれば動く） |
| `engines.node` | 未指定 | **`>=20`** | Node 18 以前はサポート外 |
| 型定義 (`.d.ts`) | TS 4.3 で生成 | TS 7 で生成 | 内容は同じ（`declare type` → `type` などの表記のみ）。`/// <reference types="node" />` が付かなくなったため、`http-server` 等の型を使う場合は利用側に `@types/node` が必要（以前も実質必要だった） |
| `@phenyl/api-explorer-client` | ソースからビルド | **凍結**（ビルド不能な CRA のため。公開済み 4.2.0 をそのまま利用） | `@phenylene/api-explorer` は従来どおり動作（4.2.0 の `build/index.html` を配信） |

クラスフィールドは `useDefineForClassFields: false` で出力しており、ES5 出力時と同じ初期化順序を保つ。

## ES modules と CommonJS の両方の出力（ADR-0018）

全パッケージが `exports` を持ち、`require` は従来どおり CommonJS 版（`lib/`）を、`import`（Node.js の ES modules とバンドラ）は
ES modules 版（`lib/esm/`）を読む。型は形式ごとの宣言を読む。`main` / `types` は変わらないので、`exports` を読まない環境
（TypeScript `moduleResolution: node10`、package exports 無効の Metro）の解決先は従来と同じ。

| 項目 | 旧 | 新 | 利用者への影響 |
|---|---|---|---|
| `exports` | `client` / `devtools` のみ | **全パッケージ**（`import` / `require` / 最後の `default` = CommonJS） | `exports` を持たなかったパッケージは `lib/*` の deep import（例: `@phenylene/redux/lib/middleware`）を残す。読み込まれるのは CommonJS 版（`import` しても）。それ以外のパッケージ内のパスは解決できなくなる（`src/` などはもともと配布していない）。ディレクトリとしての `require("@phenylene/x/lib")` も解決できなくなる（`@phenylene/x` を使う）。パターンなので `@phenylene/x/lib/esm/...` も解決できるが、ESM 版の内部ファイルで公開 API ではない。`@phenylene/api-explorer/lib/utils` の `pkgDir` は引き続き使える（`lib/package-dir.cjs` から再 export）。deep import は公開 API ではないので、index から import できるものはそちらに移すこと |
| Node.js の ESM からの default import（`http-client` / `http-server` / `rest-api` / `websocket-client` / `api-explorer`） | `module.exports` オブジェクト（`.default` にクラス） | **クラスそのもの** | `(await import("@phenylene/http-client")).default.default` や `X.default` のように取り出していたコードは `.default` を外す。CommonJS とバンドラ経由の利用は変わらない |
| `module` フィールド | CommonJS のファイル | ES modules 版 | `exports` を読まず `module` を読むバンドラは ES modules 版を使う |
| `client` / `react` / `redux` | CommonJS | ES modules の entry は CommonJS 版を再 export する | `import` と `require` が混在しても engine・React context・エラークラス（`UnreadablePersistedStateError` など）は一つ。ES modules として読んでも tree-shaking は効かない |
| その他のパッケージ | CommonJS | ES modules 版を別にコンパイル | 同じプロセスで `require` と `import` を混ぜると 2 つのコピーになる。状態は持たないので動作は変わらないが、クラスの `instanceof` 判定（例: `PhenylSessionClient`）は外れることがある。混ぜないこと。なお `client` / `react` / `redux` は依存（`utils` / `sync-core` / `http-rules` / `interfaces`）の CommonJS 版を読み、ESM 配布のパッケージ（`http-client` / `websocket-client` / `devtools` など）は ESM 版を読む。両方を `import` する ESM のアプリではこれらの依存が 2 つ読み込まれ、バンドルが大きくなる（状態は持たず、受け渡す値はコピーをまたいで通じるので動作は変わらない。ADR-0018） |
| `"sideEffects"` | `devtools` のみ `false` | 全パッケージ `false` | バンドラが未使用のモジュールを除ける |
| `websocket-client` の `types` / `browser` | 存在しないパス（D15） | `lib/index.d.ts`、両方の出力の `websocket.browser.js` | TypeScript で型が得られる。ブラウザ向けバンドルはグローバルの `WebSocket` を使う |

`client` の `@phenylene/sync-client/in-memory`、`devtools` の `@phenylene/devtools/react` / `@phenylene/devtools/web` は従来どおり使える
（ルートの shim も残す）。

## `@phenylene/mongodb`: MongoDB ドライバの更新（ADR-0013）

保存形式（`_id` の扱い、`_PhenylMeta`）と DbClient としての挙動は変わらない（MongoDB 6.0 / 7.0 / 8.0 / 8.3 で同じテストが通る）。変わるのは依存と、`@phenylene/mongodb` が公開しているドライバの型。

| 項目 | 旧 | 新 | 利用者への影響 |
|---|---|---|---|
| `mongodb`（ドライバ） | `^4.0.0`（4.17.2） | **`^7.10.1`** | `connect()` の `MongoClientOptions`、`MongoDbConnection#collection` の `Collection`、`watch()` の `ChangeStream` がドライバ 7 の型になる。**削除されたオプションは無視されず、`connect()` が `MongoParseError` で reject する（アプリが起動時に落ちる。JS や `as any` では型の警告も無い）**: 6.22 から `keepAlive`、`sslValidate`、`sslCA` / `sslCert` / `sslKey` / `sslPass` / `sslCRL`（options と接続文字列のどちらでも）、7.10 から `useNewUrlParser`、`useUnifiedTopology`（6.22 では警告のみ）。デプロイ前に `connect()` に渡すオプションと接続文字列を grep し、削除・置き換えする（各段階の挙動の表、grep の例、置き換え先は ADR-0013「接続オプションの各段階の挙動」）。アプリが自分でも `mongodb` に依存している場合は 7.x に揃える |
| `bson` | `^4.4.0` | **依存しない**（`ObjectId` はドライバの再 export を使う） | アプリが `bson` の `ObjectId` を `@phenylene/mongodb` に渡す場合は bson 7.x（ドライバと同じメジャー）にする。`mongodb` から import するのが確実 |
| `@types/mongodb` | `^4.0.0`（devDependency、空の stub） | 削除 | なし |
| `MongoDbConnection#collection` の型 | `Collection`（= `Collection<Document>`） | `Collection<PhenylMongoDocument>`（`_id?: string \| ObjectId`） | 文字列の `_id` でフィルタしても型エラーにならない |
| `engines.node`（`@phenylene/mongodb` のみ） | `>=20` | **`>=20.19.0`**（ドライバ 7 の要件） | Node 20.0–20.18 はサポート外 |
| 接続文字列（ドライバ 6 から） | 真偽値に `1` / `yes` / `TRUE` などを受け付け（`1` / `yes` は警告）、繰り返したオプションは最初の値を採用 | 真偽値は小文字の `true` / `false` のみ（`?retryWrites=1`、`?retryWrites=TRUE` は `MongoParseError`）。オプションの重複（`?w=majority&w=1`、`?appName=a&appName=b`）は `MongoInvalidArgumentError`。どちらも `MongoClient` 生成時＝`connect()` が reject し、アプリ起動時に失敗する。`?keepAliveInitialDelay=1000` は server selection timeout（既定 30 秒）まで待ってから接続失敗する（options に数値で渡す） | 本番・staging の接続文字列を確認する（Atlas が発行する `mongodb+srv://...?retryWrites=true&w=majority` はそのままでよい） |
| `find` / `findOne` の `sort` に `id` を指定（バグ修正。ドライバと無関係） | `id` が保存先の `_id` に変換されず、存在しないフィールドでの並べ替え＝**並べ替えなし**（自然順）になっていた | `_id` で並べ替える（`{ id: -1 }` は id の降順。キーの順序＝優先順位は保つ） | `sort: { id: ... }` を使っていた場合、結果の順序と `skip` / `limit` で取れる範囲が変わる。ObjectId の id と文字列 id が混在する場合は MongoDB の型順（文字列が ObjectId より前）になる |
| `find` / `findOne` の `sort` に括弧記法のパス（`items[0].n` など）を指定（バグ修正。ドライバと無関係） | `where` と違ってドット記法に変換されず、**並べ替えなし**（自然順）になっていた | `items.0.n` に変換して並べ替える | 括弧記法の `sort` を使っていた場合、結果の順序と `skip` / `limit` で取れる範囲が変わる |
| MONGODB-AWS 認証 | URI・オプションで認証情報を渡せた | `@aws-sdk/credential-providers` が必須、認証情報は AWS SDK から取得 | Atlas の AWS IAM 認証を使っている場合のみ。`@aws-sdk/credential-providers` を追加し、URI を `?authMechanism=MONGODB-AWS` だけにする |

**Atlas を 8.0 に上げる前に、ドライバ 6.9 以上（この更新）をデプロイすること**。7.10 は MongoDB 6.0 / 7.0 / 8.0 に対応するため、デプロイ後に Atlas を 1 メジャーずつ上げればよい。途中で止める場合の各段階（5.9 / 6.22 / 7.10）は ADR-0013 を参照。

## Phase 1 で変わる挙動（バグ修正）

`@phenylene/redux` の middleware が `@phenylene/sync-core` を使うようになり、以下の挙動が変わる。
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
| push 送信中に `follow` / `followAll` / `setSession`・`login`（user あり。Phase 6 から、送信中の user の Entity は置き換えないので対象外）/ `unfollow` / `delete` 成功 / `logout` / `phenyl/reset` が行われた後の応答 | 新しい状態に適用される（同一内容の新しい commit を確定済みと誤認して削除し得る。ログアウト済みユーザーの Entity が復活する等） | 破棄。commit の確定・除去、origin の更新、後続 pull を行わず、tag のみ除去 |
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
- LocalState の形状は変わらないため、redux-persist 等で永続化された状態はそのまま読み込める（Phase 2 で optional の `commitIds` が加わるが、無い状態も読み込める）。

## Phase 2: sync engine の抽出（挙動変更なし）

- `@phenylene/redux` の middleware が持っていた同期ロジックを新パッケージ `@phenylene/sync-client` の `SyncEngine` に移動した
  （`architecture.md` §3）。dispatch の戻り値・action の形式・LocalState の形式・タイミングは変わらない。
- `@phenylene/redux` の公開 API（`index.ts` の export）は変わらない。`LocalStateUpdater` / `LocalStateFinder` は
  `@phenylene/sync-client` からの再 export になり、`@phenylene/redux` は `@phenylene/sync-client` に依存する。
- deep import の注意: `@phenylene/redux/lib/keyed-queue`、`lib/sync-core-adapter`、`lib/utils` は無くなった
  （内部モジュール。`lib/local-state-updater`、`lib/local-state-finder`、`lib/middleware` は残る）。
- deep import の注意（`@phenylene/redux/lib/middleware` の `MiddlewareHandler`）: `MiddlewareHandler` は index から export されていないため、
  影響を受けるのは deep import して使っている場合だけである。
  - 各メソッドの戻り値の型が `Promise<AnyAction>` に広がった（値は従来どおり）。
  - private メンバー（`pushNow`、`runPush`、`generations` など）は `SyncEngine` に移り、handler には無い。
  - 内部の書き込みは handler の `assignToState` / `resetState` / `sessionId` を経由しなくなった（engine が直接 `next` に dispatch する）。
    サブクラスでのオーバーライドや spy は、アプリケーションから直接呼んだ場合しか観測できない。
- `createInitialState` は `@phenylene/sync-client` に移り、`@phenylene/redux` は再 export する（`@phenylene/redux` の export と `lib/reducer` からの import は従来どおり使える）。
- `@phenylene/sync-core` と `fast-deep-equal` は `@phenylene/redux` の実行時依存ではなくなった（`@phenylene/sync-client` 経由で使われる）。
- 新 API: `@phenylene/sync-client` の `createClient` / `createLocalStore`（Redux を使わない front-end。同じ `SyncEngine` を使う）。
  使い方は `modules/client/README.md`、設計は `architecture.md` §4–§5 と ADR-0008。

## Phase 2: クライアント内部の Operation ID（ADR-0007）

LocalState に **追加のみ** の変更が入る。wire（`PushCommand`）と Redux の action の形式は変わらない。

| 項目 | 変化 |
|---|---|
| `LocalEntityInfo.commitIds?: string[]` | commit ごとにクライアントが生成した ID（`commits` と同じ長さ・順序）。commit / commitAndPush で追加され、push の確定で除かれる。follow 直後は無い（commits が空なら無いことと `[]` は同じ扱い） |
| `UnreachedCommit.commitIds?: string[]` | NetworkFailed で届かなかった commit の ID。`commitCount` は互換性のため残る（その ID の数） |
| `createClient` / `SyncEngine` / `createRedux`・`createMiddleware` の `createOperationId` | ID 生成関数（省略時 `crypto.randomUUID()`、無ければ `crypto.getRandomValues()`、それも無ければ時刻 + カウンタ + `Math.random()`） |

- **旧バージョンで永続化した状態（`commitIds` なし）はそのまま読める**。engine は ID の無い commit に `"legacy-"` で始まる ID を補完し
  （push / repush の送信時、commit 時に永続化）、legacy ID が絡む比較は従来どおり deep equal で行う。`commitIds` の無い unreachedCommits エントリは従来どおり件数で扱う。
- **新→旧へのダウングレード**: 旧バージョンは `commitIds` を無視するが、残したまま `commits` を変更する。長さが変われば新バージョンは
  legacy ID を振り直す。このとき ID 付きの unreachedCommits エントリは ID で commit を見つけられないため、件数（`commitCount`）で先頭から送る
  （エントリを送らずに捨てることはない。件数ベースなので、旧挙動と同じく失敗していない commit を送ることはある）。
  長さを保ったまま整列が崩れる変更（旧バージョンの `LocalStateUpdater.revert` の後に commit した等）は長さでは検出できない。
  送信中の push や確定済み ID と矛盾すれば（同じ ID が別の操作に付いている）その state の ID を信用せず deep equal に戻るが、矛盾が観測されなければ
  ID が別の commit を指したまま残り得る。ダウングレードした状態を新バージョンに戻す場合は、push で commits を空にしてから戻すか、`commitIds` を取り除くこと。
- **`LocalStateUpdater.commit` / `revert`（公開 API）の出力に `commitIds` のキーが加わる**（追加のみの変更。従来のキーと値は変わらない）。
  `P` = `"entities.<entityName>.<id>"` として、その Entity の `commitIds` が揃っている（あり、`commits` と同じ長さ。`[]` を含む）かで次のどちらかになる:
  - 揃っている場合（engine が commit した Entity など）:
    - `commit`: `$push` に `"P.commitIds": "legacy-<ランダム>"` が加わる
      （`{ $push: { "P.commits": op, "P.commitIds": "legacy-…" }, $set: { "P.head": … } }`）。ID は呼び出しごとに新しく生成される
      （同じ入力でも出力は毎回違う。生成には既定の生成関数を使い、`createOperationId` オプションは使わない）。
    - `revert`: `$set` に `"P.commitIds": [...]`（除いた commit と同じ位置の ID を除いた配列）が加わる
      （`{ $set: { "P.commits": …, "P.head": …, "P.commitIds": … } }`）。
  - 無い・長さが違う場合（follow 直後で commit していない Entity、旧バージョンが書いた状態など）: それぞれ
    `$unset: { "P.commitIds": "" }` が加わる（`commit` は `$push` / `$set` に、`revert` は `$set` に並ぶ）。
  揃った ID は揃ったまま、揃わない ID は残さない（以前は `revert` → `commit` で長さだけが戻り、整列の崩れた ID が残った。ID レビュー N1(a)）。
  `commit` の ID は legacy ID（`"legacy-"` で始まる）で、確定にも「別物」の判定にも使わず、従来どおり deep equal で照合される
  （確定済み ID レジストリにも入らないので、その commit 自身は F1 の後に再送され得る。ID 導入前と同じ）。
  他の commit の ID は保たれるので、push 応答の書き込みが着地しなかった（F1）後に公開 API で commit / revert しても、確定済みの commit は
  ID で除かれ再送されない（ID-F1。以前は `$unset` で ID が外れ、再送して二重適用した）。
  ID の外れた commits は上記の legacy ID 補完の対象になり、従来どおり deep equal で照合される。他の関数の出力は変わらない
  （`follow` / `followAll` / `setSession` / `synchronize` は Entity 情報ごと置き換えるので `commitIds` は残らない。`rebase` / `patch` は commits を変えない）。
  operation を完全一致で比較しているテストやコードは、このキーの追加に合わせる必要がある。
- アプリが `phenyl/assign` / `phenyl/replace` 等で commits を直接変更する場合は、`commitIds` も合わせて更新するか取り除くこと。
  長さを保ったまま整列を崩す変更は長さでは検出できないが、ID が一致する送信済み・確定済みの操作と commit の操作が違えば
  （参照一致・deep equal・JSON コピー同士の deep equal のいずれでも等しくなければ）その state の ID を信用せず、ID では何も確定しない
  （deep equal での照合に戻る。送っていない commit を確定済みとして捨てることはない）。
- LocalState の JSON コピー（redux-persist 等、`JSON.parse(JSON.stringify(state))` での `phenyl/replace`）は ID を保ったまま使える。
  `undefined` の値や Date を含む操作が JSON コピーで変わっても、同じ ID の操作として扱う（確定済みの commit を再送しない）。
- push の送信中にその Entity の commits を書き換える・取り消すことはサポートしない（二重適用・消失があり得る。ID 導入前と同じ。
  docs/synchronization.md §7）。
- 挙動の変化:

| ケース | 旧挙動 | 新挙動 |
|---|---|---|
| 送信中に re-follow し、同一内容の操作を commit した後に古い応答が sync-core に渡された場合 | 確定済みと誤認し得た（engine は系譜規則で破棄していた） | ID が違うので誤認しない（系譜規則も維持） |
| `phenyl/reset` → `phenyl/replace(保存済み状態)` を push 送信中に行う（N3） | 復元された commit を次の push で再送し二重適用 | 送らずに除去して pull する（サーバーで 1 回だけ適用） |
| push 応答の書き込みが着地しなかった後の push（F1） | 残った commit を再送し二重適用 | engine が commit した（信頼できる ID の）commit は送らずに除去して pull する（残った commit がその ID を持っている間。engine の操作・公開 `LocalStateUpdater.commit` / `revert`・JSON コピーは ID を保つ）。legacy ID の commit（公開 `LocalStateUpdater.commit` で加えた commit、旧バージョンが書いた状態）、アプリが commits / `commitIds` を書き換えて ID が外れた場合、アプリの再起動後は従来どおり再送する |
| 再 follow（follow / followAll / setSession・login の user） | unreachedCommits が残り、repush が無関係な commit を送る | その Entity のエントリを除去（ある場合のみ payload に `$pull` が加わる）。Phase 6 から setSession・login は user の Entity に commits があれば除去しない（user の Entity に commits がある場合は ADR-0014「session」: commits を残し、送信中などなら info も系譜も変えない） |
| 失敗が 2 回続いた後の unreachedCommits | 同じ形のエントリ `[{commitCount: 1}, {commitCount: 1}]`（最初の repush で両方消える） | commit ごとに別のエントリ（`commitIds` が違う）。repush は自分のエントリだけを消す |
| 部分 push（`until`）の後の repush | 先頭から `commitCount` 件を送る（失敗していない commit も送り得る） | エントリの ID を持つ commit だけを送る（その最後の commit までの prefix） |

- 確定済み ID レジストリ（上記 N3 / F1 の修正）はメモリのみで、アプリを再起動すると空になる（再起動をまたぐ二重適用は H7 と同じく Phase 6 で扱う）。
  Entity ごとに保持し、追加中の push の ID とその Entity の commits に残っている ID は追い出さない。Entity の数は既定 1000 までで、
  記録が最も古い Entity から忘れる（追加中の Entity と commits のある Entity は忘れない）。
- 形の正しくない push 応答（`hasEntity: 1` で `entity` が無い等）は、適用されたか不明として扱う（`InvalidData` の error を tag で記録し、commits を残す）。
  `SyncTransport.push` を自作する場合、resolve は「サーバーが適用した」ことを意味する（適用していなければ reject すること）。
- push 応答の書き込み時に tag が既に無かった（送信中に `phenyl/replace` で置き換えた）場合、書き込みの例外は tag で `state.error` に記録する
  （以前は着地したものとして push が reject していた）。着地したかは分からないため、`message` は `PUSH_RESULT_WRITE_UNKNOWN_ERROR_PREFIX`
  （`@phenylene/sync-client`・`@phenylene/redux/middleware` から export）で始まり、writer の例外の message が続く。push 自体はサーバーで適用済みなので、
  この error で再 commit してはならない（未確定の commit が残っていれば `push` する）。logout / reset をまたいだ場合は従来どおり push が reject する。
- 除去の pull が失敗して記録された「Push succeeded, but the follow-up pull failed」の error は、同じ tag・同じ Entity の push が適用されると消える（以前は残っていた）。

### リリース時の注意

- `@phenylene/redux` は `@phenylene/sync-client` に依存する（`@phenylene/sync-client` は `@phenylene/sync-core` に依存する）。5.0.0 では、
  初めて公開する `@phenylene/sync-client` / `@phenylene/sync-core` を含むすべてのパッケージを同じ公開で 5.0.0 として出す（`@phenylene/*` は
  すべて npm 上では新しいパッケージ。ADR-0019）。全パッケージが Changesets の一つの `fixed` グループなので、
  `pnpm release` は常に全パッケージを同じバージョンで公開する（ADR-0017、`docs/release.md`）。
- 公開前に `pnpm clean` を実行してから build する（`pnpm release` が行う）。`tsc` は削除済みのソースに対応する出力を消さないため、
  そのままでは `modules/redux/lib` に古い `keyed-queue.js`、`utils.js`、`sync-core-adapter.js` が残って公開されてしまう。

## Phase 2: リクエストのタイムアウトと結果不明（ADR-0009）

opt-in の `requestTimeoutMs`（`createClient` / `SyncEngine` / `createRedux`）を追加した。指定しなければタイマーは使わない。
ただし次の変更は **既定の経路（`requestTimeoutMs` 無し）でも** 挙動が変わる。

| ケース | 旧挙動 | 新挙動 |
|---|---|---|
| delete の送信中に同じ Entity を follow し直し、その後に delete が時間内に成功した | 成功応答で unfollow する（follow し直した後の commits を失う） | **unfollow しない**（送信時と同じ系譜の場合だけ unfollow。push の応答と同じ系譜規則）。その結果、サーバーでは削除済みの Entity が follow されたまま残る（ゴースト）。アプリが unfollow するまで残り、次の push / pull は `NotFound` で失敗する。delete の後に follow し直す場合は、サーバーに存在するか確かめるか、`NotFound` で unfollow すること |
| 時間内の push（push / commitAndPush / pushAndCommit / repush）が、サーバーが `detail.writeResult: "unknown"` と印を付けた error で失敗した（新しいサーバーではロールバック・トランザクション終了の失敗、実行後の throw） | error を記録し、commits は再び push できる（サーバーが適用済みなら二重適用） | **結果不明**: `PUSH_RESULT_UNKNOWN_ERROR_PREFIX` の error（`InvalidData`。`isPushResultUnknownError`）を記録し、commits は残すが、その Entity の push を拒否する（拒否した push も同じ prefix の error を記録）。`unreachedCommits` には入れない。pushAndCommit の操作は commit しない。すぐに pull で確認し、送信時の versionId が返れば解除して失敗として扱う。解けなければ、後の pull・`resolveUnknown`・follow し直しで解く（クライアントが送信時に遅れていた場合は pull では解けず、`resolveUnknown` か follow し直しが必要）。アプリは再 commit しない |
| 時間内の push が、印の無い `InternalServer` で失敗した（旧サーバー） | 同上 | 同じく結果不明として pull で確認する（versionId が送信時のままなら失敗として扱い、再び push できる。クライアントが遅れていた場合は確認できず、`resolveUnknown` か follow し直しが必要） |
| 時間内の push が、`"notApplied"` の印の付いた `InternalServer` で失敗した（新しいサーバーで、DB の error をロールバックした push、authorize の `TypeError` など） | error を記録し、再び push できる | 変わらない（失敗。再び push できる） |
| 時間内の delete が `"unknown"` の印、または印の無い `InternalServer` で失敗した | error を記録 | delete の結果不明（`DELETE_RESULT_UNKNOWN_ERROR_PREFIX`）として記録し、その Entity の push を拒否する。pull で確認する（`NotFound` なら削除済みとして unfollow、Entity があれば versionId によらず解除して失敗） |
| 形の不正な push 応答 | error（`InvalidData`）を記録するが、commits は再び push できた | 結果不明としてブロックし、pull で確認する |
| （`requestTimeoutMs` あり）タイムアウトした push / delete の遅れた応答が、結果を示さないサーバーの error | 結果が分かったとしてブロックを解除 | 結果不明のまま（ブロックを残す）。その後 pull で確認する |
| 結果不明の error の消去 | 最初にブロックしていた記録の、最後の tag だけで判定（複数の記録があると、拒否の error が残り得た） | Entity ごとの最新の結果不明の error の tag で判定し、その Entity をブロックするものが無くなったら消す。時間内に処理した push の応答の後、pull による解除の後、follow / followAll の後も判定する（例: follow していない id の delete がタイムアウトした後、follow して push が成功すると delete の結果不明の error が消える） |
| follow していない id の delete がタイムアウトし、遅れた応答がクライアント側の失敗 | 記録しない | 結果不明の error を記録する（時間内の失敗と同じ） |
| サーバー（`@phenylene/rest-api` / `@phenylene/central-state`）: 失敗した request の error | 印なし | `detail.writeResult`（`"notApplied"` / `"unknown"`）を付ける（type と message は変えない。ADR-0009「サーバーの印と InternalServer」）。操作を書き始めた後の push の失敗（トランザクション終了・ロールバックの失敗）は `InternalServer` で `"unknown"`。`wrapExecution` が実行を呼ばずに失敗した場合は `"notApplied"`。push / delete 以外の method では、実行の error に付いた `"notApplied"` の印は信用しない（`"unknown"`）。push の `wrapExecution` が別の method（`updateById` など）の実行を呼んだ場合も、その呼び出しの印は信用しない |
| サーバー（`@phenylene/rest-api`）: error 応答の payload | 投げられた error のインスタンス（`PhenylRestApiDirectClient` は同じインスタンスを投げ直した） | 印を付けた wire 形式の plain object（`markedServerErrorJSON`）。投げられた error には印を付けない（`createServerError` が従来どおり `ok` / `at` / `type` / `toJSON` を設定する）。direct client（`ServerLogic.restApiClient`、`createDirectClient`）が投げるのは、元の error と同じクラス（`instanceof` が成り立つ）で独自のプロパティ（`code` など）を持つ、印を付けた複製（同じインスタンスではない。`errorOfResponsePayload`）。複製の制約: `stack` は元の値をそのまま持つ。`#private` フィールドに触れるメソッド・getter は複製では例外になり、`Error.isError` / `util.types.isNativeError` は false。`DOMException` など内部スロットを持つホストのエラーは複製できないため、payload から作った `Error` を投げる。HTTP 経由は従来どおり payload から作った `Error` |
| サーバー（`@phenylene/rest-api`）: push / delete の `wrapExecution` が実行を待たずに失敗した（実行はまだ続いている） | すぐに error 応答を返す | **実行が終わるまで応答を返さない**（終わる前に答えると、確認の pull が書き込みより先に届いて二重適用になるため）。タイムアウトを実装する `wrapExecution` は、そのタイムアウトでは応答を早められない。それ以外の method（読み取り、updateById・insertOne などの書き込み、custom query / command）は従来どおりすぐに答える（書き込みは `"unknown"`） |
| サーバー（`@phenylene/rest-api`）: request の実行後に `versionDiffPublisher.publishVersionDiff` が投げた（または reject した） | 投げた error の型のまま（素の `Error` は `BadRequest`。クライアントは「適用していない」と読み、再送して二重適用） | request は成功する（失敗はログに出す） |
| サーバー: filter の不一致を `NotFound` で返す DbClient（以前の memory-db / mongodb、独自の DbClient）でのロック競合 | 競合した push が即座に `NotFound` で失敗 | `dbClient.get` で存在を確かめ、存在すればロック競合として再試行する |

新しいサーバーと組み合わせれば、既定の経路の挙動変更は、サーバーが `"unknown"` と印を付けた場合（と形の不正な応答）に限られる。
pull による確認は、クライアントが push の基にした versionId がサーバーの最新だった場合にだけ解ける（送信時の versionId が返った場合）。
クライアントが遅れていた（他のクライアントが先に書き込んでいた）場合は確認できず、`resolveUnknown` か follow し直しでしか解けない。
DbClient が読み取りをセカンダリに送る設定（mongodb の `readPreference: "secondary"` など）では、確認の pull が古いデータを返し、
適用済みの push を「適用していない」と判定し得る（二重適用）。確認の pull はプライマリから読む設定で使うこと。
旧サーバーの印の無い `InternalServer` は pull で確認する（他のクライアントの書き込みで versionId が動いていると結果不明のまま。安全側）。
`isServerError` の意味は変わらない。ブロックの記録はプロセス内のメモリだけにあり、アプリを再起動すると外れる。

追加の API（既存の戻り値は変わらない）:

- `@phenylene/sync-client`: `pushWithOutcome` / `commitAndPushWithOutcome` / `pushAndCommitWithOutcome` / `deleteWithOutcome` / `loginWithOutcome`
  （`OperationOutcome`: `confirmed` / `failed` / `unknown` / `nothing`。`modules/client/README.md`）。`SyncEngine.trackOutcome` / `takeOutcome`。
  `@phenylene/redux` の dispatch の戻り値は従来どおり action。
- `@phenylene/sync-client`: `resolveUnknown({ entityName, id }, "retry" | "discard")`（結果不明からの明示的な出口）、`isNotAppliedError` / `writeResultOf`。
- `@phenylene/redux`: 新しい action type `phenyl/resolveUnknown`（`ActionCreator#resolveUnknown`。実行時は追加のみ。`ResolveUnknownAction` を
  `@phenylene/interfaces` の `ActionWithTypeMap` / `GeneralAction` の union に加えた。型の上では、action type で網羅的に switch するアプリのコード
  （`never` で網羅性を検査するもの）がこの型を扱うまで型検査に失敗し得る）。
- `@phenylene/utils`: `markWriteResult` / `markedServerErrorJSON` / `writeResultOf`。
- `@phenylene/react`: `usePush(name, id)` / `useDelete(name, id)` / `useResolveUnknown(name, id)`（`createPhenylHooks` の戻り値にも含む）。`@phenylene/sync-client` の同じリリースが必要
  （Changesets の `fixed` グループで同じバージョンを公開する）。
- 配布物: `@phenylene/sync-client/in-memory` を package exports を読まない解決（TypeScript `moduleResolution: node`、package exports 無しの Metro）でも解決できるよう、
  パッケージ直下に `in-memory.js` / `in-memory.d.ts` を加えた。公開されないファイルを指していた `./test/*` の export を削除した。

## Phase 3: Redux store を状態保持先とする client（追加のみ）

`@phenylene/redux` に `createReduxPhenylClient(store, { storeKey })` / `createRedux(...).connect(store)`（ADR-0011）、
`ActionCreator.patch`、`MiddlewareHandler.trackOutcome` / `takeOutcome`、`@phenylene/sync-client` に `createEntityHandles` を追加した。
既存の action 形式・dispatch の戻り値・LocalState・reducer は変わらない。phenyl middleware は内部 action `phenyl/@@connect` に応答する
（`next` に渡さない）が、この action は client を作ったときにしか dispatch されない。使い方は下の「Redux からの段階的移行」。

## Phase 4: React Hooks（`@phenylene/react`）

新パッケージ。既存パッケージの挙動は変わらない。使い方は `modules/react/README.md`、設計は `architecture.md` §6 と ADR-0010。

### 新規に使う場合（`createClient`）

```tsx
const client = createClient<TypeMap>({ transport })
export const { PhenylProvider, useEntity, useQuery } = createPhenylHooks<TypeMap, PhenylClient<TypeMap>>()
// <PhenylProvider client={client}> の配下で useEntity('user', id) など
```

### Redux からの段階的移行

Redux store を状態保持先にしたまま、Hooks を併用しながら画面単位で移行する（Phase 3 の `createReduxPhenylClient`、ADR-0011）。
既存の action・reducer・LocalState は変わらないので、各手順の途中でもアプリは動く。

1. **Redux-backed client を作り、`PhenylProvider` を追加する。** middleware と reducer はそのまま。

   ```tsx
   import { createRedux, ReduxPhenylClient } from "@phenylene/redux";
   import { createPhenylHooks } from "@phenylene/react";

   const phenylRedux = createRedux<TypeMap>({ client: httpClient }); // storeKey 既定 "phenyl"
   const store = createStore(
     combineReducers({ phenyl: phenylRedux.reducer, ...otherReducers }),
     applyMiddleware(thunk, phenylRedux.middleware)
   );
   const client = phenylRedux.connect(store); // = createReduxPhenylClient<TypeMap>(store, { storeKey: "phenyl" })
   export const { PhenylProvider, useEntity, useQuery, usePush, useSyncStatus } =
     createPhenylHooks<TypeMap, ReduxPhenylClient<TypeMap>>();

   <Provider store={store}>
     <PhenylProvider client={client}>
       <App />
     </PhenylProvider>
   </Provider>;
   ```

   - `client.getState()` は `store.getState().phenyl`、Hooks の操作は従来の action（`phenyl/commit` / `phenyl/push` / ...）として
     `store.dispatch` される。phenyl middleware より前の middleware（logger 等）には `phenyl/commit` / `phenyl/push` が、後ろの middleware・reducer・DevTools には
     `phenyl/assign` が、直接 dispatch した場合と同じように届く。同期ロジックは middleware の engine 一つだけ。
   - phenyl 以外の reducer の action では Hooks のコンポーネントは再 render しない。
   - `connect` する前に phenyl middleware が適用されている必要がある（無ければ throw）。middleware の前に置いた middleware には
     内部 action `phenyl/@@connect`（`CONNECT_ACTION_TYPE`）が client の生成時に一度見える。logger で除外したければこの type で除く。
   - phenyl middleware より前の middleware は `phenyl/@@connect` を同期的に `next` に渡すこと（`await` の後で `next` を呼ぶ middleware があると
     `connect` が原因を示して throw する）。`next` の戻り値を捨てる middleware があっても `connect` はできる。
   - Hooks の操作の完了と `usePush` / `useDelete` の outcome は、phenyl middleware より前の middleware が action をそのまま `next` に渡し、
     その戻り値を返すことを前提とする（redux-thunk / redux-saga / redux-logger はそう）。戻り値を捨てる middleware があると、操作は完了前に
     resolve し、outcome は `nothing` になる。`applyMiddleware` の外側で `dispatch` を包む enhancer も、内側の `dispatch` の戻り値を返すこと。

2. **画面単位で `connect` / react-redux の `useSelector` を Hooks に置き換える。**

   | 以前 | 以後 |
   | --- | --- |
   | `useSelector(s => LocalStateFinder.getHeadEntity(s.phenyl, { entityName, id }))` | `useEntity(entityName, id).data` |
   | `dispatch(actions.commit({ entityName, id, operation }))` | `useEntity(entityName, id).commit(operation)` |
   | `dispatch(actions.push({ entityName, id }))` | `usePush(entityName, id)`（outcome つき）または `entity.push()` |
   | 画面表示時に `dispatch(actions.follow(...))` / `actions.pull(...)` | `useQuery(c => fetchAndFollow(c, id), [id])` |
   | `state.phenyl.error` / `network.requests` を読む | `useSyncStatus(entityName, id)` |
   | `dispatch(actions.resolveUnknown(...))` | `useResolveUnknown(entityName, id)` |

   移行途中は同じ画面で両方を使ってよい（状態は Redux store の一つだけなので、`connect` したコンポーネントと `useEntity` は同じ値を見る）。
   phenyl 以外の Redux の状態（UI の状態など）は react-redux のままでよい。

3. **phenyl の状態を読む Redux のコードが無くなったら、Redux を外す。** `phenylRedux.connect(store)` を `createClient` +
   `createLocalStore` に差し替え、Hooks の型も `PhenylClient<TypeMap>` に変える。Hooks を使うコードは変更不要（API は同じ）。

   ```tsx
   import { createClient, createLocalStore } from "@phenylene/sync-client";

   const persisted = await loadPersistedLocalState(); // redux-persist 等で保存していた state.phenyl
   const store = createLocalStore<TypeMap>(persisted);
   const client = createClient<TypeMap>({ transport: httpClient, store });
   store.subscribe(() => savePersistedLocalState(store.getState())); // 永続化を続ける場合
   ```

   - LocalState の形式は同じ（ADR-0008）なので、保存済みの `state.phenyl` を `createLocalStore(initial)` の `initial` にそのまま渡せる。
   - `phenyl/reset` を dispatch していた箇所は `client.reset()`、`phenyl/patch`（WebSocket）は `subscribeVersionDiffs(source, client)` にする。
   - client の操作は `undefined` で resolve する（dispatch の戻り値の action は返らない）。戻り値の action を使っていた箇所は `*WithOutcome` か LocalState で判断する。

注意:

- 一つの LocalState に書き込む engine は一つにする（Redux の middleware と `createClient` を同じ状態に対して同時に使わない）。
  手順 1–2 では Redux-backed client だけ、手順 3 の後は `createClient` だけを使う。
- `useQuery` は StrictMode（開発時）ではマウント時に 2 回実行される。取得処理は繰り返してよいもの（pull / follow）にする。
- `useSyncStatus` の `requests` / `error` は client 全体の値（Entity ごとではない）。`mustNotRecommit` が `true`
  （`errorKind` が `"followUpPull"` / `"pushResultWriteUnknown"` / `"pushResultUnknown"`）のときは push がサーバーで適用済み（または適用されたか不明）なので、再 commit しない。
  `state.error` は一つで後のエラーに上書きされるため、`mustNotRecommit` が `false` でも再 commit してよいとは限らない（失敗した commit は残るので push し直す）。
- push / delete / login は失敗しても reject しない（`state.error` に記録）。
  `useCommand((c) => c.entity(...).push())` の `success` は push の成功を意味しない。`usePush(name, id)` / `useDelete(name, id)` を使う
  （`state.status` が `confirmed` / `failed` / `unknown` / `nothing`）。

## Phase 5: サーバー（HTTP 応答が変わるバグ修正）

サーバー（`@phenylene/rest-api` / `@phenylene/central-state` / `@phenylene/http-rules`）のバグ修正のうち、HTTP 応答の内容が変わるもの。
成功応答の形（キー）は変わらない。ステータスコードは **insertOne / insertMulti の成功（200 → 201、D35）** と、D7 の object 以外を throw した場合（500 → 400）が変わる。
エラーの `type` は D7 の後者を除き変わらない。現行の HTTP 応答は
`modules/express/test/wire-protocol.golden.test.ts`（`compatibility.md` §4）で固定しており、下表の変化はそのテストの期待値の変更として現れる。

> **ワイヤの破壊的変更（D35）: メジャーバージョンとしてリリースする。** `POST /api/<entity>/insertOne` と `/insertMulti` の成功応答が
> **201 Created** になる（insertAndGet / insertAndGetMulti は従来から 201）。`PhenylHttpClient`（`decodeResponse` は本文だけを読む）・
> `@phenylene/redux`・`@phenylene/sync-client` はステータスを見ないので影響を受けない。`PhenylHttpClient` を使わずに HTTP で直接呼び出し、
> `status === 200`（`fetch` の `ok` や `2xx` 判定なら問題ない）で成功を判定している第三者のコード・プロキシ・監視は壊れるため、
> `201` も成功として扱うよう直す。

| ケース | 旧挙動 | 新挙動 | 利用者への影響 |
|---|---|---|---|
| **insertOne / insertMulti の成功ステータス（D35）** | 200（`getStatusCode` が存在しない type `"insert"` を見ていたため） | **201**。4 つの insert メソッドすべてが 201 で揃う。express の 2 つの middleware・`@phenylene/http-server`・`@phenylene/lambda-adapter` のいずれも `getStatusCode` を使うので同じ | 本文は変わらない。HTTP を直接呼び `status === 200` で判定している場合は 201 も成功として扱う（上の注意） |
| `validate` が throw したリクエストのエラーメッセージ（D7） | 常に `"Validation Failed. undefined"`（`mesage` の typo）。throw した Error の `message` を書き換えていた。文字列など object 以外を throw すると `TypeError` になり、`InternalServer`（500）で応答 | `"Validation Failed. " + String(投げた値の message)`（message の無い値・object 以外は `String(値)`）。投げた Error は書き換えない（同じ instance を再度投げても接頭辞は重ならない）。object 以外を投げた場合も `BadRequest`（400） | メッセージ文字列 `"Validation Failed. undefined"` で分岐していた場合は見直す。`type`・ステータス・`detail`（`writeResult` を含む）・`stack` は従来どおり。投げた Error は、それを prototype とし接頭辞付きの `message` を持つ object として応答する: authorize / execute の error と同じく、独自の `toJSON` が出すフィールドは HTTP 応答に含まれ、direct client が投げる error は元のクラス（`instanceof`）と独自のプロパティ（`code` など）を持つ |
| push 応答 `hasEntity: 1` の `entity`（D9。既定の `validatePushCommand` では到達せず、独自の検証関数を渡した場合のみ） | サーバー内部の `_PhenylMeta`（versions・op の JSON 文字列）を含む | 他の応答と同じく `_PhenylMeta` を除く | クライアントはこの `entity` を origin にするため、以前は LocalState に `_PhenylMeta` が入っていた。それを読んでいたコードは無くなる前提で直す |
| 単一 operation の push が保存する version の op と、それを返す pull / push 応答の `operations`（D36） | push のロック解除 `$unset: {"_PhenylMeta.locked": ""}` を合成した op を保存し、以後の `pull`（`pulled: 1`）/ push（`hasEntity: 0`）がその op をそのまま返す | push された operation だけを保存する（ロック解除は同じ書き込みで行う）。修正前のサーバーが保存した version（Entity ごとに直近 100 件まで残る）も、読み出し時に `$unset` の `"_PhenylMeta.locked"` を除いて返す（`$unset` が空になれば `$unset` ごと除く） | クライアントは origin に `_PhenylMeta` を持たないため、従来も実害はなかった（確認済み: sp2 の `$unset` は存在しないパスに対して何もしない）。DB に保存済みの op 文字列は書き換えない（保存形式は変わらない）。独自の `validatePushCommand` に渡る `masterOperations` も同じく除かれる。また、保存する op は push された operation **そのもの**になる（以前は `mergeUpdateOperations` で正規化された op。例: `{title: "x"}` は `{$set: {title: "x"}}` として保存・返却されていたが、今は `{title: "x"}` のまま。複数 op の push・`updateById` と同じ）。operation を受け取る側は、演算子なしの形も扱えること（sp2 の `update` は扱える） |

### Phase 5 で変えないと決めたもの（ワイヤは従来どおり）

| ケース | 挙動（ゴールデンテストで固定） | 理由 |
|---|---|---|
| 複数 operation の push の `prevVersionId`（応答と VersionDiff。D12） | push 前の version ではなく、最後の operation の直前（中間）の version | 直すと v4.2.0 の `@phenyl/redux` の `patch` の不具合（D4: `prevVersionId` が一致すると operation を適用せず versionId だけ進める）が複数 op の push でも発動し、旧クライアントの origin がずれる。push の VersionDiff は operation を持たないので、正しい値にしても購読側は差分を適用できない。1 push を 1 version にする変更（保存データの意味が変わる）と合わせて Phase 6 で扱う → Phase 6 で検討し、現状維持と決定（`roadmap.md`） |
| 未知・削除済みの sessionId での logout | 200 `{ok: 1}`（以前の文書は 400 としていたが、実装は従来から 200） | 冪等な logout を意図した挙動とする（期限切れ session の logout で失敗させない）。文書を実装に合わせた。`sessionId` が無い（null）場合は従来どおり 400 |

## Phase 6: Operation ID の wire 対応とサーバー側重複排除（ADR-0012。追加のみ）

wire・保存形式とも**追加のみ**。`operationIds` を送らない push（旧クライアント・v4.2.0 の `@phenyl/redux`・`operationIdDedup: "off"`）の
request・応答・保存形式は変わらない（golden テストの既存ケースは無変更）。

| 項目 | 変化 |
|---|---|
| `PushCommand.operationIds?: string[]`（wire、追加） | `operations` と同じ長さの ID（1〜128 文字・コマンド内で一意）。不正なら `BadRequest`（`"notApplied"`）。旧サーバーは無視する |
| `PushCommandResult.appliedOperationIds?` / `duplicateOperationIds?`（wire、追加） | `operationIds` を受け取ったサーバーだけが付ける。何かを飛ばした（重複排除した）push の応答は `hasEntity: 1`（Entity 全体） |
| 重複排除の拒否（wire、新しいエラー） | 既知の ID が先頭部分でない・順序が違う・同じ ID で別の操作・（version の切り捨て後に）窓の外の base: `BadRequest` 400、`detail.writeResult: "unknown"`。何も適用しない |
| 全部が重複だった push の VersionDiff | 配信しない（その version は適用した request が配信済み） |
| `_PhenylMeta.versions[].opId?: string`（保存形式、追加） | `operationIds` 付きで push された操作の ID。旧サーバーはこのフィールドを読まない（`id` / `op` だけを読む）ので、新サーバーで書いたデータを旧サーバーに戻しても動く（その場合 ID は使われない） |
| クライアントの既定（`@phenylene/sync-client` / `@phenylene/redux`） | `operationIdDedup: "auto"`: 送るすべての commit が信頼できる ID を持ち、Web Crypto の既定の生成器なら `operationIds` を送る。`createOperationId` を指定している場合は送らない（`"on"` で送る）。`"off"` で従来どおり |
| 結果不明の push（ADR-0009） | サーバーが重複排除することを応答で確かめた後に送った push は、次の push が同じ base から同じ ID で再送して解消する（以前は `resolveUnknown` か follow し直すまで push を拒否）。証明の前に送った push・versionId が動いた後・旧サーバー・記録モードのサーバーでは従来どおり |
| `PhenylRestApi` の `respondWithOperationIds?: boolean`（サーバー設定、追加） | 既定 `true`。`false`（記録モード）は ID を記録して重複排除するが、push の応答に ID を載せない（クライアントは結果不明の push を再送しない）。ローリングデプロイ中に使う（下記） |
| `Math.random` の fallback の Operation ID | `weak-` の接頭辞が付く（LocalState の `commitIds` に現れる）。`"auto"` では送らない |
| H7（応答消失後の repush）・再起動後の再送 | 新サーバーなら 1 回だけ適用（以前は二重適用） |
| `resolveUnknown(..., "retry")` の後の push | 新サーバーなら重複排除される（以前は二重適用を受け入れる操作） |

アプリケーション側で確認すべきこと:

- 独自の `createOperationId` を使っていて重複排除を使いたい場合は、ID がクライアント間でも衝突しないこと（UUID など）を確かめてから `operationIdDedup: "on"` にする。
- 寛容な独自 `validatePushCommand` で `versionId: null` の push をしている場合、version が 100 件を超えた Entity では ID 付きの push が `"unknown"` で拒否される。`"off"` にするか base を送る（ADR-0012「限界」）。
- サーバーを先に更新し、その後クライアントを更新する順序を推奨。逆（クライアントが先）でも安全: 旧サーバーは ID を無視し、クライアントは証明が無いので再送しない。
  旧サーバーに送って結果不明になった push は、その後サーバーを更新して証明を得ても再送しない（証明の前に送った push は再送の対象外。ADR-0012）。
- **複数ノードのサーバーをローリングデプロイする場合**（ADR-0012 以前の版から）: まず全ノードを `respondWithOperationIds: false`（記録モード）で更新し、
  旧ノードが残っていないことを確かめてから `true`（既定）に切り替える。既定のまま新旧ノードが混在すると、新ノードで証明を得たクライアントの再送が
  旧ノードに届いて二重適用し得る。ロールバックは逆順（`false` に戻してから旧版へ）。単一ノード・一斉入れ替えなら既定のままでよい。
- **サーバーを ADR-0012 以前の版にロールバックする場合**（単一ノードでも）: クライアントを再起動する（アプリの再読み込み）か `operationIdDedup: "off"` で作り直す。
  クライアントがメモリに持つ証明は、ID を送った push の成功応答に ID が無いときにしか取り消されないため、それまでに結果不明になった push が旧版へ再送され、
  二重適用し得る（ADR-0012「ADR-0012 以前の版へのロールバック」）。
- 重複排除の拒否（`BadRequest`、`"unknown"`）は同じ ID の並びで送り直しても続く。出口は Entity の follow し直し（commits を捨てる）か、
  `operationIdDedup: "off"` で作り直したクライアント（二重適用を受け入れる）。結果不明のまま残った場合は `resolveUnknown(..., "discard")` でもよい（ADR-0012）。

## Phase 6: LocalState の永続化と再起動後の復帰（ADR-0014。追加のみ）

既存の API・LocalState の形式・action は変わらない。追加した API:

| 追加 | 内容 |
|---|---|
| `toPersistedState(state, { session })` / `restoreLocalState(snapshot)`（`@phenylene/sync-client`） | 版つきのスナップショット（`{ format: 1, state }`）と、検証つきの復元。復元は LocalState 全体（従来どおり redux-persist 等で保存したもの）も読む |
| `createPersistence({ adapter, store, session, throttleMs, onError })` / `PersistenceAdapter` / `createInMemoryPersistenceAdapter` | throttle して保存する。adapter はアプリが用意する（README に例） |
| `createPersistedClient(...)` / `UnreadablePersistedStateError` / `PersistedCommitsDroppedError` | load → 復元 → client → 保存開始。読めない・commit を捨てたスナップショットは既定で reject（上書きしない） |
| `client.resume()` / `resumePendingPushes(client)` / `ClientOptions.resumeOnOnline` | commits のある Entity をすべて push する。`ReduxPhenylClient` にも `resume()` |

LocalState を丸ごと保存して戻している場合の移行:

```ts
// 以前
const store = createLocalStore<TypeMap>(await loadPersistedLocalState());
store.subscribe(() => savePersistedLocalState(store.getState()));
await client.repush();

// 以後（保存済みの LocalState 全体もそのまま読める）
const { client, persistence, report } = await createPersistedClient<TypeMap>({
  transport,
  persistence: { adapter, session: true }, // session を保存するかは明示する（ADR-0014「session」）
});
if (report.status === "repaired") handleRestoreIssues(report); // 捨てた部分（Entity の内容・session id を含み得る）
await client.resume(); // repush と違い、送信中に終わった commit も送る
```

- 復元した状態には前のプロセスの `network.requests`・`error` が残らない（以前は tag が残り、同期状態が「送信中」のままになった）。
  `isOnline` は `true` から始まるので、オフラインなら `offline()` を呼ぶ。
- 再起動後の `resume`（と以前の `repush`）は、重複排除するサーバー（ADR-0012）なら 1 回だけ適用される（ただし ADR-0012 の窓（直近 100 version）の中だけ。窓の外の base からの再送は拒否され、pull の後に push し直すと二重に適用し得る。ADR-0014）。旧サーバーでは、送信中にサーバーが適用していた push は二重に適用し得る（H7。変わらない）。
- Redux: preloaded state に `{ phenyl: restoreLocalState(raw, { session }).state }` を渡す（`report` も確かめる。session を保存しないなら `session: false`）。`phenyl/replace` はマージなので、起動直後以外は `phenyl/reset` の後に使う。
  redux-persist の transform の例は ADR-0014「Redux」。

## Phase 6: 競合の分類と通知（ADR-0015。追加のみ）

ワイヤプロトコル・LocalState の形式・action・`state.error`・outcome は変わらない（新しい action も dispatch しない）。追加した API:

| 追加 | 内容 |
|---|---|
| `changedPaths` / `pathsOverlap` / `overlappingPaths` / `removeOwnOperations` / `classifyRebase`（`@phenylene/sync-core`） | 更新操作の変更パスと重なりの純関数 |
| `client.onSyncEvent(listener)` | 事象（`samePath` / `rebased` / `deleted` / `unauthorized` / `invalid` / `unknown`）を書き込みの直後に受け取る |
| `client.getConflicts(entityName?, id?)` / `subscribeConflicts` / `dismissConflict` | 現在の競合（メモリのみ。永続化しない） |
| `client.keepLocal` / `discardLocal` / `retryPush` | 解決の補助（既存の操作の組み合わせ。アプリが明示的に呼ぶ） |
| `classifySyncFailure` / `summarizeSyncError` / `resolutionsOf`（`@phenylene/sync-client`） | 失敗の分類（outcome の `error` にも使える） |
| `ClientOptions.onSyncListenerError` / `SyncEngineOptions.onSyncListenerError` / `createRedux({ onSyncListenerError })` | listener の例外の報告先（既定は `console.error`） |
| `useConflicts(entityName?, id?)`（`@phenylene/react`、`createPhenylHooks` にも） | 競合の購読 |

`ReduxPhenylClient` も同じメソッドを持つ（middleware の engine の事象を読む）。古い版（4.x、`@phenyl/redux`）の middleware に接続した場合は、
事象が来ず、競合は常に空になる。

- 既存の分岐（`state.error` の述語、`useSyncStatus` の `errorKind`、`*WithOutcome`）はそのまま使える。Entity ごとに理由を出し分けたい画面から
  `useConflicts` に移す。
- `samePath` は通知であって、データは変えない。サーバーの受信順（push は他者の操作の後に適用）がそのまま結果である。

## Phase 6: DevTools（ADR-0016。追加のみ）

ワイヤプロトコル・LocalState・action・`state.error`・outcome・同期のタイミングは変わらない。使わなければ何も変わらない。

| 追加 | 内容 |
|---|---|
| `client.onDevtoolsEvent(listener)` / `client.getDevtoolsSnapshot()`（`PhenylClient`・`ReduxPhenylClient`） | engine の観測事象と、メモリ上の記録（結果不明のブロック・送信中の push・重複排除の証明）の写し |
| `SyncEngine.onDevtoolsEvent` / `getDevtoolsSnapshot` | 同上（engine を直接使う場合） |
| `Persistence.onDevtoolsEvent`（`createPersistence` の戻り値。インターフェースでは任意） | 保存・削除の開始と結果 |
| `@phenylene/devtools`（新パッケージ） | `createSyncRecorder` / `connectReduxDevtools`、`@phenylene/devtools/react` の `usePhenylDevtools`、`@phenylene/devtools/web` の `PhenylDevtoolsPanel` |

- 古い版（4.x、`@phenyl/redux`）の middleware に接続した Redux-backed client では、事象が来ず snapshot は空になる（recorder はそのまま動く）。
- 独自の `Persistence` 実装は変更不要（`onDevtoolsEvent` は任意。無ければ保存の事象を記録しないだけ）。
- Redux DevTools へは読み取り専用で送る（time travel は使えない）。拡張の無い環境では何もしない（本番ビルドでは呼ばないことを勧める）。
- 記録・送信する値はセッション ID を含まず、Entity の本文は `includeData: true` のときだけ含む。

## 小さなバグ修正と公開型の厳格化（D39–D43）

実行時の挙動が変わるのは次のバグ修正。公開型の変更（下記）で、型の緩い利用コードがコンパイルエラーになる場合がある。

| ケース | 旧挙動 | 新挙動 | 利用者への影響 |
|---|---|---|---|
| `switchByRequestMethod`（`@phenylene/utils`）の `notMatch`（D39） | 未知の method で `notMatch(reqData.payload)` | 型（`RequestDataHandlers.notMatch(reqData)`）どおり `notMatch(reqData)` | `notMatch` を実装して payload を読んでいた場合は `reqData.payload` を読む |
| `@phenylene/mongodb` の `delete` で id が空文字・null・undefined（D41） | `where` が無ければ `TypeError`、あれば `where` で削除 | 空文字の id は id として削除（該当が無ければ 0）。id が null / undefined なら何も削除せず 0 | id に空文字や null を入れ、`where` で削除させていた呼び出しは、何も削除しなくなる（`id` キーを付けない） |
| `delete` で `id` と `where` の両方を持つコマンド（D44。memory-db / mongodb） | mongodb: 空文字でない id なら id で 1 件削除、memory-db: `where` で削除 | 両実装とも `id` キーがあれば id による削除（`where` は無視）。`id` キーが無いときだけ `where` で削除 | memory-db で両方を渡していた場合は id による削除になる |
| memory-db の `.` / `[n]` を含む id の `delete`（D44） | パスとして解釈し、その位置の値を消す（`"a.name"` は Entity `a` のフィールド `name` を消していた） | insertOne が保存した位置にあるオブジェクトの `id` が指定した id と一致するときだけ削除 | Entity でない値を id による削除で消すことはなくなる。ただし別 Entity の入れ子オブジェクトが同じ `id` を持つ場合（例: `{id:"a", child:{id:"a.child"}}` に対する `delete({id:"a.child"})`）はそれを消す（以前は無条件に消していた）。`.` を含む id の保存方法自体は未修正 |
| `@phenylene/memory-db` の id による `delete` の件数（D42） | Entity の有無にかかわらず 1 | 削除した件数（無ければ 0）。`DeleteCommandResult.n`（REST の `delete` 応答の `n`）も同じ | mongodb と同じ値になる。memory-db で `n === 1` を前提にしていたテスト等は見直す |

型だけの変更（出力される JavaScript は変わらない）: 公開する宣言の `any` のうち、利用者が値を渡す側のものを `unknown` や具体的な型にした。

- `@phenylene/utils`: `assertValid*` / `assertNonEmptyString` / `assertStringOrNull` の引数が `unknown`（どんな値も従来どおり渡せる）。
- `@phenylene/sync-client`: `ResumeTarget`（`getState(): LocalStateOf<GeneralTypeMap>`、`pushWithOutcome` の `entityName: string`）、`VersionDiffTarget`（`patch(versionDiff: VersionDiff)`、`pull` の `entityName: string`）、`ConflictResolutionTarget`（`follow` の `entity: ResponseEntityOf<TM, EntityNameOf<TM>>`）。`PhenylClient`・`SyncEngine`・`ReduxPhenylClient` は従来どおり渡せる（`modules/react/type-test/client-helper-targets.ts`）。**コンパイルエラーになりうる例**: `ConflictResolutionTarget<TM>` 型の値の `follow` を、Entity の型を満たさない `entity`（例: 必須プロパティの欠けた object）で呼ぶコードは TS2741 になる（以前は `any`）。これらの型の変数から `getState()` の戻り値を `any` として読んでいたコードは型が付く。
- `@phenylene/devtools`: `RecordableClient.getState(): unknown`、`sanitizeState(state: unknown, ...)`、`ReduxDevtoolsConnectionLike.subscribe` の listener の引数が `unknown`。**コンパイルエラーになりうる例**: `RecordableClient` 型の変数から `client.getState().entities` のように読むコードは TS2571（`unknown` のプロパティ参照）になる。読む前に型を付ける（`LocalStateOf<TM>` など）。

## クエリ文字列の非文字列値の拒否（D45。ワイヤの破壊的変更）

`EncodedHttpRequest.qsParams` は文字列値だけを許す型だが、各サーバーは HTTP フレームワークが解析したクエリをそのまま渡していた。
同じキーの繰り返し（`?sessionId=a&sessionId=b`）は express（qs）と Node の querystring で配列に、express の括弧付きキー（`?d[x]=1`）は object になり、
それが `decodeRequest` と `PhenylRestApi` まで届いていた（express は `@ts-expect-error` で型の不一致を黙らせていた）。
5.0.0 では、値が 1 つでも文字列でないクエリを **400 `BadRequest`** で拒否する。エラー本文は他のデコード失敗と同じ形（`{type:"error", payload:{ok:0, at:"server", type:"BadRequest", message, stack}}`、`writeResult` なし）で、何も実行・書き込みしない。
検査は `@phenylene/http-rules` の `toQueryStringParams` に一本化し、`decodeRequest` と `ServerLogic#handleRequest` が呼ぶ。現行の応答はゴールデンテスト（`compatibility.md` §4）で固定している。

| ケース | 旧挙動 | 新挙動 | 利用者への影響 |
|---|---|---|---|
| 繰り返した `sessionId`（express の 2 つの middleware・`@phenylene/http-server`） | 配列のまま `PhenylRestApi` に届き 400（`"RequestData.sessionId must be null or string."`、`writeResult: "notApplied"`） | 400 `BadRequest`（クエリの検査で失敗。`writeResult` なし） | ステータスは同じ。メッセージと `detail` が変わる |
| 繰り返した `d`（同上） | 値が `,` で連結されて `JSON.parse` に失敗し 500 `InternalServer` | 400 `BadRequest` | 500 を前提にした監視・リトライは見直す |
| Phenyl が読まないキーの繰り返し（`?x=1&x=2`。同上） | 無視して通常どおり処理 | 400 `BadRequest` | 独自のクエリパラメータを繰り返して付けている呼び出し（プロキシや計測タグを含む）は 1 つにする |
| express の括弧付きキー（`?d[x]=1`、`?sessionId[a]=1`、Phenyl が読まないキーの `?x[]=1`・`?filter[a]=1` も。繰り返していなくても） | object（`x[]` は配列）が届き、`d` は `JSON.parse` に失敗して 500、`sessionId` は 400（`PhenylRestApi` の検証）。Phenyl が読まないキーは無視して通常どおり 200 など | 400 `BadRequest`（キーが 1 つだけでも） | express の 2 つの middleware で、独自の括弧付きクエリパラメータ（フィルタ・計測タグなど）を付けている呼び出しは失敗するようになる。括弧を使わない名前にするか付けない。`@phenylene/http-server` と `@phenylene/lambda-adapter` では括弧付きキーは入れ子にならず、`"d[x]"` という名前の文字列キーとして従来どおり無視される |
| `@phenylene/lambda-adapter` の繰り返したキー（API Gateway REST API のプロキシ統合） | `queryStringParameters` の**最後の値**だけを黙って使用 | キーごとに `multiValueQueryStringParameters` に値があればそこから取り（無い・null・空なら `queryStringParameters` の値）、繰り返しは 400 `BadRequest` | このアダプタが読むのはペイロード形式 1.0（REST API、または `payloadFormatVersion` 1.0 の HTTP API）のイベント。形式 2.0 は `httpMethod` / `path` を持たず、繰り返したキーを `,` で連結した 1 つの文字列にする（`multiValueQueryStringParameters` が無い）ため、従来どおり扱えない |
| `ServerLogic` 経由の `/api/` 以外のパス（`createPhenylMiddleware` の `/explorer`、`customRequestHandler`） | 配列・object が `customRequestHandler` に届く | 同じ 400 `BadRequest` の JSON 応答。`customRequestHandler` は呼ばれない | `customRequestHandler` が受け取る `qsParams` は型どおり文字列値だけになる |

`PhenylHttpClient` が送るクエリは `d` の 1 キーだけなので、`PhenylHttpClient`・`@phenylene/redux`・`@phenylene/sync-client` は影響を受けない。

型の変更:

- `@phenylene/http-rules`: `toQueryStringParams(qsParams: unknown): QueryStringParams | undefined`（文字列でない値で BadRequest の `ServerError` を投げる）と `UncheckedHttpRequest`（`qsParams: unknown` の `EncodedHttpRequest`）を追加。`ServerLogic#handleRequest` の引数は `UncheckedHttpRequest`（`EncodedHttpRequest` はそのまま渡せる）。**コンパイルエラーになりうる例**: `Parameters<ServerLogic["handleRequest"]>[0]` 型の値を `EncodedHttpRequest` に代入するコードは、`qsParams` が `unknown` になったため TS2322 になる。`handleRequest` は受け取った request object を書き換えなくなった（以前は API リクエストの `path` を `modifyPath` 後の値で上書きしていた）。`customRequestHandler` は受け取った request の浅い複製（`qsParams` は検査済み、`headers` などは同じ object）を受け取る。
- `@phenylene/lambda-adapter`: `LambdaEvent.queryStringParameters` が `QueryStringParams | null`（API Gateway はクエリが無いと `null` を送る）、`multiValueQueryStringParameters?: { [key: string]: string[] } | null` を追加。**コンパイルエラーになりうる例**: `event.queryStringParameters.d` を null 検査なしで読むコードは TS18047 になる。

## パスワードの暗号化の修正（D46–D48。セキュリティ修正）

`StandardUserDefinition`（`@phenylene/standards`）はリクエストのパスワード（`passwordPropName` の位置の値）を暗号化して保存し、応答から除去する。
次の経路で**平文のパスワードが保存される**、または応答・配信に含まれることがあった。

- `.` や `[n]` を含む（入れ子の）`passwordPropName`（例: `"auth.password"`）では、暗号化した値が `.` をエスケープした別のキーに書かれ、平文がそのパスに残った（D46）。
- `push` の operation は暗号化されなかった。既定の `"password"` でも平文が Entity と変更履歴（`_PhenylMeta.versions`）に保存され、`pull` の応答で返った（D47）。
- `updateMulti` の VersionDiff は暗号化前の operation を購読者に配信していた（D47）。
- memory-db と MongoDB で解釈の異なるキー（`".password"` など）や、`$set` 以外の演算子でパスワードを書けた（D48）。

修正後は、パスワードを書けるのは `$set`（と object を渡す `$append`、演算子の無い operation）で、パスワードのパスかその親のパスをキーにした場合だけになる。それ以外の書き方は **400 `BadRequest`** で拒否し、何も書き込まない。

| ケース | 旧挙動 | 新挙動 |
|---|---|---|
| insert（`insertOne` / `insertAndGet` / `insertMulti` / `insertAndGetMulti`）の `{auth: {password: "..."}}`（`passwordPropName: "auth.password"`） | 平文が `auth.password` に残り、ハッシュが `"auth.password"` という名前のトップレベルのキーに保存される | `auth.password` の値がハッシュに置き換わる。新しいキーは作らない |
| update の `$set: {"auth.password": "..."}` | 暗号化されず平文で保存 | 暗号化して保存 |
| update の `$set: {auth: {password: "..."}}`（親の object。object を渡す `$append` も同じ） | operation に `"auth.password"` キーが追加される（memory-db では結果的にハッシュが保存されるが、MongoDB では `Updating the path 'auth.password' would create a conflict at 'auth'` で失敗する） | `auth` の値の中の `password` を暗号化 |
| エスケープした名前（`"auth\\.password"`、名前に `.` を含むプロパティ） | 平文が `"auth.password"` プロパティに残り、ハッシュは `"auth."` というキーの下に保存される | `"auth.password"` プロパティの値がハッシュに置き換わる |
| 配列を含むパス（`"accounts[0].password"`） | 配列 `accounts` が object に変わり、平文も残る | 配列のまま、その要素の値を置き換える |
| ログイン | パスの値（平文）とハッシュを比較するため失敗する | パスの値（ハッシュ）と比較する。`credentials` は従来どおり `passwordPropName` の文字列をキーにする（`{email, "auth.password": "..."}`） |
| 応答からの除去 | パスの値（平文）は除去されるが、追加されたキーのハッシュは応答に含まれる | パスの値（ハッシュ）を除去する |
| 演算子の無い update operation（`{password: "..."}`。sp2 は `$set` の operand として適用する。**既定の `"password"` を含む**） | 暗号化されず平文で保存 | `$set` と同じく暗号化 |
| 演算子の無い update operation で、パスワードのパスでないキーの下にある値（`{x: {password: "..."}}`。保存されるのは `x.password`） | `x.password` を暗号化していた（パスワードではない値） | 暗号化しない（そのまま保存） |
| `push` の operation（**既定の `"password"` を含む**） | 暗号化されず平文で保存。変更履歴にも平文で記録され、`pull` で返る | update と同じく暗号化してから適用・記録する。拒否される operation を含む push は全体を拒否（何も適用しない） |
| `pull` の応答と、古い versionId からの `push` の応答の `operations` | パスワードを設定した operation がハッシュ（修正前の記録では平文）を含んだまま返る | Entity と同じくパスワードを除いて返す（`$set: {password}` は `$set: {}` になる） |
| ユーザー Entity の `updateMulti` の VersionDiff（`versionDiffPublisher`） | リクエストの operation（暗号化前の平文）を含めて配信 | operation を含めずに配信（push / updateById の VersionDiff と同じ。購読側は必要なら pull する） |
| memory-db と MongoDB で解釈が異なるキー（`".password"`、`".auth.password"`、`"auth..password"`、`"password."`、位置指定の `"accounts.$[].password"`、`$append: {a: {"b.c": ...}}`（`"a.b.c"` に対して）など） | memory-db ではパスワードでない位置、MongoDB ではパスワードの位置に平文で保存されうる | 400 `BadRequest` |
| パスワードの位置（またはその親）への `$set` 以外の書き込み: `$inc` / `$min` / `$max` / `$mul` / `$bit` / `$currentDate` / `$push` / `$addToSet`、object でない値の `$append`、パスワードの下への `$set`（`"password.x"`） | 値を暗号化して演算子に渡していた（`$inc` は `"Henc(1)"` のような値を保存）、またはそのまま適用 | 400 `BadRequest` |
| パスワードの親の配列への `$pull` / `$pullAll` / `$pop`（`accounts[0].password` に対する `$pop: {accounts: -1}` など） | 適用され、別の要素（暗号化されていない値）がパスワードの位置にずれる | 400 `BadRequest` |
| MongoDB で添字に読まれる先頭に 0 の付いた名前（`accounts[0].password` に対する `$set: {"accounts.00.password": ...}`、`$set: {"accounts.00": {password: ...}}`） | MongoDB では要素 0 に平文で保存される | 400 `BadRequest`（memory-db では添字でないため、解釈が食い違う） |
| パスワードの下を指す `$unset`（`"password."`、`"password[0]"`、`"accounts.0.password."`） | memory-db ではハッシュが文字ごとの object に、配列が object に変わる | 400 `BadRequest` |
| パスワードの位置（またはその親）からの・への `$rename` | 新しい名前を暗号化していた（`{$rename: {password: "x"}}` はハッシュを `x` のハッシュという名前のフィールドに移す）。`{$rename: {tmp: "password"}}` は暗号化していない値をパスワードの位置に移す | 400 `BadRequest`（名前は暗号化しない） |

`$unset` はパスワードかその親を指す場合は従来どおり適用する（パスワードの下を指すものは上表のとおり拒否）。パスワード自身への `$pull` / `$pullAll` / `$pop` もそのまま適用する（値は暗号化しない）。

**拒否されるリクエストの扱い**: 400 `BadRequest`（`writeResult: "notApplied"`）。メッセージは、パスワードは `$set` でパスかその親のパスをキーにして設定するよう案内する。パスワードの変更は、パスワードだけを `$set` する update（または push）として送る。
`@phenylene/redux` で拒否される operation を `commitAndPush` すると、commit はローカルに残り、その Entity の以後の push は毎回その commit から送られて失敗し続ける（`state.error` に BadRequest）。Entity を（サーバーの値で）`follow` し直すと commit は破棄される。`pushAndCommit` は push が成功したときだけ commit するため、拒否された operation は残らない（`redux/test/integration/password-push.test.ts`）。パスワードの変更には、上記の形の operation を使う。

**同期への影響**（push の暗号化と応答の operation からの除去）:

- push の暗号化はサーバー側で、適用・変更履歴への記録の前に行う。クライアントは自分が commit した operation（平文）をローカルの Entity に適用したまま持つ（サーバーからは返らない）。これは updateById で平文を送る場合と同じ。versionId・`appliedOperationIds` / `duplicateOperationIds`・`writeResult` は変わらない。
- `operationIds` 付きの push の再送は、同じ operation に暗号化されるため重複として扱われる（暗号化関数は決定的である必要がある。ログインが暗号化した値の一致で照合するため、これは従来からの前提）。
- 更新の前後をまたぐ再送: 更新前のサーバーが平文のまま記録した push を、更新後のサーバーに再送すると、記録された operation（平文）と再送された operation（暗号化後）が一致しない。`planDeduplicatedPush` は「the operation id ... was applied with another operation」で拒否する（BadRequest、`writeResult: "unknown"`。二重には適用しない。コードの読解による）。
- 他のクライアントの push・pull で受け取る operation にはパスワードが含まれないため、そのクライアントの Entity にはパスワードが無い（Entity の応答と同じ）。`modules/redux/test/integration/password-push.test.ts` で、2 つのクライアントが versionId とパスワード以外の全フィールドで一致し続けることを確認している。

### 既存データの確認と修復

修正前に書き込まれた Entity には、次のものが残っている可能性がある。

- 入れ子の `passwordPropName` では、パスの位置（例: `auth.password`）にある**平文のパスワード**と、パスの文字列をそのまま名前にしたトップレベルのキー（例: `"auth.password"`）にあるハッシュ。エスケープした名前では `"auth."` のような別のキーの下にある。配列を含むパスでは、配列から object に変わったフィールド。
- `passwordPropName` にかかわらず、`push` や演算子の無い update operation でパスワードを設定した Entity では、パスの位置の平文（ハッシュとの区別は値だけではできない）。

修正後のコードはパスの位置だけを読み書きするため、これらは自動では直らない（ログインは平文との比較になり失敗し、追加されたキーのハッシュは応答に含まれ続ける）。

入れ子の `passwordPropName` の Entity は、アプリケーションと同じ暗号化関数（`encrypt`。既定は power-crypt）を使うスクリプトで修復できる。
MongoDB では `.` を含むフィールド名は `$set` / `$unset` のドット記法で指定できないため、集約パイプラインによる更新（`$getField` / `$unsetField`、MongoDB 5.0 以降）を使う。
次の例（Node.js の MongoDB ドライバ、`passwordPropName` が `"auth.password"` の場合）は、MongoDB 8.3 で動作を確認した。実行前にバックアップを取り、対象を確認する。

```js
const passwordPropName = "auth.password";
const path = ["auth", "password"];
const removeFlatKey = {
  $replaceWith: { $unsetField: { field: passwordPropName, input: "$$ROOT" } },
};
// The records that have the flat key "auth.password".
const withFlatKey = {
  $expr: { $ne: [{ $type: { $getField: passwordPropName } }, "missing"] },
};
for await (const doc of collection.find(withFlatKey)) {
  const hash = doc[passwordPropName];
  const atPath = path.reduce((v, name) => (v == null ? undefined : v[name]), doc);
  const update =
    // Both exist, and the value at the path is the password of the hash
    // (or the hash itself): keep the hash at the path.
    atPath !== undefined && (atPath === hash || encrypt(atPath) === hash)
      ? [{ $set: { [passwordPropName]: { $literal: hash } } }, removeFlatKey]
      : // Anything else: remove both, and have the password set again.
        [{ $unset: passwordPropName }, removeFlatKey];
  await collection.updateOne({ _id: doc._id }, update);
}
```

パイプラインの `$set` / `$unset` の `"auth.password"` は入れ子のパス（`auth` の中の `password`）、`$getField` / `$unsetField` の `"auth.password"` は名前に `.` を含むトップレベルのフィールドを指す。`$literal` は、ハッシュが `$` で始まる場合にフィールド参照と解釈されないため。

注意:

- **ハッシュの後でパスワードが変わった Entity**: 修正前の `$set: {"auth.password": ...}` などでパスワードを変更すると、パスの位置には新しいパスワードの平文が保存され、トップレベルのキーには古いパスワードのハッシュが残る。この場合、パスの値は古いハッシュと一致しないため、上の例は両方を削除する（古いパスワードを復活させない）。パスの値を新しいパスワードとして暗号化してよいかは値だけでは判断できない（ハッシュかもしれない）ため、パスワードの再設定を求める。
- **トップレベルのキーだけがある Entity**（パスの値が削除されたもの）: ハッシュをパスに戻すと、削除されたパスワードが復活する。上の例はキーを削除するだけで、パスワードは無いまま（再設定が要る）。
- **パスの値だけがある Entity**（push・演算子の無い operation で平文が保存されたもの。既定の `"password"` を含む）は、上の例の対象にならない。変更履歴（`_PhenylMeta.versions` の `op`）にパスワードを設定した operation が残っていれば、それで対象を特定できる（履歴は直近 100 件まで）。平文と判別できない値は、パスワードの再設定を求める。
- 変更履歴（`_PhenylMeta.versions` の `op`）、バックアップ、ログ、レプリカ、VersionDiff の配信先にも平文が残っている可能性があるため、運用上の方針に従って扱う。変更履歴を消すと、それより前の versionId から同期するクライアントは Entity 全体を取得し直す。

利用者に影響を説明する必要があるかどうかは、各運用者の判断による。

### 変わらないもの・制限

- エスケープした `.` を含む名前は MongoDB では使えない（sp2 の `convertToDotNotationString` がエスケープを戻さないため、ログインの `where` は insert した位置と一致しない）。
- insert の値に、パスの文字列を名前にしたキー（`{"auth.password": "..."}`）を送った場合、それはパスワードの位置ではないため暗号化も除去もされない（通常のフィールドとして保存される）。
- 暗号化関数は決定的でなければならない（ログインと push の重複排除の前提）。
- パスワードの値の型は検査しない。文字列でない truthy な値（数値・配列・object）は従来どおり `encrypt` に渡す（既定の power-crypt はハッシュ化する）。空文字・`0`・`null` などの falsy な値は暗号化せずにそのまま保存する。文字列だけを受け付けたい場合は、Definition の `validate` で検査する。

## 将来の移行（構想）

- Phase 3: `createRedux`（= `createPhenylRedux`）は維持したまま内部を sync engine に置き換える。
- Phase 3–4: Redux store を状態保持先にしたまま、新しい React Hooks を併用できるようにする（✅ Hooks は Phase 4、Redux-backed client は Phase 3。上記「Redux からの段階的移行」）。
  画面単位で `connect` / `useSelector` から `useEntity` へ移行し、最後に Redux を外す。
- Phase 6: ✅ Operation ID を含む新プロトコル（上記「Phase 6」、ADR-0012）。サーバー・クライアントの双方が対応した時点で有効になる（optional フィールド）。
