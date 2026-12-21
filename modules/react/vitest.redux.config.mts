import { defineProject, mergeConfig } from "vitest/config";
import base from "./vitest.config.mts";

/**
 * The same tests with the hooks given the Redux-backed client
 * (`createReduxPhenylClient` of `@phenylene/redux`; see test/helpers.tsx).
 */
export default mergeConfig(
  base,
  defineProject({
    test: {
      name: "@phenylene/react (Redux)",
      env: { PHENYL_REACT_FRONT_END: "redux" },
    },
  })
);
