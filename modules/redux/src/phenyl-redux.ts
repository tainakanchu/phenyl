import { GeneralTypeMap } from "@phenylene/interfaces";
import { createMiddleware, MiddlewareOptions } from "./middleware.js";
import { createReducer, PhenylReducerFunction } from "./reducer.js";
import { ActionCreator } from "./action-creator.js";
import {
  createReduxPhenylClient,
  ReduxPhenylClient,
  ReduxStoreLike,
} from "./redux-client.js";

export function createPhenylRedux<TM extends GeneralTypeMap>(
  options: MiddlewareOptions<TM>
) {
  return {
    middleware: createMiddleware(options),
    reducer: createReducer<TM>(),
    actions: new ActionCreator<TM>(),
    /**
     * The Redux-backed client (`createReduxPhenylClient`) of `reduxStore`,
     * over the phenyl middleware of this `storeKey` (ADR-0011).
     */
    connect: (reduxStore: ReduxStoreLike): ReduxPhenylClient<TM> =>
      createReduxPhenylClient<TM>(reduxStore, { storeKey: options.storeKey }),
  };
}

/**
 * Deprecated.
 * Use `createPhenylRedux()`
 */
export class PhenylRedux<TM extends GeneralTypeMap> {
  createMiddleware() {
    return createMiddleware;
  }
  get reducer(): PhenylReducerFunction<TM> {
    return createReducer<TM>();
  }
  get actions(): ActionCreator<TM> {
    return new ActionCreator<TM>();
  }
}
