import { update, createDocumentPath } from "sp2";
import { GeneralUpdateOperation } from "sp2";
import { createError } from "@phenyl/utils";
import { lastIndexOfEqual, removeAt, removeOne } from "./utils";
import {
  IdUpdateCommand,
  PhenylError,
  Session,
  VersionDiff,
  UnreachedCommit,
  EntityNameOf,
  GeneralTypeMap,
  LocalStateOf,
  GeneralLocalState,
  PushCommandOf,
  ResponseEntityOf,
  UserEntityNameOf,
} from "@phenyl/interfaces";
import { LocalStateFinder } from "./local-state-finder";
import {
  applyVersionDiff,
  commitIdsOf,
  LEGACY_OPERATION_ID_PREFIX,
} from "@phenyl/sync-core";
import { defaultCreateOperationId } from "./operation-id-generator";
import {
  originChangeToOperation,
  toSyncState,
  toVersionDiffInput,
} from "./sync-core-adapter";

type RevertCommand<N extends string> = {
  entityName: N;
  id: string;
  operations: Array<GeneralUpdateOperation>;
};

/** `$unset` of the operation ids (`commitIds`) of an entity info. */
function commitIdsUnset(entityName: string, id: string) {
  return {
    [createDocumentPath("entities", entityName, id, "commitIds")]: "",
  };
}

/**
 * The operation ids of the entity info when they are present and aligned
 * with its commits (same length), else `undefined`. Unlike `commitIdsOf` of
 * `@phenyl/sync-core`, missing ids are `undefined` even with no commits: the
 * public updater then keeps unsetting them (its v4.2.0-compatible output).
 */
function presentAlignedIds(info: {
  commits: GeneralUpdateOperation[];
  commitIds?: string[];
}): string[] | undefined {
  return info.commitIds == null ? undefined : commitIdsOf(info as any);
}

/**
 * `LocalStateUpdater.commit` without unsetting `commitIds`: for callers that
 * keep the operation ids aligned themselves (`commitWithId`). Internal.
 * Error is thrown when no entity is registered.
 */
export function commitWithoutIds<
  TM extends GeneralTypeMap,
  EN extends EntityNameOf<TM>,
>(state: LocalStateOf<TM>, command: IdUpdateCommand<EN>): GeneralUpdateOperation {
  const { entityName, id, operation } = command;
  if (!LocalStateFinder.hasEntity(state, { entityName, id })) {
    throw new Error(
      `LocalStateUpdater.commit(). No entity found. entityName: "${entityName}", id: "${id}".`
    );
  }
  const entity = LocalStateFinder.getHeadEntity(state, { id, entityName });
  const newEntity = update(entity, operation);
  return {
    $push: {
      [createDocumentPath("entities", entityName, id, "commits")]: operation,
    },
    $set: {
      [createDocumentPath("entities", entityName, id, "head")]: newEntity,
    },
  };
}

/**
 *
 */
export class LocalStateUpdater {
  /**
   * Initialize the given entity field.
   */
  static initialize<TM extends GeneralTypeMap, EN extends EntityNameOf<TM>>(
    state: LocalStateOf<TM>,
    entityName: EN
  ): GeneralUpdateOperation {
    return {
      $set: {
        [createDocumentPath("entities", entityName)]: {},
      },
    };
  }
  /**
   * Commit the operation of entity to LocalState.
   * Error is thrown when no entity is registered.
   *
   * Operation ids (ADR-0007): when `commitIds` of the entity is present and
   * aligned with its commits, a fresh legacy id
   * (`LEGACY_OPERATION_ID_PREFIX`) is `$push`ed with the operation, so the
   * ids of the other commits stay aligned (e.g. a commit the server is known
   * to have applied keeps its id: it is not sent again). The legacy id never
   * confirms the commit nor tells it apart from another one: it is compared
   * by deep equality, as before operation ids. A legacy id rather than a
   * trusted one because this output may be dispatched more than once (it is
   * a value): equal trusted ids on two commits would let one confirmation
   * remove both. Otherwise (`commitIds` missing or not aligned) `commitIds`
   * is unset (`$unset`), and the engine relabels the commits with legacy ids.
   */

  static commit<TM extends GeneralTypeMap, EN extends EntityNameOf<TM>>(
    state: LocalStateOf<TM>,
    command: IdUpdateCommand<EN>
  ): GeneralUpdateOperation {
    const { entityName, id } = command;
    // Throws when no entity is registered.
    const op = commitWithoutIds(state, command);
    const info = LocalStateFinder.getEntityInfo(state, { entityName, id });
    if (presentAlignedIds(info) === undefined) {
      return { ...op, $unset: commitIdsUnset(entityName, id) };
    }
    return {
      ...op,
      $push: {
        ...op.$push,
        [createDocumentPath("entities", entityName, id, "commitIds")]:
          LEGACY_OPERATION_ID_PREFIX + defaultCreateOperationId(),
      },
    };
  }

  /**
   * Revert the already applied commit.
   * Error is thrown when no entity is registered.
   *
   * For each operation, the last deep-equal commit is removed. When
   * `commitIds` of the entity is present and aligned with its commits, the
   * ids at the removed positions are removed as well (`$set`), so the other
   * commits keep their ids; otherwise `commitIds` is unset, as by `commit`.
   * Reverting a commit while a push of the entity is in flight is
   * unsupported (see docs/synchronization.md).
   */
  static revert<TM extends GeneralTypeMap, EN extends EntityNameOf<TM>>(
    state: LocalStateOf<TM>,
    command: RevertCommand<EN>
  ): GeneralUpdateOperation {
    const { entityName, id, operations } = command;

    if (
      !LocalStateFinder.hasEntity(state, {
        entityName,
        id,
      })
    ) {
      throw new Error(
        `LocalStateUpdater.revert(). No entity found. entityName: "${entityName}", id: "${id}".`
      );
    }

    const entityInfo = LocalStateFinder.getEntityInfo(state, {
      id,
      entityName,
    });
    let commits = entityInfo.commits;
    let commitIds = presentAlignedIds(entityInfo);
    for (const op of operations) {
      // The same choice as `removeOne` (the last deep-equal commit).
      const idx = lastIndexOfEqual(commits, op);
      commits = removeAt(commits, idx);
      if (commitIds !== undefined) commitIds = removeAt(commitIds, idx);
    }
    const restoredHead = update(entityInfo.origin, ...commits);
    const $set = {
      [createDocumentPath("entities", entityName, id, "commits")]: commits,
      [createDocumentPath("entities", entityName, id, "head")]: restoredHead,
    };
    if (commitIds === undefined) {
      return { $set, $unset: commitIdsUnset(entityName, id) };
    }
    return {
      $set: {
        ...$set,
        [createDocumentPath("entities", entityName, id, "commitIds")]:
          commitIds,
      },
    };
  }

  /**
   * Register the entity info into LocalState.
   * Overwrite if already exists.
   */
  static follow<TM extends GeneralTypeMap, EN extends EntityNameOf<TM>>(
    state: LocalStateOf<TM>,
    entityName: EN,
    entity: ResponseEntityOf<TM, EN>,
    versionId: string | undefined | null
  ): GeneralUpdateOperation {
    return {
      $set: {
        [createDocumentPath("entities", entityName, entity.id)]: {
          origin: entity,
          versionId,
          commits: [],
          head: null,
        },
      },
    };
  }

  /**
   * Replace the origin and versionId of a followed entity with the given
   * entity, keeping its local commits (and their `commitIds`) on top: the
   * follow of the user by setSession / login when the user entity has
   * commits. Returns `undefined` when the commits cannot be applied to the
   * new origin (sp2 throws): the caller then keeps the entity info as it is.
   * Throws when the entity is not followed.
   */
  static rebaseFollowed<TM extends GeneralTypeMap, EN extends EntityNameOf<TM>>(
    state: LocalStateOf<TM>,
    entityName: EN,
    entity: ResponseEntityOf<TM, EN>,
    versionId: string | undefined | null
  ): GeneralUpdateOperation | undefined {
    const { commits } = LocalStateFinder.getEntityInfo(state, {
      entityName,
      id: entity.id,
    });
    let head: unknown = null;
    if (commits.length > 0) {
      try {
        head = update(entity as any, ...commits);
      } catch {
        return undefined;
      }
    }
    const path = (key: string) =>
      createDocumentPath("entities", entityName, entity.id, key);
    return {
      $set: {
        [path("origin")]: entity,
        [path("versionId")]: versionId,
        [path("head")]: head,
      },
    };
  }

  /**
   * Remove the entity info from LocalState.
   */
  static unfollow<TM extends GeneralTypeMap, EN extends EntityNameOf<TM>>(
    state: LocalStateOf<TM>,
    entityName: EN,
    id: string
  ): GeneralUpdateOperation {
    return {
      $unset: {
        [createDocumentPath("entities", entityName, id)]: "",
      },
    };
  }

  /**
   * Push network request promise.
   */
  static addUnreachedCommits<
    TM extends GeneralTypeMap,
    EN extends EntityNameOf<TM>
  >(
    state: LocalStateOf<TM>,
    commit: UnreachedCommit<EN>
  ): GeneralUpdateOperation {
    const { entityName, id, commitCount } = commit;
    const enqueuedCount = state.unreachedCommits
      .filter((c) => c.entityName === entityName && c.id === id)
      .reduce((acc, c) => acc + c.commitCount, 0);

    if (commitCount <= enqueuedCount) {
      return {};
    }

    return {
      $push: {
        [createDocumentPath("unreachedCommits")]: {
          entityName,
          id,
          commitCount: commitCount - enqueuedCount,
        },
      },
    };
  }

  /**
   * Remove network request promise from the request queue.
   */
  static removeUnreachedCommits<
    TM extends GeneralTypeMap,
    EN extends EntityNameOf<TM>
  >(
    state: LocalStateOf<TM>,
    commit: UnreachedCommit<EN>
  ): GeneralUpdateOperation {
    return {
      $pull: {
        [createDocumentPath("unreachedCommits")]: {
          $in: [commit],
        },
      },
    };
  }

  /**
   * clear unreached commits by entityName and entityId
   */
  static clearUnreachedCommitsByEntityInfo<
    TM extends GeneralTypeMap,
    // Unused, kept for API compatibility (explicit type arguments).
    // oxlint-disable-next-line no-unused-vars
    EN extends EntityNameOf<TM>
  >(
    state: LocalStateOf<TM>,
    entityName: string,
    id: string
  ): GeneralUpdateOperation {
    return {
      $pull: {
        [createDocumentPath("unreachedCommits")]: {
          entityName,
          id,
        },
      },
    };
  }

  /**
   * Push network request promise.
   */
  static networkRequest(
    state: GeneralLocalState,
    tag: string
  ): GeneralUpdateOperation {
    return {
      $push: {
        [createDocumentPath("network", "requests")]: tag,
      },
    };
  }

  /**
   * Remove network request promise from the request queue.
   */
  static removeNetworkRequest(
    state: GeneralLocalState,
    tag: string
  ): GeneralUpdateOperation {
    return {
      $set: {
        [createDocumentPath("network", "requests")]: removeOne(
          state.network.requests,
          tag
        ),
      },
    };
  }

  /**
   * Apply the given VersionDiff as a patch.
   * If the diff's prevVersionId isn't equal to registered versionId, or the
   * diff carries no operation, no operation is returned.
   * If it equals, the diff's operation is applied to origin, versionId is
   * updated and the local commits are re-applied on top (head).
   * Delegates to `applyVersionDiff` of `@phenyl/sync-core`.
   * Error is thrown when no entity is registered.
   */
  static patch<TM extends GeneralTypeMap, EN extends EntityNameOf<TM>>(
    state: LocalStateOf<TM>,
    versionDiff: VersionDiff<EN>
  ): GeneralUpdateOperation {
    const { entityName, id } = versionDiff;
    const entityInfo = LocalStateFinder.getEntityInfo(state, {
      id,
      entityName,
    });
    const { state: next, outcome } = applyVersionDiff(
      toSyncState(entityInfo),
      toVersionDiffInput(versionDiff)
    );
    if (outcome.type !== "applied") {
      return {};
    }
    return originChangeToOperation(entityName, id, next);
  }

  /**
   * Apply the master commits.
   * If local commits exist, apply them after master commits.
   */
  static rebase<TM extends GeneralTypeMap, EN extends EntityNameOf<TM>>(
    state: LocalStateOf<TM>,
    pushCommand: PushCommandOf<TM, EN>
  ): GeneralUpdateOperation {
    const { entityName, id, versionId, operations } = pushCommand;
    const entityInfo = LocalStateFinder.getEntityInfo(state, {
      id,
      entityName,
    });
    const newOrigin = update(entityInfo.origin, ...operations);
    const newHead =
      entityInfo.commits.length > 0
        ? update(newOrigin, ...entityInfo.commits)
        : null;
    return {
      $set: {
        [createDocumentPath("entities", entityName, id, "origin")]: newOrigin,
        [createDocumentPath(
          "entities",
          entityName,
          id,
          "versionId"
        )]: versionId,
        [createDocumentPath("entities", entityName, id, "head")]: newHead,
      },
    };
  }

  /**
   * Apply the master commits, then apply the given local commits.
   *
   * @deprecated No longer used by the middleware, which uses
   * `applyPushResult` of `@phenyl/sync-core` instead. This function does not
   * check that `localCommits` is a prefix of the local commits nor that the
   * versionId is unchanged since the push was sent (see
   * test/spec/sync-reliability*.test.ts [H3] [H9]).
   */
  static synchronize<TM extends GeneralTypeMap, EN extends EntityNameOf<TM>>(
    state: LocalStateOf<TM>,
    pushCommand: PushCommandOf<TM, EN>,
    localCommits: GeneralUpdateOperation[]
  ): GeneralUpdateOperation {
    const { entityName, id, operations, versionId } = pushCommand;
    const entityInfo = LocalStateFinder.getEntityInfo(state, {
      id,
      entityName,
    });
    const newOrigin = update(entityInfo.origin, ...operations, ...localCommits); // assert(localCommits.length === 0 || entityInfo.commits[0] === localCommits[0])

    const newCommits = entityInfo.commits.slice(localCommits.length);
    const newHead =
      newCommits.length > 0 ? update(newOrigin, ...newCommits) : null;
    return {
      $set: {
        [createDocumentPath("entities", entityName, id)]: {
          origin: newOrigin,
          versionId,
          commits: newCommits,
          head: newHead,
        },
      },
    };
  }

  /**
   * Register all the entities into LocalState.
   * NOTICE: if returned type of this.follow() changes, this implementation must be changed.
   */
  static followAll<TM extends GeneralTypeMap, EN extends EntityNameOf<TM>>(
    state: LocalStateOf<TM>,
    entityName: EN,
    entities: ResponseEntityOf<TM, EN>[],
    versionsById: {
      [entityId: string]: string;
    }
  ): GeneralUpdateOperation {
    const $setOp = {};

    for (const entity of entities) {
      // Own properties only (an id such as "constructor" is an id like any other).
      const versionId = Object.prototype.hasOwnProperty.call(
        versionsById,
        entity.id
      )
        ? versionsById[entity.id]
        : (undefined as any);
      const operation = this.follow(state, entityName, entity, versionId);
      Object.assign($setOp, operation.$set);
    }

    return {
      $set: $setOp,
    };
  }

  /**
   * Set session.
   */
  static setSession<TM extends GeneralTypeMap, UN extends UserEntityNameOf<TM>>(
    state: LocalStateOf<TM>,
    session: Session<UN>,
    user: ResponseEntityOf<TM, UN> | undefined | null,
    versionId?: string | undefined | null
  ): GeneralUpdateOperation {
    const { entityName } = session;
    const operation = {
      $set: {
        session,
      },
    };

    if (user != null && versionId != null) {
      const followOp = this.follow(state, entityName, user, versionId);
      Object.assign(operation.$set, followOp.$set);
    }

    return operation;
  }

  /**
   * Remove session.
   */
  static unsetSession(): GeneralUpdateOperation {
    return {
      $unset: {
        session: "",
      },
    };
  }

  /**
   * Set Error.
   */
  static error(
    e: Error | PhenylError<Object>,
    actionTag: string
  ): GeneralUpdateOperation {
    const err = createError(e);
    return {
      $set: {
        error: {
          type: err.type,
          at: err.at,
          message: err.message,
          actionTag,
        },
      },
    };
  }

  /**
   * Set network state Online.
   */
  static online(): GeneralUpdateOperation {
    return {
      $set: {
        [createDocumentPath("network", "isOnline")]: true,
      },
    };
  }

  /**
   * Set network state Offline.
   */
  static offline(): GeneralUpdateOperation {
    return {
      $set: {
        [createDocumentPath("network", "isOnline")]: false,
      },
    };
  }

  /**
   * Unset error.
   */
  static resolveError(): GeneralUpdateOperation {
    return {
      $unset: {
        [createDocumentPath("error")]: "",
      },
    };
  }
}
