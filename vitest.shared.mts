import { defineProject } from "vitest/config";

/**
 * Settings shared by every module's vitest.config.mts.
 *
 * - Test files are transformed by Vite (no TypeScript compiler involved).
 *   Type checking of tests stays with `tsc --noEmit` (`type-check` script).
 * - Workspace dependencies (@phenylene/*) resolve through node_modules symlinks
 *   and the `import` condition of their "exports" to `modules/<name>/lib/esm`
 *   (the ES module build; for client / react / redux, entries that re-export
 *   the CommonJS build in `lib/`, ADR-0018). `test` depends on `build` in
 *   turbo.json. They are externalized so Node loads them as-is instead of
 *   being re-transformed by Vite. The CommonJS entry points are checked by
 *   `pnpm check:exports` and `@phenylene/ts-consumer-tests`.
 * - Tests import describe/it/expect/... from "vitest" explicitly (no globals).
 */
export default defineProject({
  test: {
    environment: "node",
    include: ["**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/lib/**"],
    server: {
      deps: {
        external: [/\/modules\/[^/]+\/lib\//],
      },
    },
  },
});
