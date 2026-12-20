import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  createHttpClient,
  createPhenylRedux,
  createServer,
  createDbClient,
  listenOnEphemeralPort,
} from "../helper";

/**
 * Pushing a password with the sync engine (@phenyl/standards encrypts the
 * pushed operations on the server and strips the password from the
 * operations it returns): the clients stay in sync with the server, by
 * versionId and by every field but the password.
 */
describe("push of a password (StandardUserDefinition)", () => {
  const dbClient = createDbClient();
  const server = createServer(dbClient);
  let clients: Array<ReturnType<typeof createPhenylRedux>>;
  let id: string;

  beforeAll(async () => {
    const port = await listenOnEphemeralPort(server);
    clients = [0, 1].map(() => createPhenylRedux(createHttpClient(port)));
    const http = createHttpClient(port);
    const { entity, versionId } = await http.insertAndGet({
      entityName: "patient",
      value: { name: "A", email: "a@example.com", password: "INIT" },
    });
    id = entity.id;
    for (const { store, actions } of clients) {
      store.dispatch(actions.follow("patient", entity, versionId));
    }
  });

  afterAll(() => {
    server.close();
  });

  const stored = async () =>
    (await dbClient.getDbClient().get({ entityName: "patient", id })) as any;
  const infoOf = (i: number) =>
    clients[i].store.getState().phenyl.entities.patient[id];

  async function push(i: number, operation: object) {
    const { store, actions } = clients[i];
    await store.dispatch(
      actions.commitAndPush({ entityName: "patient", id, operation })
    );
    expect(store.getState().phenyl.error).toBeUndefined();
  }

  async function expectInSync(i: number) {
    const raw = await stored();
    const versions = raw._PhenylMeta.versions;
    const info = infoOf(i);
    expect(info.versionId).toBe(versions[versions.length - 1].id);
    expect(info.commits).toEqual([]);
    const { _PhenylMeta, password, ...serverFields } = raw;
    const { password: localPassword, ...localFields } = info.origin as any;
    expect(localFields).toEqual(serverFields);
    return { raw, localPassword };
  }

  it("stores the hash and keeps the pushing client in sync", async () => {
    await push(0, { $set: { password: "PLAIN-1" } });
    const { raw, localPassword } = await expectInSync(0);
    expect(raw.password).not.toBe("PLAIN-1");
    expect(JSON.stringify(raw)).not.toContain("PLAIN-1");
    // The client keeps the value it committed itself (it is not sent back).
    expect(localPassword).toBe("PLAIN-1");
  });

  it("rebases a stale client on the operations without the password", async () => {
    // Client 1 is still on the inserted version.
    await push(1, { $set: { name: "B" } });
    const { raw, localPassword } = await expectInSync(1);
    expect(raw.name).toBe("B");
    // The password set by client 0 is neither applied as plaintext nor as
    // the hash: client 1 never had it (entities come without it).
    expect(localPassword).toBeUndefined();
  });

  it("keeps pushing and rebasing in sync afterwards", async () => {
    await push(0, { $set: { name: "C" }, $inc: { visits: 1 } });
    await expectInSync(0);
    await push(1, { $set: { password: "PLAIN-2" } });
    const { raw } = await expectInSync(1);
    expect(JSON.stringify(raw)).not.toContain("PLAIN-2");
    await push(0, { $set: { email: "c@example.com" } });
    await expectInSync(0);
  });
});
