import { defineProject, mergeConfig } from "vitest/config";
import shared from "../../vitest.shared.mts";

export default mergeConfig(
  shared,
  defineProject({
    test: {
      name: "@phenyl/mongodb",
      // was jest.setTimeout(10000) in jest.setup.js
      testTimeout: 10000,
      // all suites share one MongoDB database (was jest --runInBand)
      fileParallelism: false,
    },
  })
);
