import { createContext, createElement, useContext } from "react";
import type { ReactNode } from "react";
import type { GeneralTypeMap } from "@phenylene/interfaces";
import type { AnyPhenylReactClient, PhenylReactClient } from "./types.js";

export const PhenylContext = createContext<AnyPhenylReactClient | null>(null);
PhenylContext.displayName = "PhenylContext";

export type PhenylProviderProps<
  C extends AnyPhenylReactClient = AnyPhenylReactClient,
> = {
  client: C;
  children?: ReactNode;
};

/**
 * Makes `client` available to the hooks below it. Accepts any TypeMap's
 * client; `createPhenylHooks<TM, C>().PhenylProvider` is the same component
 * typed to accept only `C`.
 */
export function PhenylProvider(props: PhenylProviderProps) {
  return createElement(
    PhenylContext.Provider,
    { value: props.client },
    props.children
  );
}

/** The client given to the nearest `PhenylProvider`. Throws without one. */
export function usePhenylClient<
  C extends AnyPhenylReactClient = PhenylReactClient<GeneralTypeMap>,
>(): C {
  const client = useContext(PhenylContext);
  if (!client) {
    throw new Error(
      "usePhenylClient: no client. Wrap the component in <PhenylProvider client={client}>."
    );
  }
  return client as C;
}
