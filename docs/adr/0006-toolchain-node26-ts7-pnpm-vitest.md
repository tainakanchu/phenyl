# ADR-0006: Migrate to Node 26 / TypeScript 7 / pnpm / Vitest / oxlint

- Status: Accepted
- Date: 2026-12-18
- Refines: ADR-0005 (fixes the execution order and the concrete versions)

## Context

- TypeScript 7.0 (the native Go implementation) does not have the traditional JS Compiler API (`require("typescript")` gives only version information; the API is in `typescript/unstable/*`).
  Therefore ts-jest / ts-node / typescript-eslint (which requires `typescript <6.1` as a peer) / react-scripts do not run on TS 7.
- TS 7 removed `target: ES5` and `moduleResolution: node10` (confirmed in practice by a TS5108 error).
- `@phenyl/api-explorer-client` (CRA / react-scripts 4) already cannot be built as of Node 22.
- Node 25 and later no longer bundle corepack.

## Decision

| Item | Decision |
|---|---|
| Node for development | 26 LTS (`.tool-versions` / `.node-version`) |
| `engines.node` of published packages | `>=20` (separate from the Node used for development) |
| Output | Keep CommonJS, `target: ES2022`. ESM support in a separate PR |
| TypeScript | Two steps: 4.3 → 6.0 (fix type errors and deprecated settings) → 7.0 (swap the binary) |
| Package manager | pnpm workspace (`workspace:^`, no shamefully-hoist) |
| Test runner | Jest 27 + ts-jest → Vitest (its transform does not depend on TS, so it works with TS 7) |
| Lint | ESLint 7 + typescript-eslint → oxlint (does not depend on TS) |
| api-explorer-client | Remove from the workspace and freeze (use the published 4.2.0 from npm). Migration to Vite to be decided separately |

Execution order (at least one commit per step, compared against the baseline):
0. Baseline (all test names and results, `lib/**/*.d.ts`)
1. Remove the fixed port (8080) in the redux tests
2. pnpm (still on Node 22 / Jest / TS 4.3)
3. Vitest (still on TS 4.3)
4. Node 26
5. TypeScript 6.0
6. TypeScript 7.0
7. oxlint
8. CI (GitHub Actions)

## Consequences

- The published JS changes from ES5 to ES2022 (a change for users; described in `migration.md`).
- While external tools that use types do not support TS 7's JS API, it may be necessary to use TS 6 alongside, case by case.

## Implementation notes (2026-12-18)

Carried out as per the Decision. Deviations from the plan:

- **During the migration to Vitest (step 3, TS 4.3)**: TS 4.3 cannot parse Vitest 5's `.d.ts`. So, without dropping type checking, the tests were temporarily typed with the global API (`globals: true`) and `@types/jest`. Explicit imports from `"vitest"` and the removal of `@types/jest` were done in a separate commit right after TS 6.
- **`@types/node` 20**: moved from step 4 (Node 26) to step 5 (TS 6), because TS 4.3 cannot parse it.
- **Node 20**: Vitest 5 requires Node `>=22.12`, so the tests cannot run on Node 20. The lower bound of the CI matrix is Node 22. The published packages' `engines.node >=20` is only a declaration; behaviour on Node 20 is unverified.
- **`skipLibCheck: true`** was added, because sp2 1.6.3's `.d.ts`, tinybench (TS2304) and vitest's `index.d.cts` (TS1479: importing the ESM vitest from CJS tests) do not pass TS 6+ checks. As a side effect, checking of our own `lib/*.d.ts` is skipped, and this had hidden an undefined `Headers` in lambda-adapter (fixed by adding the DOM lib).
- **Between the TS 7 commit and the oxlint commit**, typescript-eslint cannot be loaded and `lint` is broken.
- **lerna-lite 1.17** cannot read `pnpm-workspace.yaml` or negated globs. The `packages` in `lerna.json` were listed explicitly.
- **redux tests**: there were 3 `describe` blocks containing only assertions and no tests. Vitest treats this as an error, so they were changed to `it`. The test count is 3 higher as a result (the assertions are identical).
- **Test ports**: besides redux, the http-client and standards tests also used 8080, so they were likewise changed to `listen(0)`.
- **Prettier 3 deferred**: the tree is not formatted even with Prettier 2.3.1, so this will be done in a separate PR together with a bulk reformat.
- **@phenyl/mongodb tests**: not run, because mongod could not be provided in this environment.
- **CI**: not verified on GitHub Actions.
- turbo's cache key does not include the running Node version. When verifying locally by switching between Node 26 and 22, pass `--force` (CI does not use the remote cache, so it is not affected).
- turbo 2.2.3 could not parse pnpm 12's lockfile, so it was updated to 2.11.14 (a version that does not violate pnpm 12's `minimumReleaseAge`).
