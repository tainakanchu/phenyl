import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineProject, mergeConfig } from "vitest/config";
import shared from "../../vitest.shared.mts";
import { react18Aliases } from "./vitest.config.mts";

/**
 * The React tests of @phenylene/devtools (`usePhenylDevtools`,
 * `PhenylDevtoolsPanel`: modules/devtools/test/react) against React 18,
 * with the aliases of the @phenylene/react tests (see vitest.config.mts).
 * test/react/hook.test.tsx checks the React major it runs with.
 */
const here = dirname(fileURLToPath(import.meta.url));

export default mergeConfig(
  shared,
  defineProject({
    root: join(here, "..", "devtools"),
    resolve: { alias: react18Aliases },
    test: {
      name: "@phenylene/devtools (React 18)",
      environment: "happy-dom",
      include: ["test/**/*.test.tsx"],
      exclude: ["**/*.test.ts"],
      setupFiles: ["./test/react/setup.ts"],
      env: { PHENYL_EXPECTED_REACT_MAJOR: "18" },
    },
  })
);
