import { defineProject, mergeConfig } from "vitest/config";
import shared from "../../vitest.shared.mts";

/** The hook and the web panel (React Testing Library renders into a DOM). */
export default mergeConfig(
  shared,
  defineProject({
    test: {
      name: "@phenylene/devtools (React)",
      environment: "happy-dom",
      include: ["test/**/*.test.tsx"],
      // The shared include (`**/*.test.ts`) is merged in: those run with
      // vitest.config.mts, in Node.
      exclude: ["**/*.test.ts"],
      setupFiles: ["./test/react/setup.ts"],
    },
  })
);
