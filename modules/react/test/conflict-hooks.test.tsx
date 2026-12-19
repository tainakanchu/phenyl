/**
 * `useConflicts` (ADR-0015) over the real in-memory server, on the
 * front-end of this run (`createClient` or the Redux-backed client).
 */
import { describe, expect, it } from "vitest";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { createFrontEndClient, createRenderCounter, hooks } from "./helpers";
import { PhenylProvider, useConflicts } from "../src";
import { consoleMessages } from "./setup";
import { createSyncServer, ENTITY } from "../../client/test/sync-env";

async function createEnv() {
  const base = await createSyncServer();
  const client = createFrontEndClient<any>({ transport: base.server });
  await client.useEntities([ENTITY]);
  const counter = client.entity(ENTITY, base.id);
  await counter.follow(base.inserted.entity, base.inserted.versionId);
  const ref = { entityName: ENTITY, id: base.id };
  const concurrentEdit = async () => {
    await counter.commit({ $set: { n: 5 } });
    await base.server.push({
      ...ref,
      versionId: await base.serverVersionId(),
      operations: [{ $set: { n: 7 } }],
    });
  };
  const wrapper = ({ children }: { children?: ReactNode }) => (
    <PhenylProvider client={client as any}>{children}</PhenylProvider>
  );
  return { ...base, client, counter, ref, concurrentEdit, wrapper };
}

describe("useConflicts", () => {
  it("the conflicts of one entity, re-rendered when they change", async () => {
    const env = await createEnv();
    const renders = createRenderCounter();
    const { result } = renderHook(
      () => {
        renders.hit("hook");
        return useConflicts(ENTITY, env.id);
      },
      { wrapper: env.wrapper }
    );
    expect(result.current).toEqual([]);
    await act(async () => {
      await env.concurrentEdit();
      await env.counter.push();
    });
    expect(result.current).toEqual([
      expect.objectContaining({
        kind: "samePath",
        paths: ["n"],
        source: "push",
      }),
    ]);
    const before = renders.counts.hook;
    const shown = result.current;
    // Another write that does not change the conflicts: same array, no render.
    await act(async () => {
      await env.counter.commit({ $inc: { n: 1 } });
    });
    expect(result.current).toBe(shown);
    expect(renders.counts.hook).toBe(before);
    act(() => env.client.dismissConflict(env.ref));
    expect(result.current).toEqual([]);
  });

  it("all conflicts, of an entity name, none for id null", async () => {
    const env = await createEnv();
    const { result } = renderHook(
      () => ({
        all: useConflicts(),
        byName: useConflicts(ENTITY),
        other: useConflicts("other"),
        none: useConflicts(ENTITY, null),
      }),
      { wrapper: env.wrapper }
    );
    await act(async () => {
      await env.concurrentEdit();
      await env.counter.push();
    });
    expect(result.current.all).toHaveLength(1);
    expect(result.current.byName).toEqual(result.current.all);
    expect(result.current.other).toEqual([]);
    expect(result.current.none).toEqual([]);
  });

  it("an id needs an entity name", () => {
    expect(() =>
      renderHook(() => useConflicts(undefined, "x"), {
        wrapper: ({ children }: { children?: ReactNode }) => (
          <PhenylProvider client={{} as any}>{children}</PhenylProvider>
        ),
      })
    ).toThrow(/entity name/);
    // React 18 reports the render error with console.error.
    consoleMessages.length = 0;
  });

  it("a client without conflicts (only the three members of PhenylReactClient): always empty", async () => {
    const env = await createEnv();
    const minimal = {
      getState: env.client.getState,
      subscribe: env.client.subscribe,
      entity: env.client.entity.bind(env.client),
    };
    const { result } = renderHook(() => useConflicts(), {
      wrapper: ({ children }: { children?: ReactNode }) => (
        <PhenylProvider client={minimal as any}>{children}</PhenylProvider>
      ),
    });
    expect(result.current).toEqual([]);
  });

  it("is in createPhenylHooks", () => {
    expect(typeof hooks.useConflicts).toBe("function");
    expect(hooks.useConflicts).toBe(useConflicts);
  });
});
