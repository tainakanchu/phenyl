/**
 * The request timeouts (`requestTimeoutMs`, ADR-0009) are not run by the
 * sync harness of `@phenylene/redux`: the timed-out push, pull and delete,
 * and their late responses, are run here with and without a recorder,
 * through `createClient` and the Redux-backed client, and must leave the
 * same LocalState, server state and requests (`normalizeForComparison`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AnyAction,
  applyMiddleware,
  combineReducers,
  createStore,
} from "redux";
import { createClient } from "@phenylene/sync-client";
import { createRedux, createReduxPhenylClient } from "@phenylene/redux";
import {
  captureOutcome,
  createSyncServer,
  ENTITY,
  flush,
  normalizeForComparison,
  SyncOutcome,
} from "../../client/test/sync-env";
import { createSyncRecorder, TimelineEntry } from "../src";

const TIMEOUT_MS = 1000;
/** Lets the request timers fire (fake timers: no real waiting, no flakiness). */
const elapse = async () => {
  await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
  await flush();
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
});

async function run(
  frontEnd: "client" | "reduxClient",
  recorded: boolean
): Promise<{ outcomes: SyncOutcome[]; events: readonly TimelineEntry[] }> {
  const env = await createSyncServer({ respondWithOperationIds: true });
  const transport = env.controllable.client;
  let tags = 0;
  let client: any;
  if (frontEnd === "client") {
    client = createClient<any>({
      transport,
      requestTimeoutMs: TIMEOUT_MS,
      createTag: () => `tag-${++tags}`,
    });
  } else {
    const phenylRedux = createRedux<any>({
      client: transport,
      requestTimeoutMs: TIMEOUT_MS,
    });
    const store = createStore(
      combineReducers({
        phenyl: (state: any, action: AnyAction) =>
          phenylRedux.reducer(state, action as any),
      }),
      applyMiddleware(phenylRedux.middleware)
    );
    client = createReduxPhenylClient(store);
  }
  const recorder = recorded
    ? createSyncRecorder(client, { includeData: true })
    : undefined;
  recorder?.subscribe(() => {
    recorder.getEntities();
    recorder.export();
  });
  const outcomes: SyncOutcome[] = [];
  const step = async () => {
    await flush();
    outcomes.push(
      captureOutcome({
        state: () => client.getState(),
        dbClient: env.dbClient,
        controllable: env.controllable,
      })
    );
  };
  const counter = client.entity(ENTITY, env.id);
  await client.useEntities([ENTITY]);
  await counter.follow(env.inserted.entity, env.inserted.versionId);
  await counter.commit({ $inc: { n: 1 } });

  // A push that times out (unknown result), then its late response.
  const pushing = counter.push();
  await flush();
  const push = env.take("push");
  await elapse();
  await pushing;
  await step();
  // A pull that times out, then its late response.
  const pulling = counter.pull().catch((e: unknown) => e);
  await flush();
  const pull = env.take("pull");
  await elapse();
  await pulling;
  await step();
  await push.deliver();
  await step();
  await pull.deliver();
  await step();
  // A push applied in time.
  await counter.commit({ $inc: { n: 10 } });
  const again = counter.push();
  await flush();
  await env.take("push").deliver();
  await again;
  await step();
  // A delete that times out, then its late response.
  const deleting = client.delete({ entityName: ENTITY, id: env.id });
  await flush();
  const del = env.take("delete");
  await elapse();
  await deleting;
  await step();
  await del.deliver();
  await step();
  return { outcomes, events: recorder?.getEvents() ?? [] };
}

describe("request timeouts with a recorder", () => {
  it.each(["client", "reduxClient"] as const)(
    "%s: the same outcomes after every step with and without a recorder",
    async (frontEnd) => {
      const plain = await run(frontEnd, false);
      const recorded = await run(frontEnd, true);
      expect(normalizeForComparison(recorded.outcomes)).toEqual(
        normalizeForComparison(plain.outcomes)
      );
      // Not vacuous: the three timeouts and the late responses were seen.
      const timeouts = recorded.events
        .filter((e) => e.type === "request" && e.phase === "timeout")
        .map((e) => (e as any).method);
      expect(timeouts).toEqual(["push", "pull", "delete"]);
      expect(
        recorded.events.filter(
          (e) => e.type === "unknownBlock" && e.change === "set"
        ).length
      ).toBe(2);
      expect(plain.outcomes.at(-1)!.server).not.toEqual(
        plain.outcomes[0].server
      );
    }
  );
});
