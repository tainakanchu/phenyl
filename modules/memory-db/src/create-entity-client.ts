import { EntityState, GeneralEntityMap } from "@phenylene/interfaces";
import {
  PhenylEntityClient,
  PhenylEntityClientOptions,
} from "@phenylene/central-state";

import { PhenylMemoryDbClient } from "./phenyl-memory-db-client.js";

export type MemoryClientOptions<M extends GeneralEntityMap> = {
  entityState?: EntityState<M>;
} & PhenylEntityClientOptions<M>;

export function createEntityClient<M extends GeneralEntityMap>(
  params: MemoryClientOptions<M> = {}
): PhenylMemoryDbEntityClient<M> {
  return new PhenylMemoryDbEntityClient(params);
}

export class PhenylMemoryDbEntityClient<
  M extends GeneralEntityMap,
> extends PhenylEntityClient<M> {
  // Narrows the type of the property that PhenylEntityClient's constructor
  // sets; no field is emitted.
  declare dbClient: PhenylMemoryDbClient<M>;

  get entityState(): EntityState<M> {
    return this.dbClient.entityState;
  }

  constructor(options: MemoryClientOptions<M> = {}) {
    const entityState =
      options.entityState ||
      ({
        pool: {},
      } as EntityState<M>);
    const dbClient = new PhenylMemoryDbClient({ entityState });
    super(dbClient, options);
  }

  toJSON(): {
    entityState: EntityState<M>;
  } {
    return {
      entityState: this.entityState,
    };
  }
}
