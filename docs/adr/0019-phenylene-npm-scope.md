# ADR-0019: パッケージを npm の `@phenylene` スコープに移し、`@phenyl/client` を `@phenylene/sync-client` とする

- Status: Accepted
- Date: 2026-12-21
- Related: ADR-0017（Changesets と `fixed` グループ）、ADR-0018（ES modules と CommonJS の両方の出力）

## Context

- パッケージはこれまで `@phenyl/<name>`（npm の org `phenyl`）で公開されてきた。この org は上流のメンテナーのもので、
  このリポジトリ（fork）からは公開する権限が無い。次のリリース（5.0.0）は ADR-0017 の手順で公開するが、`@phenyl/*` には公開できない。
- `@phenylene` スコープには npm 上にパッケージも org もユーザーも無い（2026-12 時点）。
- 公開されるパッケージは 21 個（既存の 17 個と、5.0.0 で初めて公開する `client` / `sync-core` / `react` / `devtools`）。
  ほかにテスト専用の `private` パッケージが 2 個（`react-react18-tests` / `ts-consumer-tests`）ある。
- `@phenyl/client`（Redux を使わない同期エンジン）は一度も公開していない。`http-client` / `websocket-client` と並ぶと、
  通信手段のパッケージのように読める。
- `@phenyl/api-explorer` は、凍結してワークスペースから外した `@phenyl/api-explorer-client` の公開済み 4.2.0 に依存している（ADR-0005）。
- 実行時の識別子には、パッケージ名と同じ文字列を含むものがある: `@phenyl/utils` の `Symbol.for("@phenyl/utils/markedServerErrorJSON/error")`。
  ほかの識別子（`_PhenylMeta`、action type の `phenyl/...`、エラーの `type`、`Symbol.for("phenyl.reduxConnection")` など）はスコープを含まない。
  `Symbol.for` の 4 つのキー（utils の 1 つと redux の `phenyl.reduxConnection` / `phenyl.reduxConnectRegistry` / `phenyl.reduxConnectAmbiguous`）は
  未公開の今回の作業で加えたもので、公開済みの 4.x には無い。

## Decision

- 公開するすべてのパッケージを `@phenylene` スコープに移す。名前は接尾辞をそのまま残す（`@phenyl/<name>` → `@phenylene/<name>`）。
  利用の少ない `websocket-client` / `websocket-server` / `lambda-adapter` / `api-explorer` も移す（`fixed` グループを一つのスコープにまとめる）。
  `private` のテスト用パッケージも同じ名前空間に移す（`@phenylene/react-react18-tests` / `@phenylene/ts-consumer-tests`）。
- 未公開の `@phenyl/client` は `@phenylene/sync-client` とする。ディレクトリは `modules/client` のまま（履歴と文書のパスを保つ）。
  subpath は `@phenylene/sync-client/in-memory`、`exports` を読まない解決のためのルートの shim も `in-memory.js` / `in-memory.d.ts` のまま。
- バージョンは 4.x から続けて 5.0.0 とする（`fixed` グループ、ADR-0017）。npm 上では新しいパッケージだが、`@phenyl/*` 4.x からの
  移行であることをバージョンで示す。`.changeset/config.json` は `fixed: [["@phenylene/*"]]`。
- 実行時の識別子は変えない。保存形式・ワイヤ・action type・エラーの `type` は 4.x と同じなので、4.x のサーバー・クライアント・データと
  そのまま組み合わせられる。`Symbol.for` のキーは 4.x に対応するものが無く、互換の対象ではないが、文字列はそのまま残す
  （`Symbol.for("@phenyl/utils/markedServerErrorJSON/error")` も。5.x の CommonJS 版と ES modules 版のコピーが同じキーで通じるため。
  コードにその理由を書く）。
- `@phenyl/api-explorer-client` は改名しない（凍結中で、このリポジトリから公開しない）。`@phenylene/api-explorer` は公開済みの
  `@phenyl/api-explorer-client` 4.2.0 に依存し続ける。`@phenyl` スコープは管理できないので、範囲（`^4.2.0`）ではなく `4.2.0` に固定する。公開される manifest に残る `@phenyl/` はこの依存だけである。
- `package.json` の `repository`（`directory` 付き）/ `homepage` / `bugs` は fork（`github.com/tainakanchu/phenyl`）を指す。
  `author` / `contributors` は変えない。
- 公開には npm の org `phenylene` が要る。最初の公開の前にメンテナーが作成し、リリース用のチームを作る（`docs/release.md`）。

## Consequences

- 利用者は依存と import のパッケージ名を置き換える必要がある（`docs/migration.md`「パッケージ名の変更（npm スコープ）」に対応表）。
  `@phenyl/*` と `@phenylene/*` を混ぜると、同じクラスや React context が別のパッケージとして 2 つ読み込まれる。
- `@phenyl/*` の npm 上のパッケージはこのリポジトリからは更新されない。利用者には deprecate のメッセージも出せない
  （上流のメンテナーだけができる）。
- 21 個すべてが npm 上では初めての公開になる。ADR-0017 の「初めて公開するパッケージ」の注意（`publishConfig.access: public`、
  公開後のチームへの権限付与）がすべてのパッケージに当てはまる。
- ADR-0001〜0018 の本文は当時の名前（`@phenyl/*`、`@phenyl/client`）のまま残す。
