/**
 * Golden tests of the Redux API (docs/compatibility.md): the actions of
 * `ActionCreator`, what dispatching each operation resolves with, and the
 * LocalState after a representative flow. They pin the current behaviour:
 * a change here is a change of the public Redux API.
 */
import { describe, expect, it } from "vitest";
import {
  AnyAction,
  applyMiddleware,
  combineReducers,
  createStore,
  Store,
} from "redux";
import { ActionCreator, createRedux } from "../../src";
import {
  createSyncServer,
  ENTITY,
  networkFailed,
  normalizeForComparison,
} from "../../../client/test/sync-env";

const actions = new ActionCreator<any>();
const session = {
  id: "s1",
  entityName: "user",
  userId: "u1",
  expiredAt: "2100-01-01T00:00:00.000Z",
};
const user = { id: "u1", name: "a" };
const entity = { id: "c1", n: 0 };
const versionDiff = {
  entityName: ENTITY,
  id: "c1",
  versionId: "v2",
  prevVersionId: "v1",
  operation: { $inc: { n: 1 } },
};

/** Each ActionCreator method with arguments, and the action it builds. */
const GOLDEN_ACTIONS: Record<string, [() => any, unknown]> = {
  replace: [
    () => actions.replace({ entities: {} } as any),
    { type: "phenyl/replace", payload: { entities: {} }, tag: "<tag>" },
  ],
  useEntities: [
    () => actions.useEntities([ENTITY]),
    { type: "phenyl/useEntities", payload: [ENTITY], tag: "<tag>" },
  ],
  reset: [() => actions.reset(), { type: "phenyl/reset", tag: "<tag>" }],
  assign: [
    () => actions.assign([{ $set: { "network.isOnline": false } }]),
    {
      type: "phenyl/assign",
      payload: [{ $set: { "network.isOnline": false } }],
      tag: "<tag>",
    },
  ],
  setSession: [
    () => actions.setSession(session as any, user as any),
    {
      type: "phenyl/setSession",
      payload: { session, user },
      tag: "<tag>",
    },
  ],
  unsetSession: [
    () => actions.unsetSession(),
    { type: "phenyl/unsetSession", tag: "<tag>" },
  ],
  follow: [
    () => actions.follow(ENTITY, entity as any, "v1"),
    {
      type: "phenyl/follow",
      payload: { entityName: ENTITY, entity, versionId: "v1" },
      tag: "<tag>",
    },
  ],
  followAll: [
    () => actions.followAll(ENTITY, [entity] as any, { c1: "v1" }),
    {
      type: "phenyl/followAll",
      payload: {
        entityName: ENTITY,
        entities: [entity],
        versionsById: { c1: "v1" },
      },
      tag: "<tag>",
    },
  ],
  unfollow: [
    () => actions.unfollow(ENTITY, "c1"),
    {
      type: "phenyl/unfollow",
      payload: { entityName: ENTITY, id: "c1" },
      tag: "<tag>",
    },
  ],
  delete: [
    () => actions.delete({ entityName: ENTITY, id: "c1" } as any),
    {
      type: "phenyl/delete",
      payload: { entityName: ENTITY, id: "c1" },
      tag: "<tag>",
    },
  ],
  pushAndCommit: [
    () =>
      actions.pushAndCommit({
        entityName: ENTITY,
        id: "c1",
        operation: { $inc: { n: 1 } },
      } as any),
    {
      type: "phenyl/pushAndCommit",
      payload: { entityName: ENTITY, id: "c1", operation: { $inc: { n: 1 } } },
      tag: "<tag>",
    },
  ],
  commit: [
    () =>
      actions.commit({
        entityName: ENTITY,
        id: "c1",
        operation: { $inc: { n: 1 } },
      }),
    {
      type: "phenyl/commit",
      payload: { entityName: ENTITY, id: "c1", operation: { $inc: { n: 1 } } },
      tag: "<tag>",
    },
  ],
  push: [
    () => actions.push({ entityName: ENTITY, id: "c1" } as any),
    {
      type: "phenyl/push",
      payload: { until: -1, entityName: ENTITY, id: "c1" },
      tag: "<tag>",
    },
  ],
  repush: [() => actions.repush(), { type: "phenyl/repush", tag: "<tag>" }],
  commitAndPush: [
    () =>
      actions.commitAndPush({
        entityName: ENTITY,
        id: "c1",
        operation: { $inc: { n: 1 } },
      } as any),
    {
      type: "phenyl/commitAndPush",
      payload: { entityName: ENTITY, id: "c1", operation: { $inc: { n: 1 } } },
      tag: "<tag>",
    },
  ],
  pull: [
    () => actions.pull({ entityName: ENTITY, id: "c1" } as any),
    {
      type: "phenyl/pull",
      payload: { entityName: ENTITY, id: "c1" },
      tag: "<tag>",
    },
  ],
  login: [
    () =>
      actions.login({
        entityName: "user",
        credentials: { email: "a", password: "b" },
      } as any),
    {
      type: "phenyl/login",
      payload: {
        entityName: "user",
        credentials: { email: "a", password: "b" },
      },
      tag: "<tag>",
    },
  ],
  logout: [
    () =>
      actions.logout({
        entityName: "user",
        sessionId: "s1",
        userId: "u1",
      } as any),
    {
      type: "phenyl/logout",
      payload: { entityName: "user", sessionId: "s1", userId: "u1" },
      tag: "<tag>",
    },
  ],
  patch: [
    () => actions.patch(versionDiff as any),
    { type: "phenyl/patch", payload: versionDiff, tag: "<tag>" },
  ],
  online: [() => actions.online(), { type: "phenyl/online" }],
  offline: [() => actions.offline(), { type: "phenyl/offline" }],
  resolveError: [() => actions.resolveError(), { type: "phenyl/resolveError" }],
  resolveUnknown: [
    () => actions.resolveUnknown({ entityName: ENTITY, id: "c1" }, "retry"),
    {
      type: "phenyl/resolveUnknown",
      payload: { entityName: ENTITY, id: "c1", mode: "retry" },
    },
  ],
  // Added by ADR-0020 (a new action type; the existing ones are unchanged).
  commitBatch: [
    () =>
      actions.commitBatch({
        commits: [
          { entityName: ENTITY, id: "c1", operation: { $inc: { n: 1 } } },
        ],
      }),
    {
      type: "phenyl/commitBatch",
      payload: {
        commits: [
          { entityName: ENTITY, id: "c1", operation: { $inc: { n: 1 } } },
        ],
      },
      tag: "<tag>",
    },
  ],
};

/** The action with a string `tag` replaced by "<tag>". */
function withTagPlaceholder(action: any): any {
  if (typeof action?.tag !== "string") return action;
  expect(action.tag.length).toBeGreaterThan(0);
  return { ...action, tag: "<tag>" };
}

describe("golden: actions of ActionCreator", () => {
  it("covers every method of ActionCreator", () => {
    const methods = Object.getOwnPropertyNames(ActionCreator.prototype)
      .filter((name) => name !== "constructor")
      .sort();
    expect(methods).toEqual(Object.keys(GOLDEN_ACTIONS).sort());
  });

  for (const [method, [build, expected]] of Object.entries(GOLDEN_ACTIONS)) {
    it(`${method}`, () => {
      expect(withTagPlaceholder(build())).toStrictEqual(expected);
    });
  }

  it("setSession with a versionId has the key versionId", () => {
    expect(
      withTagPlaceholder(actions.setSession(session as any, user as any, "v1"))
    ).toStrictEqual({
      type: "phenyl/setSession",
      payload: { session, user, versionId: "v1" },
      tag: "<tag>",
    });
  });

  it("setSession with a null versionId has no key versionId", () => {
    expect(
      withTagPlaceholder(
        actions.setSession(session as any, user as any, null as any)
      )
    ).toStrictEqual({
      type: "phenyl/setSession",
      payload: { session, user },
      tag: "<tag>",
    });
  });

  it("each call has a new tag", () => {
    expect(actions.commit({} as any).tag).not.toBe(
      actions.commit({} as any).tag
    );
  });
});

/**
 * A description of what a dispatch returned: `undefined`, or the action's
 * type, keys and (for array payloads) the number of operations.
 */
function shapeOf(value: any): unknown {
  if (value === undefined) return "undefined";
  if (typeof value !== "object" || value === null) return typeof value;
  const shape: Record<string, unknown> = {
    type: value.type,
    keys: Object.keys(value).sort(),
  };
  if (Array.isArray(value.payload))
    shape.payload = `ops[${value.payload.length}]`;
  return shape;
}

async function settle(run: () => any): Promise<unknown> {
  let returned: any;
  try {
    returned = run();
  } catch (e: any) {
    return { threw: e?.message };
  }
  const isPromise = typeof returned?.then === "function";
  try {
    const value = await returned;
    return { promise: isPromise, resolved: shapeOf(value) };
  } catch (e: any) {
    return { promise: isPromise, rejected: e?.message };
  }
}

async function createReduxEnv() {
  const base = await createSyncServer();
  const phenylRedux = createRedux<any>({ client: base.controllable.client });
  const store: Store<any> = createStore(
    combineReducers({ phenyl: phenylRedux.reducer as any }),
    applyMiddleware(phenylRedux.middleware)
  );
  const dispatch = (action: AnyAction): any => store.dispatch(action);
  // Answers every request as it is sent (the real in-memory server).
  const deliverAll = async () => {
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setImmediate(r));
      while (base.controllable.pending.length > 0) {
        await base.controllable.take().deliver();
      }
    }
  };
  return { ...base, store, dispatch, deliverAll };
}

describe("golden: what dispatching each operation returns", () => {
  it("pins the return shape of every phenyl action dispatched to the middleware", async () => {
    const env = await createReduxEnv();
    const { id, inserted } = env;
    const op = { $inc: { n: 1 } };
    const results: Record<string, unknown> = {};
    const record = async (name: string, run: () => any) => {
      const p = settle(run);
      await env.deliverAll();
      results[name] = await p;
    };

    await record("useEntities", () =>
      env.dispatch(actions.useEntities([ENTITY]))
    );
    await record("follow", () =>
      env.dispatch(actions.follow(ENTITY, inserted.entity, inserted.versionId))
    );
    await record("followAll", () =>
      env.dispatch(
        actions.followAll(ENTITY, [inserted.entity], {
          [id]: inserted.versionId,
        })
      )
    );
    await record("commit", () =>
      env.dispatch(actions.commit({ entityName: ENTITY, id, operation: op }))
    );
    await record("push", () =>
      env.dispatch(actions.push({ entityName: ENTITY, id } as any))
    );
    await record("push (nothing to push)", () =>
      env.dispatch(actions.push({ entityName: ENTITY, id } as any))
    );
    await record("commitAndPush", () =>
      env.dispatch(
        actions.commitAndPush({ entityName: ENTITY, id, operation: op } as any)
      )
    );
    await record("pushAndCommit", () =>
      env.dispatch(
        actions.pushAndCommit({ entityName: ENTITY, id, operation: op } as any)
      )
    );
    await record("pull", () =>
      env.dispatch(actions.pull({ entityName: ENTITY, id } as any))
    );
    await record("repush (nothing to push)", () =>
      env.dispatch(actions.repush())
    );
    const prevVersionId =
      env.store.getState().phenyl.entities[ENTITY][id].versionId;
    await record("patch", () =>
      env.dispatch(
        actions.patch({
          entityName: ENTITY,
          id,
          versionId: "patched-version-id-0000",
          prevVersionId,
          operation: op,
        } as any)
      )
    );
    await record("setSession", () =>
      env.dispatch(actions.setSession(session as any))
    );
    await record("setSession (user + versionId)", () =>
      env.dispatch(
        actions.setSession(session as any, user as any, "user-version-id-0000")
      )
    );
    await record("unsetSession", () => env.dispatch(actions.unsetSession()));
    await record("offline", () => env.dispatch(actions.offline()));
    await record("online", () => env.dispatch(actions.online()));
    await record("resolveError", () => env.dispatch(actions.resolveError()));
    await record("resolveUnknown", () =>
      env.dispatch(
        actions.resolveUnknown({ entityName: ENTITY, id }, "discard")
      )
    );
    await record("assign", () =>
      env.dispatch(actions.assign([{ $set: { "network.isOnline": true } }]))
    );
    await record("replace", () =>
      env.dispatch(actions.replace(env.store.getState().phenyl))
    );
    await record("unfollow", () => env.dispatch(actions.unfollow(ENTITY, id)));
    await record("follow (again)", () =>
      env.dispatch(actions.follow(ENTITY, inserted.entity, inserted.versionId))
    );
    await record("delete", () =>
      env.dispatch(actions.delete({ entityName: ENTITY, id } as any))
    );
    await record("login (no such user entity)", () =>
      env.dispatch(
        actions.login({
          entityName: "user",
          credentials: { email: "a", password: "b" },
        } as any)
      )
    );
    await record("logout (no such user entity)", () =>
      env.dispatch(
        actions.logout({
          entityName: "user",
          sessionId: "s1",
          userId: "u1",
        } as any)
      )
    );
    const respond = async (
      name: string,
      method: string,
      response: unknown,
      run: () => any
    ) => {
      const p = settle(run);
      await new Promise((r) => setImmediate(r));
      env.take(method).respondWith(response);
      await env.deliverAll();
      results[name] = await p;
    };
    await respond(
      "login (confirmed)",
      "login",
      {
        ok: 1,
        session,
        user: { id: "u1", name: "a" },
        versionId: "user-version-id-000000",
      },
      () =>
        env.dispatch(
          actions.login({
            entityName: "user",
            credentials: { email: "a", password: "b" },
          } as any)
        )
    );
    await respond("logout (confirmed)", "logout", { ok: 1 }, () =>
      env.dispatch(
        actions.logout({
          entityName: "user",
          sessionId: "s1",
          userId: "u1",
        } as any)
      )
    );
    await record("reset", () => env.dispatch(actions.reset()));
    await record("other action", () => env.dispatch({ type: "other/action" }));

    expect(results).toMatchInlineSnapshot(`
      {
        "assign": {
          "promise": false,
          "resolved": {
            "keys": [
              "payload",
              "tag",
              "type",
            ],
            "payload": "ops[1]",
            "type": "phenyl/assign",
          },
        },
        "commit": {
          "promise": true,
          "resolved": {
            "keys": [
              "payload",
              "tag",
              "type",
            ],
            "payload": "ops[1]",
            "type": "phenyl/assign",
          },
        },
        "commitAndPush": {
          "promise": true,
          "resolved": {
            "keys": [
              "payload",
              "tag",
              "type",
            ],
            "payload": "ops[3]",
            "type": "phenyl/assign",
          },
        },
        "delete": {
          "promise": true,
          "resolved": {
            "keys": [
              "payload",
              "tag",
              "type",
            ],
            "payload": "ops[2]",
            "type": "phenyl/assign",
          },
        },
        "follow": {
          "promise": true,
          "resolved": {
            "keys": [
              "payload",
              "tag",
              "type",
            ],
            "payload": "ops[1]",
            "type": "phenyl/assign",
          },
        },
        "follow (again)": {
          "promise": true,
          "resolved": {
            "keys": [
              "payload",
              "tag",
              "type",
            ],
            "payload": "ops[1]",
            "type": "phenyl/assign",
          },
        },
        "followAll": {
          "promise": true,
          "resolved": {
            "keys": [
              "payload",
              "tag",
              "type",
            ],
            "payload": "ops[1]",
            "type": "phenyl/assign",
          },
        },
        "login (confirmed)": {
          "promise": true,
          "resolved": {
            "keys": [
              "payload",
              "tag",
              "type",
            ],
            "payload": "ops[2]",
            "type": "phenyl/assign",
          },
        },
        "login (no such user entity)": {
          "promise": true,
          "resolved": {
            "keys": [
              "payload",
              "tag",
              "type",
            ],
            "payload": "ops[2]",
            "type": "phenyl/assign",
          },
        },
        "logout (confirmed)": {
          "promise": true,
          "resolved": {
            "keys": [
              "tag",
              "type",
            ],
            "type": "phenyl/reset",
          },
        },
        "logout (no such user entity)": {
          "promise": true,
          "rejected": "No user entity name found: "user"",
        },
        "offline": {
          "promise": true,
          "resolved": {
            "keys": [
              "payload",
              "tag",
              "type",
            ],
            "payload": "ops[1]",
            "type": "phenyl/assign",
          },
        },
        "online": {
          "promise": true,
          "resolved": {
            "keys": [
              "payload",
              "tag",
              "type",
            ],
            "payload": "ops[1]",
            "type": "phenyl/assign",
          },
        },
        "other action": {
          "promise": false,
          "resolved": {
            "keys": [
              "type",
            ],
            "type": "other/action",
          },
        },
        "patch": {
          "promise": true,
          "resolved": {
            "keys": [
              "payload",
              "tag",
              "type",
            ],
            "payload": "ops[1]",
            "type": "phenyl/assign",
          },
        },
        "pull": {
          "promise": true,
          "resolved": {
            "keys": [
              "payload",
              "tag",
              "type",
            ],
            "payload": "ops[1]",
            "type": "phenyl/assign",
          },
        },
        "push": {
          "promise": true,
          "resolved": {
            "keys": [
              "payload",
              "tag",
              "type",
            ],
            "payload": "ops[3]",
            "type": "phenyl/assign",
          },
        },
        "push (nothing to push)": {
          "promise": true,
          "resolved": {
            "keys": [
              "payload",
              "tag",
              "type",
            ],
            "type": "phenyl/push",
          },
        },
        "pushAndCommit": {
          "promise": true,
          "resolved": {
            "keys": [
              "payload",
              "tag",
              "type",
            ],
            "payload": "ops[3]",
            "type": "phenyl/assign",
          },
        },
        "replace": {
          "promise": false,
          "resolved": {
            "keys": [
              "payload",
              "tag",
              "type",
            ],
            "type": "phenyl/replace",
          },
        },
        "repush (nothing to push)": {
          "promise": true,
          "resolved": {
            "keys": [
              "payload",
              "tag",
              "type",
            ],
            "payload": "ops[0]",
            "type": "phenyl/assign",
          },
        },
        "reset": {
          "promise": false,
          "resolved": {
            "keys": [
              "tag",
              "type",
            ],
            "type": "phenyl/reset",
          },
        },
        "resolveError": {
          "promise": true,
          "resolved": {
            "keys": [
              "payload",
              "tag",
              "type",
            ],
            "payload": "ops[1]",
            "type": "phenyl/assign",
          },
        },
        "resolveUnknown": {
          "promise": true,
          "resolved": {
            "keys": [
              "payload",
              "tag",
              "type",
            ],
            "payload": "ops[0]",
            "type": "phenyl/assign",
          },
        },
        "setSession": {
          "promise": true,
          "resolved": {
            "keys": [
              "payload",
              "tag",
              "type",
            ],
            "payload": "ops[1]",
            "type": "phenyl/assign",
          },
        },
        "setSession (user + versionId)": {
          "promise": true,
          "resolved": {
            "keys": [
              "payload",
              "tag",
              "type",
            ],
            "payload": "ops[1]",
            "type": "phenyl/assign",
          },
        },
        "unfollow": {
          "promise": true,
          "resolved": {
            "keys": [
              "payload",
              "tag",
              "type",
            ],
            "payload": "ops[1]",
            "type": "phenyl/assign",
          },
        },
        "unsetSession": {
          "promise": true,
          "resolved": {
            "keys": [
              "payload",
              "tag",
              "type",
            ],
            "payload": "ops[1]",
            "type": "phenyl/assign",
          },
        },
        "useEntities": {
          "promise": true,
          "resolved": {
            "keys": [
              "payload",
              "tag",
              "type",
            ],
            "payload": "ops[1]",
            "type": "phenyl/assign",
          },
        },
      }
    `);
  });
});

describe("golden: the LocalState after a representative flow", () => {
  it("useEntities, follow, commit, push, commit, failed push (snapshot), online, resolveError, push, pull (snapshot)", async () => {
    const env = await createReduxEnv();
    const { id, inserted } = env;
    const state = () => env.store.getState().phenyl;
    await env.dispatch(actions.useEntities([ENTITY]));
    await env.dispatch(
      actions.follow(ENTITY, inserted.entity, inserted.versionId)
    );
    await env.dispatch(
      actions.commit({ entityName: ENTITY, id, operation: { $inc: { n: 1 } } })
    );
    const p1 = env.dispatch(actions.push({ entityName: ENTITY, id } as any));
    await env.deliverAll();
    await p1;
    await env.dispatch(
      actions.commit({
        entityName: ENTITY,
        id,
        operation: { $push: { tags: "a" } },
      })
    );
    const p2 = env.dispatch(actions.push({ entityName: ENTITY, id } as any));
    await new Promise((r) => setImmediate(r));
    env.take("push").fail(networkFailed());
    await p2;
    const afterFailure = structuredClone(state());
    await env.dispatch(actions.online());
    await env.dispatch(actions.resolveError());
    const p3 = env.dispatch(actions.push({ entityName: ENTITY, id } as any));
    await env.deliverAll();
    await p3;
    const p4 = env.dispatch(actions.pull({ entityName: ENTITY, id } as any));
    await env.deliverAll();
    await p4;

    expect(normalizeForComparison([afterFailure, state()] as any))
      .toMatchInlineSnapshot(`
      [
        {
          "entities": {
            "counter": {
              "<v0>": {
                "commitIds": [
                  "<v2>",
                ],
                "commits": [
                  {
                    "$push": {
                      "tags": "a",
                    },
                  },
                ],
                "head": {
                  "id": "<v0>",
                  "n": 1,
                  "tags": [
                    "a",
                  ],
                },
                "origin": {
                  "id": "<v0>",
                  "n": 1,
                  "tags": [],
                },
                "versionId": "<v1>",
              },
            },
          },
          "error": {
            "actionTag": "<v3>",
            "at": "local",
            "message": "Network failed",
            "type": "NetworkFailed",
          },
          "network": {
            "isOnline": false,
            "requests": [],
          },
          "unreachedCommits": [
            {
              "commitCount": 1,
              "commitIds": [
                "<v2>",
              ],
              "entityName": "counter",
              "id": "<v0>",
            },
          ],
        },
        {
          "entities": {
            "counter": {
              "<v0>": {
                "commitIds": [],
                "commits": [],
                "head": null,
                "origin": {
                  "id": "<v0>",
                  "n": 1,
                  "tags": [
                    "a",
                  ],
                },
                "versionId": "<v4>",
              },
            },
          },
          "network": {
            "isOnline": true,
            "requests": [],
          },
          "unreachedCommits": [],
        },
      ]
    `);
  });
});
