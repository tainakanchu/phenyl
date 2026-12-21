import { defineProject, mergeConfig } from "vitest/config";
import shared from "../../vitest.shared.mts";

export default mergeConfig(
  shared,
  defineProject({
    test: {
      name: "@phenylene/central-state",
      // was jest.setTimeout(10000) in jest.setup.js
      testTimeout: 10000,
    },
  })
);
