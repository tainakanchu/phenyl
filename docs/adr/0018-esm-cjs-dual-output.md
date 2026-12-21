# ADR-0018: 公開パッケージを ES modules と CommonJS の両方で出力する

- Status: Accepted
- Date: 2026-12-19
- Related: ADR-0005（ツールチェーン刷新の分離）、ADR-0006（ES2022 / CommonJS 出力。「ESM 対応は別 PR」）、ADR-0007（Operation ID）、ADR-0010（React Hooks）、ADR-0011（Redux）、ADR-0016（DevTools）、ADR-0017（固定バージョン、5.0.0）

> 注記（2026-12-21）: 本文の `@phenyl/*` は当時の名前。5.0.0 から `@phenylene/*` で、`@phenyl/client` は `@phenylene/sync-client`（ADR-0019）。

## Context

- 公開する 21 パッケージ（Changesets の `fixed` グループ）は、どれも `tsc -p tsconfig.build.json` で `lib/` に **CommonJS（ES2022）だけ**を出力していた。
  `"type": "module"` を持つパッケージは無い。
- マニフェストの状態:
  - `exports` を持つのは `client`（`.`、`./in-memory`）と `devtools`（`.`、`./react`、`./web`）だけ。
    この 2 つは、`exports` を読まないリゾルバ（TypeScript `moduleResolution: node10`、package exports 無効の Metro）向けに、
    ルートに shim（`in-memory.js` / `.d.ts`、`react.js` / `.d.ts`、`web.js` / `.d.ts`）を置いている。
  - 残りの 19 パッケージは `main` / `types` だけで、`@phenyl/redux/lib/middleware` のような deep import がすべて通る。
    `migration.md` にも、利用者がこうした deep import を使っている前提の記述がある。
  - `module` が CommonJS のファイル（`lib/index.js`）を指している（16 パッケージ）。
  - `websocket-client` は `types: "lib/esm/index.d.ts"` が存在しない（D15）。`browser` マップが、配布物に含まれない `./src/websocket.js` を指している。
  - `http-client` の `files` には存在しない `global-fetch.js` がある。
- ソースの相対 import 396 件に拡張子が無かった。ES modules としてそのまま出力すると Node.js で解決できない。
- CommonJS 専用の依存の default import が、Node.js の ES modules では CommonJS 出力と違う値になる箇所があった。
  `power-crypt` は `exports.default` + `__esModule` の CommonJS のため、ESM からの default import は関数ではなく `module.exports` オブジェクトになり、
  `StandardUserDefinition` の既定の `encrypt` が関数でなくなる。`api-explorer` は ESM には無い `require.resolve.paths` を使っていた。
  `ws` / `fast-deep-equal` / `cross-fetch` / `raw-body` / `ejs` は `module.exports` 自体が使われる値なので、どちらでも同じになる。
- `engines.node` は `>=20`（`@phenyl/mongodb` だけ `>=20.19.0`）。ESM だけを出力して `require(esm)` に頼る構成にすると、
  `require(esm)` がフラグ無しで使えない Node.js 20.0〜20.18 の CommonJS 利用者が壊れる。
- **dual package hazard**: 同じパッケージの CommonJS 版と ESM 版が一つのプロセスで両方読み込まれると、モジュールが 2 つ存在する。
  モジュール単位の状態は 2 つに分かれ、クラスは別物になって `instanceof` が通らなくなる。公開パッケージのモジュール単位の状態を洗い出した結果:

  | パッケージ | モジュール単位の状態 | 分かれたときの影響 |
  |---|---|---|
  | client | `defaultCreateOperationId` の Math.random フォールバック用カウンタ（`fallbackCounter`）。export するエラークラス（`PersistedCommitsDroppedError`、`UnreadablePersistedStateError`）。`Symbol()` の定数（`TIMED_OUT` など） | フォールバックの id は「プロセス内で一意」を前提にしている（ADR-0007）。カウンタが 2 つになるとこの保証が崩れる（**データ整合性**）。復元失敗の `instanceof` 判定が、どちらのコピーが投げたかによって外れる |
  | react | `PhenylContext`（`createContext`） | 一方のコピーの `PhenylProvider` の下で、もう一方のコピーの hook を使うと、client が見つからない |
  | redux | 接続プローブのトークン連番（`tokenCount`）。`actions` / `reducer` のシングルトン。レジストリとブランドは既に `globalThis` と `Symbol.for` に置いている | トークン連番が 2 つになる（乱数と併用なので衝突はしない）。`actions` / `reducer` が 2 つになる |
  | devtools | なし（リスナーは recorder ごとのクロージャ） | なし（engine は `@phenyl/client` のもの） |
  | central-state / state / memory-db / mongodb / rest-api / standards ほか | クラス（`PhenylSessionClient` など）。状態は持たない | 利用者がクラスで `instanceof` 判定すると外れることがある。ライブラリ自身は、パッケージをまたいで `instanceof` を使っていない |
  | utils | `Symbol.for` のキーだけ | なし |
  | sync-core | 不変の定数だけ（純粋関数） | なし |

  client の engine が持つ確認済み id のレジストリ（`confirmedOf`）や devtools のリスナーは engine / recorder のインスタンスごとの状態で、
  モジュール単位ではない。分かれるとすれば engine を含む `@phenyl/client` そのものが 2 つになる場合である。
- この変更の途中で一度、Vitest 5（Vite 8）の実行で `memory-db` のテストの `PhenylSessionClient` の `instanceof` が外れ、
  `@phenyl/state` などが CommonJS 版として読み込まれているのを観測した。ただし原因は特定できず、その後は再現しない
  （turbo 経由・環境変数を変えた実行・Node.js 22 で繰り返し実行し、解決先は一貫して `lib/esm`）。ツールの解決で
  2 つのコピーができるという確証は無い。

## Decision

### 1. `tsc` を 2 回実行する（tsdown / tsup は使わない）

`scripts/build-package.mjs`（各パッケージの `build` script）が、`tsconfig.build.json` で 2 回コンパイルする。

- **CommonJS**: 従来どおり `lib/` に出力する（`module: node16`、パッケージは `"type"` 無し）。`main` / `types` も従来のまま。
- **ESM**: `--module esnext --moduleResolution bundler --outDir lib/esm` で `lib/esm/` に出力し、`lib/esm/package.json` に
  `{"type":"module"}` を書く。`.d.ts` も `lib/esm/` に出力する（ESM の利用者は ESM として解釈される宣言を読む）。

CommonJS を `lib/cjs/` に移さないのは、`main` / `types`、ルートの shim、`lib/*` の deep import、`exports` を読まないリゾルバの
解決先を一つも変えないためである。

tsdown / tsup（rolldown / esbuild でバンドルし、`.d.ts` は別のプラグインで生成する）を採らない理由:

- 依存が増える（ADR-0006 の `minimumReleaseAge` の制約の中で、ビルドツール一式を追うことになる）。
- `.d.ts` が tsc の出力ではなくなる。`check:dts` で検査してきた宣言と同じものを配布できる保証がなくなる。
- バンドルするとモジュール構成が変わり、`lib/*` の deep import を保てない。

相対 import はソースに `.js` 拡張子を付ける（別コミット。CommonJS の出力の `require` にも `.js` が付くが、解決先は変わらない）。
`rewriteRelativeImportExtensions` は `.ts` 拡張子の import を書き換えるだけで、拡張子の無い import には効かない。
`module: nodenext` で ESM を出力するには、ソースのパッケージを `"type": "module"` にする必要がある。
ESM 出力の型検査は `bundler` 解決で行うため、拡張子の付け忘れはコンパイラでは見つからない。そこで `check:exports` が
`lib/esm` の拡張子の無い相対 import を検出し、`check:dts` が ESM の `.d.ts` を node16 で検査する（TS2835）。

CommonJS 専用の依存の default import は、両方の出力で同じ値になるようにソースで吸収する（`standards` の `power-crypt`）。
`api-explorer` の `require.resolve.paths` は `.cts` のモジュールに移す。`.cts` は ESM のビルドでも CommonJS（`.cjs`）として出力される。

### 2. dual package hazard: 状態を持つ 3 パッケージは ESM から CommonJS を再 export する

`client` / `react` / `redux`（`scripts/packages.mjs` の `SINGLE_INSTANCE`）は、ESM の entry（`lib/esm/<entry>.js`）を
コンパイルせずに生成する。entry は CommonJS 版を明示的な名前で再 export するだけである（`export { a, b } from "../index.js"`）。
名前はビルド時に CommonJS 版を `require` して得る。宣言は `export * from "../index.js"` とする。
`import` と `require` のどちらで読んでも同じ CommonJS のモジュールになり、状態もクラスも一つになる。
3 パッケージとも default export を持たないので、ESM 側の default の扱いの差は生じない（default export があるとビルドが失敗する）。

- `import` で読んだ export と `require` で読んだ export が同じオブジェクトであることを `check:exports` が確認する。
- 依存する側（`react` → `client`、`redux` → `client`、`devtools` → `client`）は、どちらの形式で読み込まれても同じ `@phenyl/client` を使う。
  devtools の recorder は engine に直接つながるので、engine が一つなら devtools のリスナーも分かれない。
- 代償: この 3 パッケージは、ESM として読み込んでも中身は CommonJS で、バンドラの tree-shaking は効かない。

`SINGLE_INSTANCE` の 3 パッケージは依存（`utils` / `sync-core` / `http-rules` / `interfaces`）も常に CommonJS 版を読む。
一方、ESM を実際に配布するパッケージ（`http-client` / `websocket-client` / `devtools` など）を `import` すると、それらの依存は ESM 版になる。
そのため `client` や `redux` と ESM 配布のパッケージを組み合わせる ESM のアプリでは（利用者が `require` と `import` を混ぜなくても）、
`utils` / `sync-core` / `http-rules` / `interfaces` が CommonJS 版と ESM 版の 2 つ読み込まれる。代償はバンドルの大きさだけである:
これらはモジュール単位の状態を持たず、パッケージ間で受け渡す値は
コピーをまたいでも通じる形にしている（エラーの判定は `type` / `at` の文字列、`writeResult` は `detail` のプレーンオブジェクト、
`markedServerErrorJSON` の元の Error は `Symbol.for` のキー）。`check:exports` は、ESM 版の `@phenyl/utils` が作った値を
`@phenyl/client`（CommonJS 版の `@phenyl/utils` を使う）が正しく扱えることも確認する。

その他の 18 パッケージは ESM を実際にコンパイルして配布し、hazard を受け入れる。モジュール単位の状態を持たず、
ライブラリ自身もパッケージをまたいだ `instanceof` を使わないため、2 つ読み込まれても動作は変わらない。
利用者がこれらのクラス（`PhenylSessionClient`、`StandardUserDefinition` など）で `instanceof` 判定する場合は、
`require` と `import` を混ぜないこと（`migration.md` に記載）。今後、モジュール単位の状態を持たせる場合は `SINGLE_INSTANCE` に加える。

### 3. `exports` の形

```jsonc
"main": "lib/index.js",          // node10 と exports を読まないリゾルバ（従来どおり）
"module": "lib/esm/index.js",    // 従来は CommonJS のファイルを指していた
"types": "lib/index.d.ts",
"exports": {
  ".": {
    "import": { "types": "./lib/esm/index.d.ts", "default": "./lib/esm/index.js" },
    "require": { "types": "./lib/index.d.ts", "default": "./lib/index.js" },
    // どちらの条件も使わないリゾルバ向けの最後の候補: CommonJS 版
    "default": { "types": "./lib/index.d.ts", "default": "./lib/index.js" }
  },
  // exports を持っていなかった 19 パッケージだけ: 従来の deep import を CommonJS のまま残す
  "./lib/*.js": { "types": "./lib/*.d.ts", "default": "./lib/*.js" },
  "./lib/*": { "types": "./lib/*.d.ts", "default": "./lib/*.js" },
  "./package.json": "./package.json"
}
```

- 条件は形式ごとに `types` を入れ子にする（`import` → `lib/esm` の宣言、`require` → `lib/` の宣言）。
- `client` の `./in-memory`、`devtools` の `./react` / `./web` も同じ形にする。ルートの shim は CommonJS 版を指したまま残す。
- `lib/*` の deep import は公開 API ではないが、`exports` を加えると使えなくなるため残す（CommonJS のみ）。
  `client` / `devtools` には従来から無いので加えない。パターンなので `lib/esm/*` も同じ経路で解決できる（ESM 版のファイル）。
  ディレクトリとしての `@phenyl/x/lib`（`lib/index.js` の暗黙の解決）は `exports` のパターンでは解決できなくなる。
- `"sideEffects": false` を全パッケージに付ける（import 時に副作用のあるモジュールは無い）。
- `websocket-client`: `types` を `lib/index.d.ts` にし（D15）、`browser` マップを両方の出力のファイル
  （`./lib/websocket.js`、`./lib/esm/websocket.js` → `*.browser.js`）に向ける。
- `http-client` の `files` から `global-fetch.js` を除く。

### 4. 検証（CI の `type-check` ジョブ、`check:dts` の隣）

- `pnpm check:exports`（`scripts/check-exports.mjs`）: 全パッケージの全 entry を Node.js で `require()` と `import()` し、
  解決先（`lib/` と `lib/esm/`）、`main` / `module` との一致、export 名の一致、`SINGLE_INSTANCE` の同一性、
  ルート shim と `lib/*` の deep import を確認する。`lib/esm` の拡張子の無い相対 import と、
  CommonJS interop に依存する振る舞い（`standards` の既定の `encrypt`、`api-explorer` の `.cts` を経由した
  `@phenyl/api-explorer-client` の探索）と、上記のコピーをまたいだ値の受け渡しも検査する。
- `pnpm check:pack`（`scripts/check-pack.mjs`）: `pnpm pack` した tarball に `src/` / `test/` / 設定ファイルが無く、
  マニフェストが名指しするパス（`main` / `module` / `types` / `browser` / `exports` / `files`）がすべて含まれることを確認し、
  `@arethetypeswrong/cli`（0.18.6。`minimumReleaseAge` を満たす最新）で node10 / node16（CommonJS・ESM）/ bundler の型解決を検査する。
- `@phenyl/ts-consumer-tests`（private）: client / redux / react / devtools / sync-core の entry を使う TypeScript の利用者を、
  node10（TypeScript 6.0.3。TypeScript 7 は node10 を削除した）、node16 の CommonJS と ESM、nodenext の ESM、bundler でコンパイルし、
  node16 / nodenext の出力を Node.js で実行する。turbo の `test` で実行する。
- `check:dts` は `exports` の入れ子の条件をたどり、ESM の宣言も検査する。D15 の既知の例外は削除した。

### 5. テストは ES modules 版に対して実行する

Vitest は `@phenyl/*` を `exports` の `import` 条件で解決し、`lib/esm` を Node.js にそのまま読ませる。
テストは依存パッケージの ESM 版（`SINGLE_INSTANCE` の 3 パッケージは、その ESM entry の裏の CommonJS 版）を使う。
CommonJS の entry は `check:exports` / `check:pack` / `ts-consumer-tests` で検証する。

## Consequences

- 利用者から見た破壊的変更（5.0.0。changeset と `migration.md` に記載）:
  - `exports` を持たなかった 19 パッケージに `exports` が付き、`lib/` 以外のパス（`@phenyl/x/src/...` など。もともと配布していない）は解決できなくなる。
    `lib/*` の deep import は残る（ESM から読んでも CommonJS 版）。ただしディレクトリとしての `require("@phenyl/x/lib")` は解決できない。
    `@phenyl/api-explorer/lib/utils` の `pkgDir` は `lib/package-dir.cjs` に移したが、`lib/utils` からも再 export する。
  - Node.js の ESM から default export を持つパッケージ（`http-client` / `http-server` / `rest-api` / `websocket-client` / `api-explorer`）を
    default import すると、従来の `module.exports` オブジェクトではなくクラスそのものになる。`.default` で取り出していたコードは修正が要る。
  - `module` フィールドとバンドラの `import` 条件が ESM 版を指す。18 パッケージはバンドラが CommonJS の代わりに ESM のコードを読む。
- 配布物の大きさとビルド時間はおよそ 2 倍になる（`SINGLE_INSTANCE` の 3 パッケージは entry だけを足す）。
- ESM の宣言と CommonJS の宣言は別のファイルなので、TypeScript の一つのプログラムが同じパッケージを `import` と `require` の両方で
  読むと、クラスの型が別物として扱われることがある（`SINGLE_INSTANCE` の 3 パッケージは宣言も一つなので起きない）。
- `watch` script（`tsc --watch`）は CommonJS だけを更新する。
- 新しいパッケージや entry を加えるときは、同じ `exports` の形にし、状態を持つなら `SINGLE_INSTANCE` に加える。
  `check:exports` / `check:pack` が形の崩れを検出する。
