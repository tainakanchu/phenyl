# ADR-0013: MongoDB Node.js ドライバを 4.17 から 7.10 へ段階的に上げる

- Status: Accepted
- Date: 2026-12-18

## Context

- `@phenyl/mongodb` は `mongodb ^4.0.0`（lock: 4.17.2）と `bson ^4.4.0` に依存していた。
- MongoDB サーバーのメジャーバージョンには EOL があり、Atlas では EOL に合わせてクラスタのアップグレードが必要になる。4.17 のドライバのままでは 8.0 に上げられない。
  Atlas のサポート終了日（MongoDB の lifecycle ページ）: 6.0 は 2025-07-31（終了済み）、7.0 は 2027-08-31、8.0 は 2029-10-31。
- Atlas のメジャーアップグレードは 1 メジャーずつ（6.0 → 7.0 → 8.0。スキップ不可。Atlas のドキュメント「Upgrade Major MongoDB Version for a Cluster」）。
- ドライバとサーバーの互換表（MongoDB Node.js Driver ドキュメントの Compatibility。2026-12-18 に取得）。✓ = 全機能対応、⊛ = 動作するが新機能の一部は未対応、– = 未検証:

  | ドライバ | 9.0 | 8.0 | 7.0 | 6.0 | 5.0 | 4.4 | 4.2 |
  |---|---|---|---|---|---|---|---|
  | 7.6 – 7.10 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | – |
  | 7.3 – 7.5 | ⊛ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
  | 6.9 – 7.2 | – | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
  | 5.7 – 6.8 | – | ⊛ | ✓ | ✓ | ✓ | ✓ | ✓ |
  | 4.8 – 4.17 | – | – | ⊛ | ✓ | ✓ | ✓ | ✓ |

  つまり 4.17 は 7.0 に部分対応、8.0 は未検証。**8.0 に正式対応するのはドライバ 6.9 以上**。
- ドライバ 7.x は Node.js `>=20.19.0`（6.x は `>=16.20.1`）を要求する。Phenyl の公開パッケージは `engines.node >=20`（ADR-0006）。
- テストは Nix flake の mongodb-ce 8.3.17（nixpkgs 26.11 の最新系列）だけで動いており、Atlas が動かす 7.0 / 8.0 では確認していなかった。

## Decision

ドライバを **メジャーごとに 1 コミット**で上げ、各段階で 6.0 / 7.0 / 8.0 / 8.3 の実サーバーに対してテストする。利用者はどの段階でも止められる。最終的に **mongodb 7.10.1（bson 7.4.0）** とする。

| 段階 | 内容 | コミット |
|---|---|---|
| 0 | flake に MongoDB 7.0.50 / 8.0.40 の dev shell（`.#mongodb-7_0` / `.#mongodb-8_0`。nixpkgs の mongodb-ce を公式バイナリで上書き）、`.#mongodb-8_3`（= 既定）。ドライバ・サーバーに依存する挙動の特性テスト `test/driver-contract.test.ts`（id の往復、件数、NotFound と filter 不一致の区別、重複キー 11000、`$slice`、change stream、起動中の mongod が dev shell のものかの確認） | `103d318` |
| 1 | 4.17.2 → **5.9.2**。`bson` への直接依存と `@types/mongodb`（空の stub）を削除し、`ObjectId` は `mongodb` から import（ドライバと別の bson を持たない）。`MongoDbConnection#collection` の型を `Collection<PhenylMongoDocument>`（`_id?: string \| ObjectId`）に | `e0db458` |
| 2 | → **6.22.0**（8.0 に正式対応する最小の段階）。sp2 の更新操作を `UpdateFilter` へ cast | `1cb8a8d` |
| 3 | → **7.10.1**。`@phenyl/mongodb` の `engines.node` を `>=20.19.0` に（他パッケージは `>=20` のまま） | `006c238` |
| 4 | CI の mongodb ジョブを MongoDB 系列の matrix に（Nix store のキャッシュは系列ごと）。CONTRIBUTING に系列ごとの実行方法 | `8b87a84` |
| – | MongoDB 6.0.30 の dev shell（Linux のみ。macOS arm64 版が無い）と CI ジョブ。移行中にクラスタが 6.0 のままの可能性があるため | `8d1ab66` |

テスト結果（`@phenyl/mongodb` 全 51 件。6.0 は段階 1–3 の後に各コミットを worktree で再実行）:

| ドライバ | 6.0.30 | 7.0.50 | 8.0.40 | 8.3.17 | 公式の 8.0 対応 |
|---|---|---|---|---|---|
| 4.17.2 | 51/51 | 51/51 | 51/51 | 51/51 | 未検証（–） |
| 5.9.2 | 51/51 | 51/51 | 51/51 | 51/51 | 部分（⊛） |
| 6.22.0 | 51/51 | 51/51 | 51/51 | 51/51 | ✓ |
| 7.10.1 | 51/51 | 51/51 | 51/51 | 51/51 | ✓（9.0 も ✓） |

上表は各段階のコミット時点の記録（当時 51 件）。その後 id の sort 修正と契約テストの追加で 65 件になり、7.10.1 で 6.0 / 7.0 / 8.0 / 8.3 のすべてで 65/65 を確認済み（接続オプションの契約テストは 7.10 の挙動に固定しているため、それ以前の段階のコミットでは失敗する）。

4.17 が 8.0 / 8.3 でテストに通るのは「Phenyl が使う範囲では動いた」であって、サポートされた組み合わせではない。

### 各メジャーの変更で確認したこと

- 5.0: コールバック API・`Collection.insert/update/remove` などの削除。Phenyl は Promise API と `insertOne` / `updateOne` 等しか使わないため影響なし。フィルタの型がコレクションのスキーマで付くようになり（`_id` の既定は ObjectId）、型だけ修正した。
- 6.0: `findOneAndX` の戻り値（`includeResultMetadata` 既定 false）。Phenyl は `updateOne` + `find` で実装しており影響なし。
  **5.x で非推奨だった接続オプション（`keepAlive`、`sslValidate`、`sslCA` などの `ssl*`）が削除され、渡すと `connect()` が `MongoParseError` で reject する**（無視されるのではない。下の「接続オプションの各段階の挙動」）。接続文字列の解釈も厳しくなった（真偽値は `true` / `false` のみ、オプションの重複は不可）。
  **bson 6 で ObjectId が列挙可能な自身のプロパティ（`buffer`）を持つため、sp2 の `normalizeQueryCondition` が ObjectId の id を `{ $eq: ObjectId }` で包むようになった**（以前は素のまま）。一致する文書は同じ。単体テストの期待値を更新し、ObjectId と文字列 id の混在する `$in` 検索を特性テストに追加した。
- 7.0: Node.js `>=20.19.0`、MONGODB-AWS 認証は `@aws-sdk/credential-providers` が必須で URI 等の明示的な認証情報は不可、`getMore` の既定 `batchSize` 廃止、`useNewUrlParser` / `useUnifiedTopology` の削除（6.22 では警告だけだったが、**7.10 では `connect()` が `MongoParseError` で reject する**）。Phenyl のコードは変更不要。
- push のロック（filter 付き `updateAndGet`）、NotFound と filter 不一致（BadRequest）の区別、write の件数、`_PhenylMeta.versions` の `$push` + `$slice`、重複キーのエラーコードはすべての段階・系列で特性テストが同じ結果。

### 接続オプションの各段階の挙動（実測）

削除・非推奨のオプションを `connect(url, dbName, options)` の `options` または接続文字列に渡したときの挙動。
各ドライバ（4.17.2 / 5.9.2 / 6.22.0 / 7.10.1）を別ディレクトリに入れ、MongoDB 8.0.40 に対して `new MongoClient(...)` + `connect()` + `ping` を実行して確認した（2026-12-18）。
「例外」は `MongoClient` の生成時に投げられ、Phenyl の `connect()` は reject する（アプリは起動時に失敗する）。
型（`MongoClientOptions`）: `keepAlive` / `sslValidate` / `ssl*` は 5.9 まであり 6.x で無くなる。`useNewUrlParser` / `useUnifiedTopology` は 4.17 から型に無い。いずれも JS、`as any`、オブジェクトリテラルでない変数で渡すと型エラーにならない。接続文字列は型で検査されない。

| オプション | 4.17 | 5.9 | 6.22 | 7.10 |
|---|---|---|---|---|
| `keepAlive`（options / URL） | 受理 | 警告 | **例外** `MongoParseError` | **例外** |
| `sslValidate`（options / URL） | 受理 | 警告 | **例外** | **例外** |
| `sslCA` / `sslCert` / `sslKey` / `sslCRL`（options） | 受理（ファイルを読む） | 警告 | **例外** | **例外** |
| `sslPass`（options） | 警告 | 警告 | **例外** | **例外** |
| `useNewUrlParser` / `useUnifiedTopology`（options / URL） | 受理 | 受理 | 警告 | **例外** |
| `keepAliveInitialDelay`（options） | 受理 | 警告 | 受理 | 受理 |
| `keepAliveInitialDelay`（URL） | 受理 | 警告 | **接続失敗**（server selection timeout まで待ってから `MongoServerSelectionError`: `"options.keepAliveInitialDelay" property must be of type number`） | 同左 |
| URL の真偽値 `retryWrites=1` / `yes` など | 警告（true として受理） | 警告 | **例外** `MongoParseError`（`true` / `false` のみ） | **例外** |
| URL の真偽値 `retryWrites=TRUE`（大文字） | 受理 | 受理 | **例外** | **例外** |
| URL のオプションの重複 `w=majority&w=1`、`retryWrites=true&retryWrites=false`、`appName=a&appName=b` | 最初の値を採用 | 同左 | **例外** `MongoInvalidArgumentError`（`cannot appear more than once`） | **例外** |
| `ssl: false`、`tlsInsecure: false`（options）、`tls=false`、`retryWrites=true&w=majority`（URL） | 受理 | 受理 | 受理 | 受理 |

「警告」は `process.emitWarning`（DeprecationWarning）を出して動作する。
7.10 で例外になるもの（`keepAlive`、`sslValidate`、`ssl*`、`useNewUrlParser`、`useUnifiedTopology`、真偽値、重複）は特性テスト `test/driver-contract.test.ts` で固定している。

**利用者は、ドライバを上げる前に `connect()` / `MongoClient` に渡しているオプションと、環境変数・シークレットにある接続文字列を確認する**。例:

```sh
grep -rnE "keepAlive|sslValidate|ssl(CA|Cert|Key|Pass|CRL)|useNewUrlParser|useUnifiedTopology" src/ config/
# 接続文字列（本番・staging の値も）: オプションを 1 行ずつに分けて確認する
URL="$MONGODB_URL"
OPTS=$(printf '%s' "${URL#*\?}" | tr '&' '\n')
# 1) 削除されたオプション（大文字小文字を問わない）
printf '%s\n' "$OPTS" | grep -inE '^(keepAlive|keepAliveInitialDelay|sslValidate|useNewUrlParser|useUnifiedTopology)='
# 2) 真偽値が小文字の true / false 以外（True, TRUE, 1, -1, yes, Y など。6.22 以降で例外）
printf '%s\n' "$OPTS" | grep -iE '=(true|false|-?1|0|[yntf]|yes|no)$' | grep -vE '=(true|false)$'
# 3) 同じオプションの重複（6.22 以降で例外。キーは大文字小文字を区別しない。readPreferenceTags の繰り返しは正当なので除外）
printf '%s\n' "$OPTS" | cut -d= -f1 | tr 'A-Z' 'a-z' | grep -v '^readpreferencetags$' | sort | uniq -d
```

（2) の `=1` / `=0` は `w=1` などの数値オプションにも当たるので、当たった行は目で確認する。Atlas 既定の `?retryWrites=true&w=majority&appName=...` はどれにも当たらない。）

置き換え: `keepAlive` は削除（常に有効）、`sslValidate: false` → `tlsAllowInvalidCertificates: true`、`sslCA` → `tlsCAFile`、`sslCert` / `sslKey` → `tlsCertificateKeyFile`、`sslPass` → `tlsCertificateKeyFilePassword`、`sslCRL` → `tlsCRLFile`、`useNewUrlParser` / `useUnifiedTopology` は削除（4.0 から効果なし）、`keepAliveInitialDelay` は URL ではなく options に（数値で）渡す。

### Atlas の更新手順（推奨）

0. 現在の Atlas のバージョンを確認する（Atlas UI のクラスタカードの「Version」、または `mongosh` で `db.version()`）。期限の対象バージョン（EOL を迎える側）は Atlas からの通知メールまたは lifecycles ページで確認する（6.0 は 2025-07-31、7.0 は 2027-08-31 に EOL）。
1. **ドライバを先に上げてデプロイする**（少なくとも段階 2 = 6.9 以上。推奨は段階 3 = 7.10）。7.10 は 6.0 / 7.0 / 8.0 のすべてに対応するため、Atlas のアップグレード前後で同じデプロイのまま動く。
2. その後で Atlas を 1 メジャーずつ上げる（6.0 なら 7.0 → 8.0、7.0 なら 8.0）。各段階の前に Atlas の staging クラスタで確認する。
3. **ドライバ 6.9 未満のまま Atlas を 8.0 に上げない**（8.0 は未検証または部分対応）。

## Consequences

- `@phenyl/mongodb` は `connect()` の `MongoClientOptions`、`MongoDbConnection#collection` の `Collection`、`watch()` の `ChangeStream` でドライバの型を公開している。ドライバのメジャー更新は利用者にとって型の破壊的変更になる（`migration.md`）。`@phenyl/mongodb` 自体のメジャーバージョンを上げるかはリリース時に判断する。
- `@phenyl/mongodb` だけ `engines.node >=20.19.0`。
- `bson` を直接は持たない。利用者が `bson` パッケージの `ObjectId` を渡す場合は、ドライバと同じメジャー（7.x）であること。
- CI は MongoDB 6.0 / 7.0 / 8.0 / 8.3 の 4 ジョブ。6.0 は Atlas で終了済みのため、利用者のクラスタが 7.0 以上になったら外してよい。ジョブ名が変わったため、branch protection の必須チェックに旧名 `test (@phenyl/mongodb, Nix)` があれば更新が必要。
- 系列のパッチ更新は `flake.nix` の `mongodbSeries` の version と hash を `https://downloads.mongodb.org/full.json` の値で書き換える（CONTRIBUTING）。aarch64-linux / aarch64-darwin のハッシュは公式の sha256 を変換したもので、このリポジトリの CI（x86_64-linux）ではビルドしていない。
