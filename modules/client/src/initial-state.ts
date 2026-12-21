import {
  GeneralTypeMap,
  EntityRestInfoMapOf,
  LocalEntityState,
  LocalStateOf,
} from "@phenylene/interfaces";

/**
 * The empty LocalState: no entity, no unreached commit, online. Shared by the
 * standalone store of this package and the reducer of `@phenylene/redux`
 * (`phenyl/reset`), so both front-ends start from and reset to the same state.
 */
export function createInitialState<
  TM extends GeneralTypeMap,
>(): LocalStateOf<TM> {
  return {
    entities: {} as LocalEntityState<EntityRestInfoMapOf<TM>>,
    unreachedCommits: [],
    network: {
      requests: [],
      isOnline: true,
    },
  };
}
