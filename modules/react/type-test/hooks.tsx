/**
 * Type tests, checked by `tsc --noEmit` (`type-check`); never executed.
 */
import { createClient, createLocalStore } from "@phenylene/sync-client";
import type {
  EntityHandle,
  PhenylClient,
  SyncTransport,
  TransactionResult,
} from "@phenylene/sync-client";
import type { GeneralTypeMap, LocalStateOf } from "@phenylene/interfaces";
import { createReduxPhenylClient } from "@phenylene/redux";
import type { Store as ReduxStore } from "redux";
import {
  createPhenylHooks,
  PhenylProvider,
  useEntity as useGenericEntity,
} from "../src";
import type { PhenylReactClient, PhenylTransactionClient } from "../src";

type User = { id: string; name: string };
type Memo = { id: string; body: string };

interface TM extends GeneralTypeMap {
  entities: { user: { type: User }; memo: { type: Memo } };
  customQueries: {};
  customCommands: {};
  auths: {};
}

type Equals<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
function assertType<T extends true>(): T | void {}

declare const transport: SyncTransport<TM>;
const client = createClient<TM>({ transport });

// PhenylClient satisfies the minimal client interface.
const asReactClient: PhenylReactClient<TM> = client;
void asReactClient;

// So does a plain object (e.g. a future Redux-backed adapter): the
// interface does not require the PhenylClient class.
const store = createLocalStore<TM>();
const plain: PhenylReactClient<TM> = {
  getState: (): LocalStateOf<TM> => store.getState(),
  subscribe: (listener) => store.subscribe(listener),
  entity: <EN extends "user" | "memo">(name: EN, id: string) =>
    client.entity(name, id) as EntityHandle<TM, EN>,
};
void plain;

// The Redux-backed client of @phenylene/redux (ADR-0011) satisfies it too, and
// has the whole public API of PhenylClient (the outcome methods and
// resolveUnknown that usePush / useDelete / useResolveUnknown call).
declare const reduxStore: ReduxStore<any>;
const reduxClient = createReduxPhenylClient<TM>(reduxStore);
const reduxAsReactClient: PhenylReactClient<TM> = reduxClient;
const reduxAsClientApi: Pick<
  PhenylClient<TM>,
  keyof PhenylClient<TM>
> = reduxClient;
void reduxAsReactClient;
void reduxAsClientApi;
export function WithReduxClient() {
  return <PhenylProvider client={reduxClient} />;
}

const hooks = createPhenylHooks<TM, PhenylClient<TM>>();

export function Typed() {
  const user = hooks.useEntity("user", "u1");
  assertType<Equals<typeof user.data, User | undefined>>();
  const memo = hooks.useEntity("memo", "m1");
  assertType<Equals<typeof memo.data, Memo | undefined>>();

  // Unknown entity names are rejected.
  // @ts-expect-error: "unknown" is not an entity name
  hooks.useEntity("unknown", "x");
  // @ts-expect-error: "unknown" is not an entity name
  hooks.useEntities("unknown");

  // Operations are sp2 update operations.
  void user.commit({ $set: { name: "Alice" } });

  const all = hooks.useEntities("user");
  assertType<Equals<typeof all, readonly User[]>>();
  const some = hooks.useEntities("memo", ["m1"]);
  assertType<Equals<typeof some, readonly (Memo | undefined)[]>>();

  // useSyncStatus: an id needs an entity name; a null id is accepted.
  hooks.useSyncStatus();
  hooks.useSyncStatus("user");
  hooks.useSyncStatus("user", "u1");
  hooks.useSyncStatus("user", null);
  // @ts-expect-error: an id without an entity name
  hooks.useSyncStatus(undefined, "u1");
  // @ts-expect-error: "unknown" is not an entity name
  hooks.useSyncStatus("unknown");

  const online = hooks.useSelector((s) => s.network.isOnline);
  assertType<Equals<typeof online, boolean>>();

  // useQuery / useCommand receive the client type given to the factory.
  const q = hooks.useQuery((c) => {
    assertType<Equals<typeof c, PhenylClient<TM>>>();
    return c.pull({ entityName: "user", id: "u1" }).then(() => 1);
  }, []);
  assertType<Equals<typeof q.data, number | undefined>>();
  const [run] = hooks.useCommand((c, name: string) =>
    c.entity("user", "u1").commit({ $set: { name } })
  );
  void run("Bob");
  // @ts-expect-error: wrong argument type
  void run(1);

  // useTransaction (ADR-0020): tx typed with the TypeMap, the value and the
  // arguments inferred.
  const [runTx, txState] = hooks.useTransaction((tx, userId: string) => {
    const u = tx.get("user", userId);
    assertType<Equals<typeof u, User | undefined>>();
    const opId = tx.commit({
      entityName: "memo",
      id: "m1",
      operation: { $set: { body: "x" } },
    });
    assertType<Equals<typeof opId, string>>();
    // @ts-expect-error: "unknown" is not an entity name
    tx.get("unknown", "x");
    return 1 as const;
  });
  void runTx("u1").then((r) => {
    if (r.ok) assertType<Equals<typeof r.data.value, 1>>();
  });
  // @ts-expect-error: wrong argument type
  void runTx(1);
  assertType<
    Equals<typeof txState.data, TransactionResult<TM, 1> | undefined>
  >();
  // The reserved push values are not accepted by the type.
  // @ts-expect-error: only "none" for now
  hooks.useTransaction(() => {}, { push: "atomic" });
  // Both clients have transaction().
  const asTxClient: PhenylTransactionClient<TM> = client;
  const reduxAsTxClient: PhenylTransactionClient<TM> = reduxClient;
  void asTxClient;
  void reduxAsTxClient;

  // @ts-expect-error: the provider of these hooks takes PhenylClient<TM>
  void (<hooks.PhenylProvider client={{} as PhenylReactClient<TM>} />);
  return <hooks.PhenylProvider client={client} />;
}

export function Untyped() {
  // The generic hooks work with any name (GeneralTypeMap).
  const e = useGenericEntity("anything", "x");
  void e.data;
  return <PhenylProvider client={client}>{null}</PhenylProvider>;
}
