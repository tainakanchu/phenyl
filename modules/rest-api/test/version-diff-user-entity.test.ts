/**
 * The VersionDiff of an updateMulti carries the request's operation, which
 * subscribers apply without a pull. For a user entity the operation may
 * set the password, which the user definition (e.g. StandardUserDefinition)
 * encrypts only in its `wrapExecution`, after the operation is taken for
 * the VersionDiff: it is published without the operation (subscribers pull
 * the operations, which the definition filters).
 */
import { describe, expect, it } from "vitest";
import { PhenylRestApi } from "../src/phenyl-rest-api";

function createApi(published: unknown[]) {
  const entityClient = {
    createSessionClient: () => ({ get: async () => null }),
    updateMulti: async () => ({
      n: 1,
      ids: ["x"],
      versionsById: { x: "v2" },
      prevVersionsById: { x: "v1" },
    }),
  };
  const definition = { authorize: async () => true };
  return new PhenylRestApi<any>(
    {
      users: { member: definition },
      nonUsers: { counter: definition },
      customQueries: {},
      customCommands: {},
    } as any,
    {
      entityClient: entityClient as any,
      versionDiffPublisher: {
        publishVersionDiff: (d: unknown) => {
          published.push(d);
        },
      },
    }
  );
}

const updateMulti = (entityName: string) => ({
  method: "updateMulti" as const,
  payload: {
    entityName,
    where: {},
    operation: { $set: { password: "PLAIN" } },
  },
});

describe("PhenylRestApi: VersionDiff of an updateMulti", () => {
  it("has no operation for a user entity", async () => {
    const published: unknown[] = [];
    const res: any = await createApi(published).handleRequestData(
      updateMulti("member")
    );
    expect(res.type).toBe("updateMulti");
    expect(published).toEqual([
      { entityName: "member", id: "x", versionId: "v2", prevVersionId: "v1" },
    ]);
  });

  it("keeps the operation for another entity", async () => {
    const published: unknown[] = [];
    await createApi(published).handleRequestData(updateMulti("counter"));
    expect(published).toEqual([
      {
        entityName: "counter",
        id: "x",
        operation: { $set: { password: "PLAIN" } },
        versionId: "v2",
        prevVersionId: "v1",
      },
    ]);
  });
});
