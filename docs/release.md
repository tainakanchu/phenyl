# リリース手順

バージョン付けと公開は [Changesets](https://changesets.dev) で行う（ADR-0017）。公開されるすべての `@phenylene/*` パッケージは
一つの `fixed` グループで、常に同じバージョンで公開される。公開は手動（GitHub Actions からの自動公開は無い）。

## 変更を入れる PR: changeset を書く

利用者に見える変更（公開 API、挙動、型、配布物、動作要件）を入れる PR には changeset を加える。

```bash
pnpm changeset
```

対象パッケージと bump の種類（major / minor / patch）を選び、利用者向けの説明を書く。`.changeset/<名前>.md` ができるので PR に含める。
説明は英語で書く（そのまま各パッケージの `CHANGELOG.md` に入る）。破壊的変更は、何が変わり利用者が何をすればよいかを書き、
詳細は `docs/migration.md` に置いてそこを参照する。

- 実際に変わるパッケージを列挙する。`fixed` グループなので、どれか一つでも major なら全パッケージが major になる。
- テスト・ドキュメント・CI だけの変更には不要。
- 依存パッケージ（`dependencies` / `peerDependencies`）の変更も利用者に影響する。CI は `package.json` の変更を検査しないので、必要なら自分で changeset を書く。

CI（`changeset` ジョブ、pull request のみ）は、パッケージの公開されるソース（`.changeset/config.json` の `changedFilePatterns`:
各パッケージの `src/**` と直下の `*.js` / `*.d.ts`）を変えた PR に changeset が無いと失敗する。リリース不要の変更なら
`pnpm changeset add --empty` で空の changeset を加える。ローカルでは次のように確認できる（`phenylene-master` をローカルに持っていない場合は `--since` を付ける）。

```bash
pnpm changeset status --since=origin/phenylene-master --verbose
```

## 公開の権限（初回のみの確認を含む）

- **最初の公開の前に、メンテナーが npm の org `phenylene` を作成する**（`@phenylene` スコープは org の名前で決まる。2026-12 時点で
  npm に `phenylene` の org もユーザーも無い）。作成した人が org の owner になる。公開する人を org に招待し、リリース用のチーム
  （以下 `<release-team>`。名前は org で決める）を作ってメンバーに加える。`@phenyl` スコープの org は上流のメンテナーのもので、
  このリポジトリからは公開しない（ADR-0019）。
- npm の org `phenylene` のメンバーで、`<release-team>` チームに入っていること。npm アカウントは 2FA を有効にする
  （公開時に OTP を求められる）。
  ```bash
  npm whoami
  npm team ls phenylene:<release-team>
  ```
- **まだ npm に無いパッケージ**（5.0.0 では `@phenylene/*` のすべて。`@phenyl/*` の 4.x から名前が変わったものも、新しいパッケージとして公開する）は、
  公開する人が `@phenylene` スコープにパッケージを作成できる権限（org の member 以上）を持つ必要がある。最初の公開の後、チームに書き込み権限を与える
  （パッケージごと）。
  ```bash
  npm access grant read-write phenylene:<release-team> @phenylene/sync-client
  npm access list collaborators @phenylene/sync-client
  ```
- スコープ付きパッケージの初回公開は既定で restricted（有料の private）になる。各 `package.json` の `publishConfig.access: "public"` と
  `.changeset/config.json` の `access: "public"` で public として公開する。新しいパッケージを追加するときは `publishConfig.access` を必ず書く。
  テスト専用など公開しないパッケージには `"private": true` を付ける（Changesets はバージョンを付けない）。

## 手順

### 1. バージョンを上げる PR

```bash
git switch phenylene-master && git pull
pnpm install --frozen-lockfile
pnpm changeset status --verbose        # 公開されるバージョンを確認
git switch -c release/<version>
pnpm version-packages                  # changeset version + pnpm install --lockfile-only
```

`changeset version` は `.changeset/*.md` を消費し、各 `package.json` の `version` と `CHANGELOG.md` を更新する
（`workspace:^` の依存はそのまま）。差分（全パッケージが同じバージョンになっていること、CHANGELOG の内容）を確認してコミットし、
PR を `phenylene-master` にマージする。

### 2. 公開

マージ後の `phenylene-master` で行う。

```bash
git switch phenylene-master && git pull
pnpm install --frozen-lockfile
pnpm changeset publish-plan            # 公開されるパッケージとバージョン（npm に無いものだけ）。何も変更しない
pnpm release                           # check:release → pnpm clean → turbo build --force → changeset publish
```

- **npm への公開は取り消せない**（unpublish しても同じバージョンは二度と使えない）。`pnpm release` は最初に `scripts/check-release.mjs`
  （`pnpm check:release` でも実行できる）で、未消費の changeset（`.changeset/*.md`。プレリリースモード `.changeset/pre.json` の間は検査しない）が
  残っていないこと、`private` でない全パッケージが同じバージョンであることを確かめ、満たさなければ何もせずに止まる。
  `pnpm version-packages` の結果をマージする前に実行すると、未公開のパッケージ（5.0.0 の前は `@phenylene/*` のすべて）が現在の 4.x のバージョンのまま公開されてしまうため。
  この検査を迂回して `changeset publish` を直接実行しないこと。
- `pnpm release` は `lib/` を消してから turbo のキャッシュを使わずにビルドする（`tsc` は削除済みソースの出力を消さないため）。
- `changeset publish` は各パッケージで `pnpm publish` を実行し、`workspace:^` を `^<公開するバージョン>` に置き換える。npm に既にある
  バージョンは飛ばすので、途中で失敗した場合は同じコマンドをもう一度実行すればよい。
- OTP は対話で聞かれる。先に渡す場合は `pnpm release --otp <code>`（最後の `changeset publish` に渡る）。
- 公開に成功したパッケージごとに git tag（`@phenylene/<name>@<version>`）がローカルに作られる。`git push --follow-tags` で push し、
  必要なら GitHub Release を作る。

### 公開前の確認（dry run）

npm に何も送らずに tarball の中身を確かめるには:

```bash
pnpm clean && pnpm turbo run build --force
pnpm changeset pack --out-dir /tmp/phenyl-pack   # 公開予定のパッケージを pnpm pack で tarball にする
tar -xOf /tmp/phenyl-pack/packages/phenylene-redux-<version>.tgz package/package.json   # workspace:^ が置き換わっているか
pnpm publish -r --dry-run --no-git-checks          # pnpm の公開対象ファイル一覧
```

### プレリリース（任意）

新しいパッケージを先に試してもらう場合は、プレリリースモードで `next` などの dist-tag に公開できる。

```bash
pnpm changeset pre enter next
pnpm version-packages                  # 5.0.0-next.0 など
pnpm release                           # dist-tag next で公開
pnpm changeset pre exit                # 正式版の前に抜ける
```

## provenance（任意）

npm の provenance（どのソース・ビルドから公開されたかの署名付き証明）は、GitHub Actions など OIDC を持つ CI からの公開でしか付けられない。
手元からの公開（現在の手順）では付かないので、`publishConfig.provenance` は設定していない（設定すると手元からの公開が失敗する）。
CI から公開するようにする場合は、ワークフローに `permissions: id-token: write` を与え、`NPM_CONFIG_PROVENANCE=true`
（または npm の trusted publishing）で `changeset publish` を実行する。自動公開のワークフローは ADR-0017 で見送っているので、導入するときは新しい ADR で決める。
