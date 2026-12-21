import { defineProject, mergeConfig } from "vitest/config";
import base from "./vitest.config.mts";

/**
 * The @phenylene/react tests against React 18 with the Redux-backed client
 * (see modules/react/test/helpers.tsx).
 */
export default mergeConfig(
  base,
  defineProject({
    test: {
      name: "@phenylene/react (React 18, Redux)",
      env: { PHENYL_REACT_FRONT_END: "redux" },
    },
  })
);
