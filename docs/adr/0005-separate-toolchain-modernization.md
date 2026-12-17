# ADR-0005: ツールチェーン刷新と同期アルゴリズム変更を分離する

- Status: Accepted
- Date: 2026-12-17

## Context

現状: yarn v1 workspace + turbo + lerna-lite、TypeScript 4.3、Jest 27 + ts-jest、ESLint 7、Prettier 2、CommonJS 出力、`.tool-versions` は Node 16。
刷新候補: pnpm workspace、最新 TypeScript、Vitest、ESLint 9 (flat config)、Changesets、ESM。

同期アルゴリズムの修正と同時にツールチェーンを入れ替えると、テスト結果の差分が「アルゴリズムの変化」なのか「ランナー・コンパイラの変化」なのか判別できなくなる。

## Decision

- Phase 1 の同期コア抽出は **既存ツールチェーン（Jest 27 / TS 4.3 / yarn v1）上で** 行う。新パッケージも同じ構成にする。
- Property-based testing の `fast-check` のみ、目的が明確なため dev dependency として追加する。
- ツールチェーン刷新は独立した PR 群として、次の順序で行う（各 PR で全テスト件数・結果が変わらないことを確認）:
  1. Node 20+ / TypeScript 5.x（型エラーの修正のみ）
  2. pnpm workspace（lockfile 移行のみ）
  3. Vitest（Jest API 互換の範囲で機械的置換）
  4. ESLint 9 / Prettier 3
  5. Changesets（lerna-lite publish の置き換え）
  6. ESM + CJS デュアル出力（公開パッケージの exports 設計を伴うため最後）
- `@phenyl/api-explorer-client` は Node 22 でビルドできない（postcss の exports 問題）。刷新の対象外として隔離し、扱いは別途判断する。

## Consequences

- 当面、新規コードでは TS 4.3 の範囲の機能しか使えない（`satisfies` 等は不可）。
- 変更前後のテスト比較が常に可能。
