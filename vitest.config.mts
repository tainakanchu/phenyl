import { defineConfig } from "vitest/config";

// Runs every module's tests in one process pool: `pnpm vitest run`.
// Per-module runs (`pnpm test` via turbo) use modules/*/vitest.config.mts directly.
export default defineConfig({
  test: {
    projects: [
      "modules/*/vitest.config.mts",
      // The @phenylene/react suite again, with the Redux-backed client.
      "modules/*/vitest.redux.config.mts",
    ],
  },
});
