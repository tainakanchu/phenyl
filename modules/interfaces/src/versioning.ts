import { GeneralUpdateOperation } from "sp2";
import { Key } from "./utils.js";
import { ProEntity } from "./entity.js";
import { PushCommand } from "./command.js";
import { GeneralEntityMap } from "./entity-rest-info-map.js";

export type EntityVersion = {
  id: string;
  op: string; // stringified GeneralUpdateOperation
  /** The client operation id of a pushed operation (ADR-0012), if sent. */
  opId?: string;
};

export type EntityMetaInfo = {
  versions: Array<EntityVersion>;
  /**
   * The lock of a push of several operations, on a database without
   * transactions, or of any push of a server of 4.x (ADR-0022).
   */
  locked?: {
    /** Compared by every write of the push. None in a lock of 4.x. */
    id?: string;
    /** When the push last wrote, by the clock of the database. */
    renewedAt?: Date;
    /** When another push last looked at the lock, by the same clock. */
    checkedAt?: Date;
    timestamp: string;
    clientHeadVersionId: string | null;
    ops: string[]; // stringified GeneralUpdateOperation
  };
};

export type EntityWithMetaInfo<T extends ProEntity> = T & {
  _PhenylMeta: EntityMetaInfo;
};

// TODO: Remove default type paramater
export type VersionDiff<EN extends string = string> = {
  entityName: EN;
  id: string;
  prevVersionId: string;
  versionId: string;
};

export type GeneralVersionDiff = VersionDiff<string>;

export type SubscriptionRequest = {
  method: "subscribe";
  payload: {
    entityName: string;
    id: string;
  };
  sessionId?: string | null;
};

export type SubscriptionResult = {
  entityName: string;
  id: string;
  result: boolean;
  ttl?: number;
};

export type SubscriptionInfo = {
  entityName: string;
  id: string;
  ttl?: number;
};

export type VersionDiffListener = (versionDiff: VersionDiff) => any;

export interface VersionDiffSubscriber {
  subscribeVersionDiff(listener: VersionDiffListener): any;
}

export interface VersionDiffPublisher {
  publishVersionDiff(versionDiff: VersionDiff): any;
}

/**
 * Validate PushCommand in PhenylEntityClient.
 *
 * When you don't need to pass `EM`(`GeneralEntityMap`), use `GeneralPushValidation` instead.
 */
export type PushValidation<EM extends GeneralEntityMap> = <EN extends Key<EM>>(
  command: PushCommand<EN>,
  entity: EM[EN],
  masterOperations?: GeneralUpdateOperation[] | null
) => void;

/**
 * Validate PushCommand in PhenylEntityClient.
 *
 * When you need to pass `EntityMap`, use `PushValidation` instead.
 */
export type GeneralPushValidation = PushValidation<GeneralEntityMap>;
