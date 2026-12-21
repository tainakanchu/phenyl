import { parseDocumentPath } from "sp2";
import { createEntityClient } from "@phenylene/memory-db";
import { describePasswordScenarios } from "./password-scenarios";

describePasswordScenarios("memory-db", async () => ({
  entityClient: createEntityClient(),
  readPath: (docPath) => parseDocumentPath(docPath).map(String),
}));
