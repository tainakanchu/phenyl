import { defineProject } from "vitest/config";

/**
 * Settings shared by every module's vitest.config.mts.
 *
 * - Test files are transformed by Vite (no TypeScript compiler involved).
 *   Type checking of tests stays with `tsc --noEmit` (`type-check` script).
 * - Workspace dependencies (@phenyl/*) resolve through node_modules symlinks
 *   to `modules/<name>/lib` (built CommonJS, `test` depends on `build` in
 *   turbo.json). They are externalized so Node loads them as-is, like under
 *   Jest, instead of being re-transformed by Vite.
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
