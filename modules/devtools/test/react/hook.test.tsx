/// <reference types="node" />
/**
 * `usePhenylDevtools` (`@phenylene/devtools/react`) and `PhenylDevtoolsPanel`
 * (`@phenylene/devtools/web`) over a recorder of a real client (in-memory
 * server). The setup fails any test that makes React log an error (e.g. a
 * `getSnapshot` that is not cached).
 */
import { describe, expect, it } from "vitest";
import { StrictMode, version } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { createClient } from "@phenylene/sync-client";
import { createSyncServer, ENTITY, flush } from "../../../client/test/sync-env";
import { createSyncRecorder, SyncRecorder } from "../../src";
import { usePhenylDevtools } from "../../src/react";
import { PhenylDevtoolsPanel } from "../../src/web";

async function setUp(includeData = false) {
  const env = await createSyncServer();
  const client = createClient<any>({ transport: env.controllable.client });
  const recorder = createSyncRecorder(client, { now: () => 0, includeData });
  await client.useEntities([ENTITY]);
  await client.follow({
    entityName: ENTITY,
    entity: env.inserted.entity,
    versionId: env.inserted.versionId,
  } as any);
  const pull = async () => {
    const pulling = client.pull({ entityName: ENTITY, id: env.id } as any);
    await flush();
    await env.take("pull").deliver();
    await pulling;
    await flush();
  };
  return { ...env, client, recorder, pull };
}

function Probe({
  recorder,
  renders,
}: {
  recorder: SyncRecorder;
  renders: { count: number; last?: ReturnType<typeof usePhenylDevtools> };
}) {
  const view = usePhenylDevtools(recorder);
  renders.count++;
  renders.last = view;
  return (
    <p>
      {view.events.length} events, {view.entities[0]?.commitCount ?? "-"}{" "}
      commits
    </p>
  );
}

describe("React version", () => {
  it("runs with the expected React major (React 18 runner: modules/react-react18)", () => {
    expect(version.split(".")[0]).toBe(
      process.env.PHENYL_EXPECTED_REACT_MAJOR ?? "19"
    );
  });
});

describe("usePhenylDevtools", () => {
  it("returns the timeline and entities, re-renders on changes only", async () => {
    const env = await setUp();
    const renders: { count: number; last?: any } = { count: 0 };
    render(
      <StrictMode>
        <Probe recorder={env.recorder} renders={renders} />
      </StrictMode>
    );
    expect(screen.getByText("1 events, 0 commits")).toBeTruthy();
    const before = renders.count;
    await act(async () => {
      await env.pull();
    });
    expect(screen.getByText("6 events, 0 commits")).toBeTruthy();
    await act(async () => {
      await env.client.commit({
        entityName: ENTITY,
        id: env.id,
        operation: { $inc: { n: 1 } },
      } as any);
    });
    expect(screen.getByText("6 events, 1 commits")).toBeTruthy();
    const settled = renders.count;
    expect(settled).toBeGreaterThan(before);
    // Nothing changed: no re-render.
    await act(async () => {
      await flush();
    });
    expect(renders.count).toBe(settled);
    expect(renders.last.exportJSON().format).toBe(1);
    await act(async () => {
      renders.last.clear();
    });
    expect(screen.getByText("0 events, 1 commits")).toBeTruthy();
  });
});

describe("PhenylDevtoolsPanel", () => {
  it("lists the entities' sync state and the recent events", async () => {
    const env = await setUp();
    render(<PhenylDevtoolsPanel recorder={env.recorder} maxEvents={3} />);
    await act(async () => {
      await env.pull();
    });
    expect(
      screen.getByRole("region", { name: "Phenyl DevTools" })
    ).toBeTruthy();
    const cells = screen.getAllByRole("cell").map((c) => c.textContent);
    expect(cells).toEqual([
      ENTITY,
      env.id,
      env.inserted.versionId,
      "0",
      "-",
      "-",
      "-",
      "-",
    ]);
    const items = screen.getAllByRole("listitem").map((li) => li.textContent);
    expect(items).toHaveLength(3);
    expect(items[0]).toMatch(/^operation\/end /);
    expect(items[1]).toMatch(/^request\/pull\/settled .* 0ms$/);
    expect(screen.getByText(/Events \(6\)/)).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "clear" }));
    });
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);
  });

  it("with includeData: the origin and head of each entity", async () => {
    const env = await setUp(true);
    await act(async () => {
      await env.client.commit({
        entityName: ENTITY,
        id: env.id,
        operation: { $set: { n: 42 } },
      } as any);
    });
    render(<PhenylDevtoolsPanel recorder={env.recorder} />);
    expect(
      screen.getByRole("columnheader", { name: "origin / head" })
    ).toBeTruthy();
    const data = JSON.parse(screen.getByText(/"origin"/).textContent as string);
    expect(data.origin).toMatchObject({ id: env.id, n: 0 });
    expect(data.head).toMatchObject({ id: env.id, n: 42 });
  });

  it("without includeData: no origin / head column", async () => {
    const env = await setUp();
    render(<PhenylDevtoolsPanel recorder={env.recorder} />);
    expect(
      screen.queryByRole("columnheader", { name: "origin / head" })
    ).toBeNull();
    expect(screen.queryByText(/"origin"/)).toBeNull();
  });
});

describe("PhenylDevtoolsPanel: local transactions (ADR-0020)", () => {
  it("describes a transaction event", async () => {
    const env = await setUp();
    await act(async () => {
      await env.client.transaction((tx: any) => {
        tx.commit({
          entityName: ENTITY,
          id: env.id,
          operation: { $inc: { n: 1 } },
        });
        tx.commit({
          entityName: ENTITY,
          id: env.id,
          operation: { $inc: { n: 2 } },
        });
      });
      await flush();
    });
    render(<PhenylDevtoolsPanel recorder={env.recorder} />);
    expect(
      screen.getByText(new RegExp(`applied 2 commits on ${ENTITY}/${env.id}`))
    ).toBeTruthy();
  });
});
