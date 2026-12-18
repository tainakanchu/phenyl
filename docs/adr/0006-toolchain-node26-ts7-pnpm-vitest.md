# ADR-0006: Node 26 / TypeScript 7 / pnpm / Vitest / oxlint へ移行する

- Status: Accepted
- Date: 2026-12-18
- Refines: ADR-0005（実施順序と具体的なバージョンを確定する）

## Context

- TypeScript 7.0（Go ネイティブ実装）は従来の JS Compiler API を持たない（`require("typescript")` はバージョン情報のみ。API は `typescript/unstable/*`）。
  そのため ts-jest / ts-node / typescript-eslint（`typescript <6.1` を peer に要求）/ react-scripts は TS 7 上で動かない。
- TS 7 では `target: ES5` と `moduleResolution: node10` が削除された（実際に TS5108 エラーで確認）。
- `@phenyl/api-explorer-client`（CRA / react-scripts 4）は Node 22 の時点ですでにビルドできない。
- Node 25 以降は corepack を同梱しない。

## Decision

| 項目 | 決定 |
|---|---|
| 開発用 Node | 26 LTS（`.tool-versions` / `.node-version`） |
| 公開パッケージの `engines.node` | `>=20`（開発用 Node とは分ける） |
| 出力 | CommonJS を維持、`target: ES2022`。ESM 対応は別 PR |
| TypeScript | 4.3 → 6.0（型エラー・非推奨設定の修正）→ 7.0（バイナリ差し替え）の 2 段階 |
| パッケージマネージャ | pnpm workspace（`workspace:^`、shamefully-hoist なし） |
| テストランナー | Jest 27 + ts-jest → Vitest（TS に依存しない変換のため TS 7 と両立） |
| Lint | ESLint 7 + typescript-eslint → oxlint（TS に依存しない） |
| api-explorer-client | workspace から除外して凍結（公開済み 4.2.0 を npm から利用）。Vite 移行は別途判断 |

実施順序（各ステップ 1 コミット以上、ベースラインと比較）:
0. ベースライン（全テスト名と結果、`lib/**/*.d.ts`）
1. redux テストのポート固定（8080）解消
2. pnpm（Node 22 / Jest / TS 4.3 のまま）
3. Vitest（TS 4.3 のまま）
4. Node 26
5. TypeScript 6.0
6. TypeScript 7.0
7. oxlint
8. CI（GitHub Actions）

## Consequences

- 公開 JS が ES5 から ES2022 に変わる（利用者向けの変更。`migration.md` に記載）。
- 型を利用する外部ツールが TS 7 の JS API 非対応の間は、TS 6 を個別に併用する必要が出る可能性がある。

## 実施メモ（2026-12-18）

Decision どおり実施した。計画からのずれ:

- **Vitest への移行時（ステップ 3、TS 4.3）**: TS 4.3 は Vitest 5 の `.d.ts` を構文解析できない。そのため型検査を落とさずに、テストは一時的にグローバル API（`globals: true`）と `@types/jest` で型付けした。`"vitest"` からの明示 import と `@types/jest` の削除は TS 6 の直後に別コミットで行った。
- **`@types/node` 20**: TS 4.3 では解析できないので、ステップ 4（Node 26）から 5（TS 6）に移した。
- **Node 20**: Vitest 5 は Node `>=22.12` を要求するため、テストを Node 20 で実行できない。CI の下限 matrix は Node 22。公開パッケージの `engines.node >=20` は宣言のみで、Node 20 での動作は未検証。
- **`skipLibCheck: true`** を追加した。sp2 1.6.3 の `.d.ts`、tinybench（TS2304）、vitest の `index.d.cts`（TS1479: CJS のテストから ESM の vitest を import）が TS 6+ の検査に通らないため。自前の `lib/*.d.ts` の検査が省略される副作用があり、lambda-adapter で `Headers` 未定義が隠れていた（DOM lib を追加して解消）。
- **TS 7 のコミットと oxlint のコミットの間**では typescript-eslint が読み込めず、`lint` が壊れている。
- **lerna-lite 1.17** は `pnpm-workspace.yaml` も否定 glob も読めない。`lerna.json` の `packages` を明示的に列挙した。
- **redux のテスト**: テストを持たずアサーションだけを含む `describe` が 3 つあった。Vitest はこれをエラーにするので `it` に変更した。そのぶんテスト数が 3 増えている（アサーションは同一）。
- **テストのポート**: redux に加えて http-client と standards のテストも 8080 を使っていたので、同じく `listen(0)` に変更した。
- **Prettier 3 は見送り**: ツリーが Prettier 2.3.1 でも未整形なので、一括整形と合わせて別 PR で行う。
- **@phenyl/mongodb のテスト**: この環境では mongod を用意できず未実行。
- **CI**: GitHub Actions 上では未検証。
- turbo のキャッシュキーには実行中の Node バージョンが含まれない。ローカルで Node 26 と 22 を切り替えて検証する場合は `--force` を付けること（CI はリモートキャッシュを使わないため影響なし）。
- turbo は 2.2.3 では pnpm 12 の lockfile を解析できなかったため 2.11.14 に更新した（pnpm 12 の `minimumReleaseAge` に抵触しない版）。
