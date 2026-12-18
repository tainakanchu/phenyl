/**
 * The hooks against a real in-memory server (memory-db + PhenylRestApi
 * through its direct client, the harness of `@phenyl/client`'s sync tests),
 * rendered under <StrictMode>.
 */
import { describe, expect, it } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { createClient } from "@phenyl/client";
import type { PhenylClient } from "@phenyl/client";
import type { GeneralTypeMap } from "@phenyl/interfaces";
import { createSyncServer, ENTITY, flush } from "@phenyl/client/test/sync-env";
import type { Counter } from "@phenyl/client/test/sync-env";
import { createPhenylHooks } from "../src";
import { createRenderCounter } from "./helpers";

interface CounterTypeMap extends GeneralTypeMap {
  entities: { counter: { type: Counter } };
  customQueries: {};
  customCommands: {};
  auths: {};
}

const { PhenylProvider, useEntity, useQuery, useSyncStatus, useCommand } =
  createPhenylHooks<CounterTypeMap, PhenylClient<CounterTypeMap>>();

describe("against an in-memory server", () => {
  it("fetch + follow -> commit -> push -> pull, rendered under StrictMode", async () => {
    const env = await createSyncServer();
    const client = createClient<CounterTypeMap>({ transport: env.server });
    const counter = createRenderCounter();

    function CounterView({ id }: { id: string }) {
      counter.hit("view");
      // Network: explicit, in an effect.
      const query = useQuery(
        async (c) => {
          const { entity, versionId } = await env.server.get({
            entityName: ENTITY,
            id,
          });
          await c.entity("counter", id).follow(entity, versionId);
        },
        [id]
      );
      // Local state: subscription only.
      const entity = useEntity("counter", id);
      const status = useSyncStatus("counter", id);
      const [pull] = useCommand(() => entity.pull());
      if (query.status === "error") return <p>error</p>;
      if (!entity.data) return <p>loading</p>;
      return (
        <div>
          <span data-testid="n">{entity.data.n}</span>
          <span data-testid="pending">{status.pendingCommits}</span>
          <button onClick={() => entity.commit({ $inc: { n: 1 } })}>inc</button>
          <button onClick={() => entity.push()}>push</button>
          <button onClick={() => pull()}>pull</button>
        </div>
      );
    }
    function Unrelated() {
      counter.hit("unrelated");
      useEntity("counter", "someone-else");
      return null;
    }

    render(
      <PhenylProvider client={client}>
        <CounterView id={env.id} />
        <Unrelated />
      </PhenylProvider>,
      { reactStrictMode: true }
    );
    expect(screen.getByText("loading")).toBeTruthy();
    await act(() => flush());
    expect(screen.getByTestId("n").textContent).toBe("0");

    act(() => {
      fireEvent.click(screen.getByText("inc"));
      fireEvent.click(screen.getByText("inc"));
    });
    expect(screen.getByTestId("n").textContent).toBe("2");
    expect(screen.getByTestId("pending").textContent).toBe("2");
    expect((await env.serverEntity()).n).toBe(0);

    await act(async () => {
      fireEvent.click(screen.getByText("push"));
      await flush();
    });
    expect(screen.getByTestId("pending").textContent).toBe("0");
    expect((await env.serverEntity()).n).toBe(2);
    expect(client.entity("counter", env.id).info()!.versionId).toBe(
      await env.serverVersionId()
    );

    // Another client changes the server; an explicit pull brings it in.
    await env.server.updateAndGet({
      entityName: ENTITY,
      id: env.id,
      operation: { $inc: { n: 10 } },
    });
    await act(async () => {
      fireEvent.click(screen.getByText("pull"));
      await flush();
    });
    expect(screen.getByTestId("n").textContent).toBe("12");

    // None of this re-rendered the component of another entity
    // (StrictMode renders it twice once, on mount).
    expect(counter.counts.unrelated).toBe(2);
  });
});
