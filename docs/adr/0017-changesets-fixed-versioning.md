# ADR-0017: バージョン管理と公開を lerna-lite から Changesets に移し、全パッケージを固定バージョンにする

- Status: Accepted
- Date: 2026-12-19
- Related: ADR-0005（ツールチェーン刷新の分離。項目 5「Changesets」）、ADR-0006（pnpm workspace）

> 注記（2026-12-21）: パッケージは 5.0.0 から `@phenylene` スコープで公開する（ADR-0019）。本文の `@phenyl/*` は当時の名前で、現在の `fixed` グループは `["@phenylene/*"]`、`@phenyl/client` は `@phenylene/sync-client`。公開の権限は npm の org `phenylene`（`docs/release.md`）。

## Context

- バージョン付けと公開は lerna-lite（`lerna publish`）で行っていた。`lerna.json` は fixed mode（`"version": "4.2.0"`）で、
  公開するときは変更のあったパッケージだけが共通のバージョンに上がる。そのため現在の各パッケージのバージョンは
  4.2.0（18 個）と 4.1.0（`interfaces` / `utils` / `rest-api`）に分かれている。
- 次のリリースはメジャー（`migration.md`: ES2022 出力と native class、`engines.node >=20`、insertOne / insertMulti の 201（D35）、
  `@phenyl/mongodb` のドライバ 7 など）。変更点は `migration.md` にまとまっているが、パッケージごとのリリースノート（CHANGELOG）は無い。
- `@phenyl/client` / `@phenyl/sync-core` / `@phenyl/react` / `@phenyl/devtools` は未公開（npm に存在しない）。`package.json` の
  バージョンはリポジトリ内で 4.2.0 に揃えてあり、`private` ではなく `publishConfig.access: public` を持つ。`@phenyl/redux` は公開済み（4.2.0）。
  `@phenyl/redux` は `@phenyl/client` に依存し、`@phenyl/react` / `@phenyl/devtools` は `@phenyl/client` を経由して同じ同期 engine を使う。
- 内部依存はすべて `workspace:^`。公開時に実際のバージョン範囲に置き換える必要がある（`pnpm publish` が置き換える）。
- 内部パッケージ間の `peerDependencies` は無い（`react` などの外部パッケージのみ）。
- lerna-lite は `@npmcli/arborist` / `pacote` / `node-gyp` を通じて脆弱な `tar` / `glob` / `minimatch` を持ち込み、
  `pnpm-workspace.yaml` の `overrides` で抑えていた。また、ルートの `publish` スクリプトが `lerna publish` だったため、
  lerna がルートの `publish` lifecycle を実行すると再帰する構成だった。

## Decision

### Changesets を使う

`@changesets/cli` 3 系を使う。変更を入れる PR が `.changeset/*.md`（対象パッケージ・bump の種類・利用者向けの説明）を加え、
リリース時に `changeset version` が `package.json` のバージョンと各パッケージの `CHANGELOG.md` を更新し、`changeset publish` が
未公開のバージョンを公開する。リリースノートが変更と同じ PR でレビューされ、パッケージごとの CHANGELOG が残る。

### 全パッケージを一つの `fixed` グループにする

`.changeset/config.json` の `fixed: [["@phenyl/*"]]`。グループ内のどれか一つでも bump されると、グループの全パッケージが同じ
バージョンで公開される（変更の無いパッケージも上がる）。

- **既存のパッケージ**: lerna の fixed mode と同じ「全パッケージで一つのバージョン」を保つ。利用者は `@phenyl/*` を同じバージョンで
  揃えればよい、という従来の前提を変えない。lerna と違い、変更の無いパッケージも上がるので、4.1.0 / 4.2.0 のずれは次のリリースで解消する。
- **新しいパッケージ**（`client` / `sync-core` / `react` / `devtools`）も同じグループに入れる。`@phenyl/redux` と `@phenyl/react` が
  同じ `@phenyl/client` の engine を共有し、`migration.md` も「同じリリースで公開する」ことを前提にしている。別のバージョン系列にすると、
  どの `@phenyl/client` とどの `@phenyl/redux` が組み合わせ可能かを利用者が表で調べる必要が出る。最初の公開は、既存パッケージと同じ
  **5.0.0**（4.2.0 からのメジャー）になる。0.x や 1.0.0 から始める案は、上の組み合わせの問題があるので採らない。
- **独立バージョン（independent）を採らない理由**: パッケージ間の依存が密（`interfaces` / `utils` にほぼ全パッケージが依存）で、
  一つの修正が複数パッケージにまたがることが多い。independent にすると `updateInternalDependencies` による連鎖 bump で
  パッケージごとのバージョンがばらばらになり、組み合わせの確認がかえって難しくなる。
- **`linked` を採らない理由**: `linked` は変更のあったパッケージだけを上げる（lerna の fixed mode に近い）が、上げなかったパッケージは
  古いバージョンのまま残るため、「同じバージョンで揃える」ことを保証しない。

固定グループの代償: 一つのパッケージの patch でも全パッケージが公開される（npm 上のバージョン数が増え、利用者の更新通知も全パッケージに出る）。
また、どれか一つに major を付けると全パッケージが major になる。現状のリリース頻度では問題にならないと判断した。

### そのほかの設定

| 設定 | 値 | 理由 |
|---|---|---|
| `baseBranch` | `phenylene-master` | 開発ブランチ。`changeset status` / `changeset add` が変更を検出する基準 |
| `changedFilePatterns` | `src/**`, `*.js`, `*.d.ts` | 「変更のあったパッケージ」をパッケージの公開されるソース（`src/` と直下の shim）の変更に限る。テスト・README・`package.json` だけの変更では changeset を求めない（Renovate の devDependencies 更新など。利用者に影響する依存の変更は手で changeset を書く） |
| `access` | `public` | スコープ付きパッケージの既定は restricted。各 `package.json` の `publishConfig.access: public` とも一致 |
| `updateInternalDependencies` | `patch` | 依存先が patch で上がっても依存元の範囲を更新する（既定値。fixed グループ内では常に全体が同じバージョンになる） |
| `privatePackages` | `{ version: false, tag: false }` | `@phenyl/react-react18-tests`（`private`、テスト専用）は `@phenyl/*` に一致するが、バージョンを付けず tag も作らない |
| `changelog` | `@changesets/cli/changelog` | 組み込みの生成器。GitHub API・トークンが不要 |
| `commit` | `false` | `changeset version` の結果は人が確認してからコミットする |

`modules/api-explorer-client` は `pnpm-workspace.yaml` で workspace から除外しているので、Changesets の対象にもならない
（公開済みの 4.2.0 のまま。`@phenyl/api-explorer` はそれに依存し続ける）。

### `workspace:^` の置き換え

`changeset publish` は package manager を検出し、pnpm では各パッケージで `pnpm publish` を実行する。`pnpm publish`（と `pnpm pack`）は
`workspace:^` を公開するバージョンの `^x.y.z` に置き換える。`changeset version` は `workspace:^` をそのまま残す。

### スクリプト

- `pnpm changeset`: changeset を追加する。
- `pnpm version-packages`: `changeset version` の後に `pnpm install --lockfile-only`（lockfile のバージョンを合わせる）。
- `pnpm release`: `scripts/check-release.mjs`（未消費の changeset が無いこと・全パッケージが同じバージョンであることの確認。公開は取り消せないため）→ `pnpm clean` → `pnpm turbo run build --force` → `changeset publish`。`tsc` は削除済みソースの出力を消さないので、
  公開前に必ず `lib/` を消してから（turbo のキャッシュも使わずに）ビルドする。
- lerna-lite（`@lerna-lite/{cli,publish,run}`）と `lerna.json` を削除する。`lerna run watch --parallel` は `pnpm -r --parallel run watch` に、
  ルートの `publish` スクリプトは `release` に置き換える（ルートに `publish` という名前のスクリプトを置かない）。
- lerna-lite のためだけにあった `pnpm-workspace.yaml` の `overrides` を削除する。

### 公開は手動で行う

GitHub Actions による自動公開（changesets/action のリリース PR と publish）は導入しない。CI は pull request で `changeset status --since=origin/<base>` を実行し、
公開されるソースを変えたのに changeset の無い PR を失敗させるだけにする。公開は npm org の権限を持つメンテナーが
手元で `pnpm release` を実行する（手順は `docs/release.md`）。npm provenance は GitHub Actions などの OIDC を持つ CI からの公開でしか
付けられないため、手動公開では付かない。CI からの公開に移るときに検討する。

## Consequences

- 変更を入れる PR に、利用者向けの変更を書いた changeset を含める（パッケージに影響しない変更は不要、または `changeset add --empty`）。
  CHANGELOG はそこから生成される。
- 次のリリースで全 21 パッケージが 5.0.0 になり、新しい 4 パッケージが初めて公開される。
- 一つの変更でも全パッケージのバージョンが上がる。将来パッケージを独立させる場合は、そのパッケージを `fixed` から外す新しい ADR を書く。
- lerna-lite とその推移的依存（と、それを抑える overrides）が無くなる。
