import { PhenylError } from "./error.js";

import { Entity } from "./entity.js";
import { GeneralUpdateOperation } from "sp2";
import { Key } from "./utils.js";
import {
  GeneralEntityRestInfoMap,
  ResponseEntity,
  EntityRestInfoMapOf,
} from "./entity-rest-info-map.js";
import {
  GeneralAuthCommandMap,
  AllSessions,
  AuthCommandMapOf,
} from "./auth-command-map.js";
import { GeneralTypeMap } from "./type-map.js";

export type LocalEntityInfo<E extends Entity> = {
  origin: E;
  versionId: string | null;
  commits: Array<GeneralUpdateOperation>;
  head: E | null;
  /**
   * Client-internal operation ids of `commits` (same length and order;
   * ADR-0007). Never sent to the server. Optional: states written by older
   * versions have none, and the sync engine assigns "legacy" ids to them.
   */
  commitIds?: string[];
};

export type LocalEntityInfoById<E extends Entity> = {
  [entityId: string]: LocalEntityInfo<E>;
};

export type LocalEntityState<RM extends GeneralEntityRestInfoMap> = {
  [EN in Key<RM>]: LocalEntityInfoById<ResponseEntity<RM, EN>>;
};

export type UnreachedCommit<EN extends string> = {
  entityName: EN; // "update" key in MongoDB reference
  id: string;
  commitCount: number;
  /**
   * The operation ids of the commits that did not reach the server
   * (ADR-0007). When present, repush sends those of them still in the
   * entity's commits (by id) instead of the first `commitCount` commits.
   */
  commitIds?: string[];
};

export type LocalState<
  RM extends GeneralEntityRestInfoMap,
  AM extends GeneralAuthCommandMap,
> = {
  entities: LocalEntityState<RM>;
  network: {
    requests: Array<string>;
    isOnline: boolean;
  };
  unreachedCommits: UnreachedCommit<Key<RM>>[];
  error?: PhenylError;
  session?: AllSessions<AM> | null;
};

export type LocalStateOf<TM extends GeneralTypeMap> = LocalState<
  EntityRestInfoMapOf<TM>,
  AuthCommandMapOf<TM>
>;

export type GeneralLocalState = LocalStateOf<GeneralTypeMap>;
