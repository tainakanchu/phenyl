import { GeneralUserEntityRequestData } from "@phenyl/interfaces";

import { DocumentPath, getNestedValue, parseDocumentPath } from "sp2";

import { EncryptFunction } from "./decls.js";

type Attribute = string | number;

/**
 * Returns a copy of `obj` with the value at `attributes` replaced by
 * `value`. `attributes` are the parsed DocumentPath of a value read with
 * `getNestedValue`, so every object on the way exists; arrays stay arrays.
 */
function setAt(obj: any, attributes: Attribute[], value: unknown): any {
  if (attributes.length === 0) return value;
  const [head, ...rest] = attributes;
  const child = setAt(obj[head], rest, value);
  if (Array.isArray(obj)) {
    const copied = obj.slice();
    copied[head as number] = child;
    return copied;
  }
  return { ...obj, [head]: child };
}

/**
 * Encrypts the password at `attributes` in `value`, writing the encrypted
 * value to the same path it was read from (never to a new key).
 */
function encryptAt(
  value: any,
  attributes: Attribute[],
  encrypt: EncryptFunction
): any {
  let password: any = value;
  for (const attribute of attributes) {
    if (password == null) return value;
    password = password[attribute];
  }
  return password ? setAt(value, attributes, encrypt(password)) : value;
}

/**
 * Encrypts the password in an update operand: under a key that is the
 * password path itself (`{"a.b": "..."}`) or a path to one of its parents
 * (`{a: {b: "..."}}`), as sp2 and the DB clients apply it. Attributes are
 * compared as strings, so `a.0.b` and `a[0].b` are the same path.
 */
function encryptInOperand(
  operand: any,
  passwordAttributes: Attribute[],
  encrypt: EncryptFunction
): any {
  if (operand == null || typeof operand !== "object") return operand;
  let encrypted = operand;
  for (const key of Object.keys(operand)) {
    const keyAttributes = parseDocumentPath(key);
    if (keyAttributes.length > passwordAttributes.length) continue;
    const isPrefix = keyAttributes.every(
      (attribute, i) => String(attribute) === String(passwordAttributes[i])
    );
    if (!isPrefix) continue;
    const value = encryptAt(
      operand[key],
      passwordAttributes.slice(keyAttributes.length),
      encrypt
    );
    if (value !== operand[key]) {
      encrypted = { ...encrypted, [key]: value };
    }
  }
  return encrypted;
}

/**
 * Encrypts the password in the values to insert and in the update
 * operations of a request to a user entity.
 *
 * `passwordPropName` is a DocumentPath (`"a.b"` is `b` in the object at
 * `a`; `"a\\.b"` is the property named `a.b`). The encrypted value replaces
 * the value at that path, the path `getNestedValue` reads it from.
 */
export function encryptPasswordInRequestData(
  reqData: GeneralUserEntityRequestData,
  passwordPropName: DocumentPath,
  encrypt: EncryptFunction
): GeneralUserEntityRequestData {
  const passwordAttributes = parseDocumentPath(passwordPropName);
  switch (reqData.method) {
    case "insertOne":
    case "insertAndGet": {
      const { payload } = reqData;
      const { value } = payload;
      if (!getNestedValue(value, passwordPropName)) return reqData;
      return {
        ...reqData,
        payload: {
          ...payload,
          value: encryptAt(value, passwordAttributes, encrypt),
        },
      };
    }
    case "insertMulti":
    case "insertAndGetMulti": {
      const { payload } = reqData;
      const values = payload.values.map((value) =>
        encryptAt(value, passwordAttributes, encrypt)
      );
      return { ...reqData, payload: { ...payload, values } };
    }
    case "updateById":
    case "updateMulti":
    case "updateAndGet":
    case "updateAndFetch": {
      const { payload } = reqData;
      const { operation } = payload;
      const keys = Object.keys(operation);
      // An operation whose first key is not an operator is a $set operand
      // (sp2's `toUpdateOperation`).
      const isSetOperand = keys.length > 0 && !keys[0].startsWith("$");
      const operationWithEncryptedPass = isSetOperand
        ? encryptInOperand(operation, passwordAttributes, encrypt)
        : keys.reduce((op: any, operator) => {
            const operand = op[operator];
            const encrypted = encryptInOperand(
              operand,
              passwordAttributes,
              encrypt
            );
            return encrypted === operand
              ? op
              : { ...op, [operator]: encrypted };
          }, operation);
      return {
        ...reqData,
        payload: { ...payload, operation: operationWithEncryptedPass },
      } as GeneralUserEntityRequestData;
    }
    case "push":
      // TODO Implement to encrypt password in push command
      return reqData;

    default:
      return reqData;
  }
}
