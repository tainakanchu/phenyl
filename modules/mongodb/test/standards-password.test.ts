/**
 * The StandardUserDefinition scenarios of @phenylene/standards
 * (`modules/standards/test/password-scenarios.ts`) on MongoDB: the password
 * must be encrypted however MongoDB reads the keys of an operation.
 * @phenylene/standards is not a dependency of this package, so the scenarios
 * are imported by path (turbo.json lists them in the inputs of this test).
 */
import path from "path";
import { describe } from "vitest";
import { convertToDotNotationString } from "sp2";
import { connect } from "../src/connection";
import { createEntityClient } from "../src/create-entity-client";

const url = process.env.MONGODB_URL ?? "mongodb://localhost:27017";
const scenarios = path.resolve(
  __dirname,
  "../../standards/test/password-scenarios.ts"
);
const entityNames = ["plain", "nested", "listed"];

describe("@phenylene/standards password scenarios", async () => {
  const { describePasswordScenarios } = await import(
    /* @vite-ignore */ scenarios
  );
  describePasswordScenarios("mongodb", async () => {
    const conn = await connect(url, "phenyl-standards-password-test");
    const entityClient = createEntityClient(conn);
    const clear = () =>
      Promise.all(
        entityNames.map((entityName) =>
          entityClient.delete({ entityName, where: {} })
        )
      );
    await clear();
    return {
      entityClient,
      readPath: (docPath: string) =>
        convertToDotNotationString(docPath).split("."),
      close: async () => {
        await clear();
        conn.close();
      },
    };
  });
});
