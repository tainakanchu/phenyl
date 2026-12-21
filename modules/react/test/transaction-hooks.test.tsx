/**
 * `useTransaction` (ADR-0020) on the current front-end (see helpers): the
 * result and failures, one re-render per transaction, and no component
 * ever observing part of a batch.
 */
import { describe, expect, it } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useTransaction } from "../src";
import {
  alice,
  bob,
  createRenderCounter,
  createTestClient,
  hooks,
  wrapper,
} from "./helpers";

async function setUp() {
  const env = await createTestClient();
  await env.client.entity("user", "u1").follow(alice, "v1");
  await env.client.entity("user", "u2").follow(bob, "v1");
  return env;
}

describe("useTransaction", () => {
  it("runs the transaction with the call's arguments and resolves with its result", async () => {
    const { client } = await setUp();
    const { result } = renderHook(
      () =>
        hooks.useTransaction((tx, a: string, b: string) => {
          tx.commit({
            entityName: "user",
            id: "u1",
            operation: { $set: { name: a } },
          });
          tx.commit({
            entityName: "user",
            id: "u2",
            operation: { $set: { name: b } },
          });
          return tx.get("user", "u1")!.name;
        }),
      { wrapper: wrapper(client) }
    );
    let outcome: any;
    await act(async () => {
      outcome = await result.current[0]("A", "B");
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.data.value).toBe("A");
    expect(outcome.data.entities).toEqual([
      { entityName: "user", id: "u1" },
      { entityName: "user", id: "u2" },
    ]);
    expect(result.current[1].status).toBe("success");
    expect(client.entity("user", "u2").get()!.name).toBe("B");
  });

  it("resolves { ok: false } and applies nothing when the callback throws", async () => {
    const { client } = await setUp();
    const state = client.getState();
    const { result } = renderHook(
      () =>
        hooks.useTransaction((tx) => {
          tx.commit({
            entityName: "user",
            id: "u1",
            operation: { $set: { name: "X" } },
          });
          throw new Error("nope");
        }),
      { wrapper: wrapper(client) }
    );
    let outcome: any;
    await act(async () => {
      outcome = await result.current[0]();
    });
    expect(outcome).toEqual({ ok: false, error: new Error("nope") });
    expect(result.current[1].status).toBe("error");
    expect(client.getState()).toBe(state);
  });

  it("resolves { ok: false } on a client without transaction()", async () => {
    const { client } = await setUp();
    const minimal = {
      getState: client.getState,
      subscribe: client.subscribe,
      entity: (n: any, id: string) => client.entity(n, id),
    };
    const { result } = renderHook(() => useTransaction(() => 1), {
      wrapper: wrapper(minimal as any),
    });
    let outcome: any;
    await act(async () => {
      outcome = await result.current[0]();
    });
    expect(outcome.ok).toBe(false);
    expect(String(outcome.error)).toMatch(/no transaction\(\)/);
  });

  it("a component over both entities re-renders once and never sees part of the batch", async () => {
    const { client } = await setUp();
    const renders = createRenderCounter();
    const seen: string[] = [];
    renderHook(
      () => {
        renders.hit("pair");
        const pair = hooks.useSelector((s) => {
          const names = ["u1", "u2"].map(
            (id) =>
              (s.entities.user[id].head ?? s.entities.user[id].origin).name
          );
          seen.push(names.join("/"));
          return names.join("/");
        });
        return pair;
      },
      { wrapper: wrapper(client) }
    );
    const before = renders.counts.pair;
    seen.length = 0;
    await act(() =>
      client.transaction((tx) => {
        tx.commit({
          entityName: "user",
          id: "u1",
          operation: { $set: { name: "A1" } },
        });
        tx.commit({
          entityName: "user",
          id: "u2",
          operation: { $set: { name: "B1" } },
        });
      })
    );
    expect(renders.counts.pair - before).toBe(1);
    expect(seen.every((s) => s === "Alice/Bob" || s === "A1/B1")).toBe(true);
    expect(seen).toContain("A1/B1");

    // Control: the same two changes as plain commits are visible one by
    // one to the store's subscribers (the intermediate "A2/B1").
    seen.length = 0;
    await act(async () => {
      await client.commit({
        entityName: "user",
        id: "u1",
        operation: { $set: { name: "A2" } },
      });
      await client.commit({
        entityName: "user",
        id: "u2",
        operation: { $set: { name: "B2" } },
      });
    });
    expect(seen).toContain("A2/B1");
  });
});
