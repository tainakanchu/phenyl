import { visitEntitiesInResponseData } from "@phenylene/utils";
import { GeneralUpdateOperation } from "sp2";

import { Entity, GeneralUserEntityResponseData } from "@phenylene/interfaces";

import { PasswordPath } from "./password-path.js";

/**
 * Removes the password from the entities of a response and from the update
 * operations of a pull / push result (the operations applied since the
 * client's version, which a client applies to its entity).
 */
export function removePasswordFromResponseData(
  resData: GeneralUserEntityResponseData,
  passwordPropName: string
): GeneralUserEntityResponseData {
  const passwordPath = new PasswordPath(passwordPropName);
  const withoutPassword = visitEntitiesInResponseData(
    resData,
    (entity: Entity) => passwordPath.removeFromValue(entity)
  ) as GeneralUserEntityResponseData;
  if (withoutPassword.type !== "pull" && withoutPassword.type !== "push") {
    return withoutPassword;
  }
  const payload = withoutPassword.payload as {
    operations?: GeneralUpdateOperation[];
  };
  if (!Array.isArray(payload.operations)) return withoutPassword;
  const operations = payload.operations.map((operation) =>
    passwordPath.removeFromOperation(operation)
  );
  if (
    operations.every((operation, i) => operation === payload.operations![i])
  ) {
    return withoutPassword;
  }
  return {
    ...withoutPassword,
    payload: { ...payload, operations },
  } as GeneralUserEntityResponseData;
}

export function removePasswordFromResponseEntity(
  entity: Entity,
  passwordPropName: string
): Entity {
  return new PasswordPath(passwordPropName).removeFromValue(entity);
}
