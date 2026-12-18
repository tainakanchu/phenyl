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
