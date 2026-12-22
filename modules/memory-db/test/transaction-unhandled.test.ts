/**
 * A refusal of a transaction (ADR-0021) that nobody awaits must not end the
 * process: the transaction reports it. Run in a child process, since an
 * unhandled rejection ends Node.js by default, but not a Vitest worker.
 */
import { spawnSync } from "child_process";
import path from "path";
import { describe, expect, it } from "vitest";

const lib = path.resolve(__dirname, "../lib/index.js");

/** Runs `callback` (source) in a transaction, then `after` it has ended. */
function run(callback: string, after = "") {
  const script = `
    const { createEntityClient } = require(${JSON.stringify(lib)});
    const sleep = (msec) => new Promise((r) => setTimeout(r, msec));
    const item = (id) => ({ entityName: "item", value: { id } });
    const missing = { entityName: "item", id: "none", operation: { $set: { a: 1 } } };
    (async () => {
      const client = createEntityClient();
      await client.insertOne(item("i0"));
      let leaked;
      const e = await client.transaction(async (tx) => {
        leaked = tx;
        ${callback}
      }).then(() => null, (e) => e);
      ${after}
      await sleep(30);
      const { entities } = await client.find({ entityName: "item", where: {} });
      console.log(JSON.stringify({
        message: e && e.message,
        ids: entities.map((entity) => entity.id),
      }));
    })();`;
  const child = spawnSync(process.execPath, ["-e", script], {
    encoding: "utf8",
    env: { ...process.env, NODE_OPTIONS: "" },
  });
  expect(child.stderr).not.toMatch(/UnhandledPromiseRejection|Node\.js v/);
  expect(child.status).toBe(0);
  return { ...JSON.parse(child.stdout), stderr: child.stderr };
}

describe("refusals that nobody awaits", () => {
  it.each([
    ["two parallel calls", `tx.insertOne(item("a")); tx.insertOne(item("b"));`],
    [
      "three parallel calls, one of them failing",
      `tx.updateById(missing); tx.insertOne(item("a")); tx.getDbClient().insertOne(item("b"));`,
    ],
    [
      "parallel calls, then other work",
      `tx.insertOne(item("a")); tx.insertOne(item("b")); await sleep(20);`,
    ],
    [
      "a call still running at the end",
      `tx.push({ entityName: "item", id: "i0", versionId: null, operations: [{ $set: { a: 1 } }, { $set: { a: 2 } }] });`,
    ],
    ["a failing call still running at the end", `tx.updateById(missing);`],
    [
      "a call after a refused one",
      `tx.insertOne(item("a")); tx.insertOne(item("b")); await sleep(5); tx.insertOne(item("c")); await sleep(5);`,
    ],
    [
      "the session client",
      `const s = tx.createSessionClient(); s.get("a"); s.get("b");`,
    ],
    [
      "a nested transaction (tx)",
      `tx.transaction(async () => {}); await sleep(5);`,
    ],
    [
      "a nested transaction (outer client)",
      `client.transaction(async () => {}); await sleep(5);`,
    ],
    ["the outer client", `client.insertAndGet(item("a")); await sleep(5);`],
    [
      "the outer client, by a method that calls another one",
      `client.insertOne(item("a")); client.updateMulti({ entityName: "item", where: {}, operation: {} });`,
    ],
  ])("%s: the transaction rejects, the process goes on", (_, callback) => {
    const { message, ids } = run(callback);
    expect(message).toMatch(/^Transaction: /);
    expect(ids).toEqual(["i0"]);
  });

  it("a failure after the callback has thrown", () => {
    const { message, ids } = run(
      `tx.updateById(missing); throw new Error("app");`
    );
    expect(message).toBe("app");
    expect(ids).toEqual(["i0"]);
  });

  it("a call after the end is logged, since the transaction cannot report it", () => {
    const { message, ids, stderr } = run(
      `await tx.insertOne(item("a"));`,
      `leaked.insertOne(item("late")); leaked.getDbClient().delete({ entityName: "item", where: {} });`
    );
    expect(message).toBe(null);
    expect(ids).toEqual(["i0", "a"]);
    expect(stderr).toMatch(/"insertOne" was called after the transaction/);
    expect(stderr).toMatch(/"delete" was called after the transaction/);
  });
});
