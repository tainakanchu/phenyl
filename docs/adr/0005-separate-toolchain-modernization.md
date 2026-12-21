# ADR-0005: Separate toolchain modernization from synchronization algorithm changes

- Status: Accepted
- Date: 2026-12-17

## Context

Current state: yarn v1 workspace + turbo + lerna-lite, TypeScript 4.3, Jest 27 + ts-jest, ESLint 7, Prettier 2, CommonJS output, Node 16 in `.tool-versions`.
Modernization candidates: pnpm workspace, latest TypeScript, Vitest, ESLint 9 (flat config), Changesets, ESM.

If the toolchain is replaced at the same time as the synchronization algorithm is fixed, it becomes impossible to tell whether a difference in test results is "a change in the algorithm" or "a change in the runner / compiler".

## Decision

- The Phase 1 extraction of the sync core is done **on the existing toolchain (Jest 27 / TS 4.3 / yarn v1)**. New packages use the same setup.
- Only `fast-check`, for property-based testing, is added as a dev dependency, because its purpose is clear.
- Toolchain modernization is done as a set of independent PRs, in the following order (each PR confirms that the total test count and results do not change):
  1. Node 20+ / TypeScript 5.x (type error fixes only)
  2. pnpm workspace (lockfile migration only)
  3. Vitest (mechanical replacement within the range of Jest API compatibility)
  4. ESLint 9 / Prettier 3
  5. Changesets (replacing lerna-lite publish)
  6. ESM + CJS dual output (last, because it involves designing the exports of the published packages)
- `@phenyl/api-explorer-client` cannot be built on Node 22 (a postcss exports problem). It is isolated and excluded from the modernization; how to handle it will be decided separately.

## Consequences

- For the time being, new code can only use features within TS 4.3 (`satisfies` etc. are not available).
- Test results before and after a change can always be compared.
