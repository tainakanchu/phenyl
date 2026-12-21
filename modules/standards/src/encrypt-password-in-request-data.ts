import { GeneralUserEntityRequestData } from "@phenylene/interfaces";

import { DocumentPath } from "sp2";

import { EncryptFunction } from "./decls.js";
import { PasswordPath } from "./password-path.js";

/**
 * Encrypts the password in the values to insert and in the update
 * operations (including those of a push) of a request to a user entity.
 *
 * `passwordPropName` is a DocumentPath (`"a.b"` is `b` in the object at
 * `a`; `"a\\.b"` is the property named `a.b`). The encrypted value replaces
 * the value at that path. An update operation that would write the password
 * otherwise (another operator, a `$rename`, a key that memory-db and MongoDB
 * read differently) is rejected with a BadRequest `ServerError` (see
 * `PasswordPath`).
 */
export function encryptPasswordInRequestData(
  reqData: GeneralUserEntityRequestData,
  passwordPropName: DocumentPath,
  encrypt: EncryptFunction
): GeneralUserEntityRequestData {
  const passwordPath = new PasswordPath(passwordPropName);
  switch (reqData.method) {
    case "insertOne":
    case "insertAndGet": {
      const { payload } = reqData;
      const value = passwordPath.encryptInValue(payload.value, encrypt);
      if (value === payload.value) return reqData;
      return { ...reqData, payload: { ...payload, value } };
    }
    case "insertMulti":
    case "insertAndGetMulti": {
      const { payload } = reqData;
      const values = payload.values.map((value) =>
        passwordPath.encryptInValue(value, encrypt)
      );
      return { ...reqData, payload: { ...payload, values } };
    }
    case "updateById":
    case "updateMulti":
    case "updateAndGet":
    case "updateAndFetch": {
      const { payload } = reqData;
      const operation = passwordPath.encryptInOperation(
        payload.operation,
        encrypt
      );
      return {
        ...reqData,
        payload: { ...payload, operation },
      } as GeneralUserEntityRequestData;
    }
    case "push": {
      // The pushed operations are encrypted before they are applied and
      // recorded in the entity's versions (and so returned by pull). A
      // resent push (operationIds) is encrypted again to the same operations,
      // as `encrypt` is deterministic (login compares its result).
      const { payload } = reqData;
      const operations = payload.operations.map((operation) =>
        passwordPath.encryptInOperation(operation, encrypt)
      );
      return { ...reqData, payload: { ...payload, operations } };
    }
    default:
      return reqData;
  }
}
