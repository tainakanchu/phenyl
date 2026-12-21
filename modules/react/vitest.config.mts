import { defineProject, mergeConfig } from "vitest/config";
import shared from "../../vitest.shared.mts";

export default mergeConfig(
  shared,
  defineProject({
    test: {
      name: "@phenylene/react",
      // React Testing Library renders into a DOM. The package itself uses no
      // DOM API (see test/rn-compat.test.ts); only the tests need one.
      environment: "happy-dom",
      include: ["**/*.test.ts", "**/*.test.tsx"],
      setupFiles: ["./test/setup.ts"],
    },
  })
);
