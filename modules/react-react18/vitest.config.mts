import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineProject, mergeConfig } from "vitest/config";
import shared from "../../vitest.shared.mts";

/**
 * The @phenylene/react tests (modules/react/test), run against React 18.
 *
 * The test files live in modules/react, where `react`, `react-dom` and
 * `@testing-library/react` resolve to React 19. They are aliased to this
 * package's copies, installed with React 18 (pnpm gives this package an
 * `@testing-library/react` instance whose react / react-dom peers are 18).
 * test/react-version.test.ts fails if the aliases did not take effect.
 */
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const packageDir = (name: string) =>
  dirname(require.resolve(`${name}/package.json`));
const reactTests = join(here, "..", "react");

/** React, react-dom and React Testing Library of this package (React 18). */
export const react18Aliases = [
  { find: /^react$/, replacement: packageDir("react") },
  { find: /^react\/(.*)$/, replacement: `${packageDir("react")}/$1` },
  { find: /^react-dom$/, replacement: packageDir("react-dom") },
  {
    find: /^react-dom\/(.*)$/,
    replacement: `${packageDir("react-dom")}/$1`,
  },
  {
    find: /^@testing-library\/react$/,
    replacement: packageDir("@testing-library/react"),
  },
];

export default mergeConfig(
  shared,
  defineProject({
    root: reactTests,
    resolve: {
      alias: react18Aliases,
    },
    test: {
      name: "@phenylene/react (React 18)",
      environment: "happy-dom",
      include: ["test/**/*.test.ts", "test/**/*.test.tsx"],
      setupFiles: ["./test/setup.ts"],
      env: { PHENYL_EXPECTED_REACT_MAJOR: "18" },
    },
  })
);
