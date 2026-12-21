/**
 * A LocalState restored after a restart (ADR-0014) through the hooks, on
 * both front-ends: the restored state has no request of the old process
 * (the sync status is not "syncing"), shows the pending commit, and
 * `resume()` pushes it, exactly once on a deduplicating server.
 */
import { describe, expect, it } from "vitest";
import { act, render, screen } from "@testing-library/react";
import type { GeneralTypeMap } from "@phenylene/interfaces";
import { restoreLocalState } from "@phenylene/sync-client";
import {
  createControllableClient,
  createSyncServer,
  ENTITY,
  flush,
} from "../../client/test/sync-env";
import type { Counter } from "../../client/test/sync-env";
import { createPhenylHooks } from "../src";
import { createFrontEndClient } from "./helpers";
import type { TestClient } from "./helpers";

interface CounterTypeMap extends GeneralTypeMap {
  entities: { counter: { type: Counter } };
  customQueries: {};
  customCommands: {};
  auths: {};
}

const { PhenylProvider, useEntity, useSyncStatus } = createPhenylHooks<
  CounterTypeMap,
  TestClient<CounterTypeMap>
>();

function View({ id }: { id: string }) {
  const { data } = useEntity(ENTITY, id);
  const status = useSyncStatus(ENTITY, id);
  return (
    <p data-testid="view">
      n={data?.n} pending={status.pendingCommits} requests={status.requests}{" "}
      syncing={String(status.isSyncing)}
    </p>
  );
}

describe("restored after a restart", () => {
  it("no stale request, the pending commit is shown, resume() applies it once", async () => {
    const env = await createSyncServer();
    // The old process: a commit whose push was in flight (and applied).
    const before = createFrontEndClient<CounterTypeMap>({
      transport: env.controllable.client,
    });
    await before.useEntities([ENTITY]);
    await before.follow({
      entityName: ENTITY,
      entity: env.inserted.entity,
      versionId: env.inserted.versionId,
    });
    void before.commitAndPush({
      entityName: ENTITY,
      id: env.id,
      operation: { $inc: { n: 1 } },
    });
    await flush();
    await env.take("push").executeOnServer();
    const saved = JSON.parse(JSON.stringify(before.getState()));
    expect(saved.network.requests).toHaveLength(1);

    const transport = createControllableClient(env.server);
    const client = createFrontEndClient<CounterTypeMap>(
      { transport: transport.client },
      restoreLocalState<CounterTypeMap>(saved).state
    );
    render(
      <PhenylProvider client={client}>
        <View id={env.id} />
      </PhenylProvider>
    );
    expect(screen.getByTestId("view").textContent).toBe(
      "n=1 pending=1 requests=0 syncing=false"
    );

    let resumed: Promise<unknown>;
    await act(async () => {
      resumed = client.resume();
      await flush();
    });
    await act(async () => {
      await transport.take("push").deliver();
      await resumed;
    });
    expect(screen.getByTestId("view").textContent).toBe(
      "n=1 pending=0 requests=0 syncing=false"
    );
    expect((await env.serverEntity()).n).toBe(1);
  });
});
