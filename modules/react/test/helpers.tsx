import type { ReactNode } from "react";
import { createClient } from "@phenyl/client";
import type { PhenylClient, SyncTransport } from "@phenyl/client";
import type { GeneralTypeMap } from "@phenyl/interfaces";
import { createPhenylHooks } from "../src";

export type User = { id: string; name: string };
export type Memo = { id: string; body: string };

export interface TestTypeMap extends GeneralTypeMap {
  entities: {
    user: { type: User };
    memo: { type: Memo };
  };
  customQueries: {};
  customCommands: {};
  auths: {};
}

export const hooks = createPhenylHooks<
  TestTypeMap,
  PhenylClient<TestTypeMap>
>();

type Deferred = {
  method: string;
  command: any;
  resolve(value: any): void;
  reject(error: any): void;
};

/**
 * A transport whose push accepts the pushed operations. With `manual`,
 * every push / pull waits until the test settles it (`pending`).
 */
export function createTransport(options: { manual?: boolean } = {}) {
  const pending: Deferred[] = [];
  let version = 1;
  const accept = (command: any) => {
    version++;
    return {
      n: 1,
      hasEntity: 0,
      operations: command.operations,
      versionId: `v${version}`,
    };
  };
  const call = (method: string, command: any, answer: () => any) => {
    if (!options.manual) return Promise.resolve().then(answer);
    return new Promise((resolve, reject) => {
      pending.push({ method, command, resolve, reject });
    });
  };
  const transport = {
    push: (command: any) => call("push", command, () => accept(command)),
    pull: (query: any) => call("pull", query, () => ({ pulled: 0 })),
    login: async () => {
      throw new Error("not used");
    },
    logout: async () => {},
    delete: async () => ({ n: 1 }),
  } as unknown as SyncTransport<TestTypeMap>;
  return { transport, pending, accept };
}

export async function createTestClient(options: { manual?: boolean } = {}) {
  const t = createTransport(options);
  const client = createClient<TestTypeMap>({ transport: t.transport });
  await client.useEntities(["user", "memo"]);
  return { client, ...t };
}

export const alice: User = { id: "u1", name: "Alice" };
export const bob: User = { id: "u2", name: "Bob" };
export const memo: Memo = { id: "m1", body: "" };

export function wrapper(client: PhenylClient<TestTypeMap>) {
  return function Wrapper({ children }: { children?: ReactNode }) {
    return (
      <hooks.PhenylProvider client={client}>{children}</hooks.PhenylProvider>
    );
  };
}

/**
 * Render options with `<StrictMode>` at the root. (A `<StrictMode>` nested
 * in the wrapper double-renders but, in React 19, does not double-invoke
 * effects; the root option does both.)
 */
export function strict(client: PhenylClient<TestTypeMap>) {
  return { wrapper: wrapper(client), reactStrictMode: true };
}

/** Counts renders per name (StrictMode double renders are counted too). */
export function createRenderCounter() {
  const counts: Record<string, number> = {};
  return {
    counts,
    hit(name: string) {
      counts[name] = (counts[name] ?? 0) + 1;
    },
  };
}
