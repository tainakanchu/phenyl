import { defineProject, mergeConfig } from "vitest/config";
import shared from "../../vitest.shared.mts";

/**
 * The recorder, the Redux DevTools bridge and the harness runs: in Node
 * (no DOM), as on React Native. The React tests (`*.test.tsx`) run with
 * vitest.react.config.mts.
 */
export default mergeConfig(
  shared,
  defineProject({
    test: {
      name: "@phenylene/devtools",
      include: ["test/**/*.test.ts"],
    },
  })
);
