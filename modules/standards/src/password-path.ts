import {
  convertToDotNotationString,
  DocumentPath,
  parseDocumentPath,
} from "sp2";
import { createServerError } from "@phenylene/utils";

import { EncryptFunction } from "./decls.js";

/**
 * The location of the password in a user entity, and how the requests and
 * responses that touch it are rewritten.
 *
 * `passwordPropName` is a DocumentPath, and so is every key of an update
 * operand. The DB clients do not read them the same way:
 *
 * - memory-db applies operations with sp2, which splits a key with
 *   `parseDocumentPath` (`"a.b"`, `"a[0]"`, `"a\\.b"` for a name with a dot,
 *   `".a"` with an empty first name).
 * - mongodb converts a key with `convertToDotNotationString` and MongoDB
 *   splits it at every dot (`".a"` is `a`, `"a\\.b"` is `b` in `a\`, a name
 *   starting with `$` is a positional operator).
 *
 * A key is therefore compared with the password path under both readings
 * (`paths`). When the readings agree about the password (both miss it, or
 * both reach it with the same remaining path) the key is handled; otherwise
 * the request is rejected (BadRequest), so that no DB can store a
 * plaintext password that the other reading would not have encrypted.
 */

type Path = string[];

type Relation =
  /** The key is not on the password path. */
  | { kind: "none" }
  /** The key is the password path or a parent of it; `rest` leads to it. */
  | { kind: "prefix"; rest: Path }
  /** Anything else: below the password, or the two readings disagree. */
  | { kind: "conflict" };

type Container = { [key: string]: unknown };

const hasOwn = (obj: object, key: string) =>
  Object.prototype.hasOwnProperty.call(obj, key);

const isObject = (value: unknown): value is Container =>
  typeof value === "object" && value !== null;

const isPlainObject = (value: unknown): value is Container =>
  isObject(value) && !Array.isArray(value);

/** The path of a DocumentPath as memory-db (sp2) and as mongodb read it. */
function paths(docPath: string): { sp2: Path; mongo: Path } {
  return {
    sp2: parseDocumentPath(docPath).map(String),
    mongo: mongoNames(convertToDotNotationString(docPath)),
  };
}

/**
 * The names of a dot notation as MongoDB reads them. On an array, MongoDB
 * takes a name of ASCII digits as an index, leading zeros included
 * (`"00"` and `"01"` are elements 0 and 1; `"+0"`, `"-0"`, `" 0"` or
 * `"1e0"` are not indexes): such names are compared as the index they
 * denote.
 */
function mongoNames(dotNotation: string): Path {
  return dotNotation
    .split(".")
    .map((name) => (/^\d+$/.test(name) ? name.replace(/^0+(?=\d)/, "") : name));
}

function relateOne(path: Path, password: Path, positional: boolean) {
  const n = Math.min(path.length, password.length);
  for (let i = 0; i < n; i++) {
    const matches =
      path[i] === password[i] || (positional && path[i].startsWith("$"));
    if (!matches) return { kind: "none" as const };
  }
  return path.length <= password.length
    ? { kind: "prefix" as const, rest: password.slice(path.length) }
    : { kind: "below" as const };
}

const samePath = (a: Path, b: Path) =>
  a.length === b.length && a.every((attr, i) => attr === b[i]);

function rejection(message: string) {
  return createServerError(
    `${message} The password can be set only with $set (or $append of an object) at its path or a parent of it, and only with keys that memory-db and MongoDB read the same way. See "passwordPropName" in the README of @phenylene/standards.`,
    "BadRequest"
  );
}

/**
 * Returns a copy of `value` with `fn` applied to the value at `path`
 * (own properties only), or `value` itself when the path is not there or
 * `fn` returns the same value. `fn` returning `undefined` removes it.
 */
function modifyAt(
  value: unknown,
  path: Path,
  fn: (leaf: unknown) => unknown
): unknown {
  if (path.length === 0) return fn(value);
  const [head, ...rest] = path;
  if (!isObject(value) || !hasOwn(value, head)) return value;
  const child = value[head];
  const newChild = modifyAt(child, rest, fn);
  if (newChild === child) return value;
  if (Array.isArray(value)) {
    const copied = value.slice();
    copied[Number(head)] = newChild;
    return copied;
  }
  const copied: Container = { ...value };
  if (newChild === undefined && rest.length === 0) {
    delete copied[head];
  } else {
    copied[head] = newChild;
  }
  return copied;
}

/** Copies `obj` with `key` replaced (or removed with `undefined`). */
function withKey(obj: Container, key: string, value: unknown): Container {
  const copied: Container = { ...obj };
  if (value === undefined) {
    delete copied[key];
  } else {
    copied[key] = value;
  }
  return copied;
}

/**
 * Operators that remove array elements: no password to encrypt, but on a
 * parent of the password path they shift the elements of an array on it
 * (`$pop: {accounts: -1}` moves `accounts[1].password` to the password path
 * `accounts[0].password`).
 */
const ARRAY_REMOVING_OPERATORS = new Set(["$pull", "$pullAll", "$pop"]);

export class PasswordPath {
  private readonly sp2: Path;
  private readonly mongo: Path;

  constructor(readonly docPath: DocumentPath) {
    const { sp2, mongo } = paths(docPath);
    this.sp2 = sp2;
    this.mongo = mongo;
  }

  /** The distinct readings of the password path. */
  private readings(): Path[] {
    return samePath(this.sp2, this.mongo) ? [this.sp2] : [this.sp2, this.mongo];
  }

  private relate(path: { sp2: Path; mongo: Path }): Relation {
    const bySp2 = relateOne(path.sp2, this.sp2, false);
    const byMongo = relateOne(path.mongo, this.mongo, true);
    if (bySp2.kind === "none" && byMongo.kind === "none") {
      // A key with an empty name (`"a..b"`, `"a."`) that would be on the
      // password path without it: a DB may drop or refuse the empty name.
      const nonEmpty = (p: Path) => p.filter((name) => name !== "");
      const hasEmpty = path.sp2.includes("") || path.mongo.includes("");
      if (
        hasEmpty &&
        (relateOne(nonEmpty(path.sp2), this.sp2, false).kind !== "none" ||
          relateOne(nonEmpty(path.mongo), this.mongo, true).kind !== "none")
      ) {
        return { kind: "conflict" };
      }
      return { kind: "none" };
    }
    if (
      bySp2.kind === "prefix" &&
      byMongo.kind === "prefix" &&
      samePath(bySp2.rest, byMongo.rest)
    ) {
      return { kind: "prefix", rest: bySp2.rest };
    }
    return { kind: "conflict" };
  }

  private relateKey(key: string): Relation {
    return this.relate(paths(key));
  }

  /** Encrypts the password in a value to insert. */
  encryptInValue<T>(value: T, encrypt: EncryptFunction): T {
    return this.readings().reduce(
      (v: unknown, path) =>
        modifyAt(v, path, (leaf) => encryptLeaf(leaf, encrypt)),
      value
    ) as T;
  }

  /** Removes the password from an entity of a response. */
  removeFromValue<T>(value: T): T {
    return this.readings().reduce(
      (v: unknown, path) => modifyAt(v, path, () => undefined),
      value
    ) as T;
  }

  /**
   * Encrypts the password in an update operation, or throws a BadRequest
   * for an operation that would write the password in another way.
   */
  encryptInOperation<T extends object>(
    operation: T,
    encrypt: EncryptFunction
  ): T {
    return this.rewriteOperation(operation, {
      leaf: (leaf) => encryptLeaf(leaf, encrypt),
      reject: (message) => {
        throw rejection(message);
      },
      requestSide: true,
    });
  }

  /**
   * Removes the password from an update operation of a response (pulled
   * or pushed operations), as from entities: a key that writes elsewhere
   * than the password path is kept, so applying the operation gives the
   * entity of a response.
   */
  removeFromOperation<T extends object>(operation: T): T {
    return this.rewriteOperation(operation, {
      leaf: () => undefined,
      reject: () => undefined,
      // Renames and removals carry no password: applied to an entity
      // without the password, they give the entity of a response.
      requestSide: false,
    });
  }

  private rewriteOperation<T extends object>(
    operation: T,
    handler: Handler
  ): T {
    const keys = Object.keys(operation);
    // An operation whose first key is not an operator is a $set operand
    // (sp2's `toUpdateOperation`).
    if (keys.length > 0 && !keys[0].startsWith("$")) {
      return this.rewriteSetOperand(operation as Container, handler) as T;
    }
    let result = operation as Container;
    for (const operator of keys) {
      const operand = result[operator];
      if (!isPlainObject(operand)) continue;
      let newOperand: Container;
      if (operator === "$set") {
        newOperand = this.rewriteSetOperand(operand, handler);
      } else if (operator === "$append") {
        newOperand = this.rewriteAppendOperand(operand, handler);
      } else if (operator === "$unset") {
        if (!handler.requestSide) continue;
        newOperand = operand;
        for (const key of Object.keys(operand)) {
          // Unsetting the password or a parent of it is fine; a key below
          // it ("password.", "password[0]") would turn the stored hash into
          // an object (memory-db), and a key read differently is refused
          // as for the other operators.
          if (this.relateKey(key).kind !== "conflict") continue;
          handler.reject(
            `"$unset" of "${key}" is below the password path "${this.docPath}" or read differently by memory-db and MongoDB.`
          );
        }
      } else if (ARRAY_REMOVING_OPERATORS.has(operator)) {
        if (!handler.requestSide) continue;
        newOperand = operand;
        for (const key of Object.keys(operand)) {
          const relation = this.relateKey(key);
          if (
            relation.kind === "none" ||
            (relation.kind === "prefix" && relation.rest.length === 0)
          ) {
            continue;
          }
          handler.reject(
            `"${operator}" on "${key}" would move other values to the password path "${this.docPath}".`
          );
        }
      } else if (operator === "$rename") {
        if (!handler.requestSide) continue;
        newOperand = this.rewriteRenameOperand(operand, handler);
      } else {
        newOperand = operand;
        for (const key of Object.keys(operand)) {
          if (this.relateKey(key).kind === "none") continue;
          handler.reject(
            `"${operator}" cannot be applied to "${key}", which is on the password path "${this.docPath}".`
          );
          newOperand = withKey(newOperand, key, undefined);
        }
      }
      if (newOperand !== operand) {
        result = withKey(result, operator, newOperand);
      }
    }
    return result as T;
  }

  private rewriteSetOperand(operand: Container, handler: Handler): Container {
    let result = operand;
    for (const key of Object.keys(operand)) {
      const relation = this.relateKey(key);
      if (relation.kind === "none") continue;
      if (relation.kind === "conflict") {
        handler.reject(
          `The key "${key}" is read differently by memory-db and MongoDB, or is below the password path "${this.docPath}".`
        );
        result = withKey(result, key, undefined);
        continue;
      }
      const value = operand[key];
      const newValue = modifyAt(value, relation.rest, handler.leaf);
      if (newValue !== value) result = withKey(result, key, newValue);
    }
    return result;
  }

  /**
   * `$append: {key: {name: value}}` sets `name` in the object at `key`:
   * sp2 merges the object (`name` is one property name), mongodb sets
   * `key.name` (MongoDB splits `name` at its dots).
   */
  private rewriteAppendOperand(
    operand: Container,
    handler: Handler
  ): Container {
    let result = operand;
    for (const key of Object.keys(operand)) {
      if (this.relateKey(key).kind === "none") continue;
      const value = operand[key];
      if (!isPlainObject(value)) {
        handler.reject(
          `"$append" on "${key}" needs an object: "${key}" is on the password path "${this.docPath}".`
        );
        result = withKey(result, key, undefined);
        continue;
      }
      const keyPaths = paths(key);
      let newValue = value;
      for (const name of Object.keys(value)) {
        const relation = this.relate({
          sp2: [...keyPaths.sp2, name],
          mongo: [...keyPaths.mongo, ...mongoNames(name)],
        });
        if (relation.kind === "none") continue;
        if (relation.kind === "conflict") {
          handler.reject(
            `"$append" on "${key}" with the property "${name}" is read differently by memory-db and MongoDB, or is below the password path "${this.docPath}".`
          );
          newValue = withKey(newValue, name, undefined);
          continue;
        }
        const leaf = value[name];
        const newLeaf = modifyAt(leaf, relation.rest, handler.leaf);
        if (newLeaf !== leaf) newValue = withKey(newValue, name, newLeaf);
      }
      if (newValue !== value) result = withKey(result, key, newValue);
    }
    return result;
  }

  /**
   * `$rename: {key: name}` moves the value at `key` to `name` in the same
   * object (sp2), or to the dotted path `name` there (mongodb). A rename
   * from or to the password path (or a parent of it) is rejected: it would
   * move a value that was not encrypted to the password, or the password
   * elsewhere. The names are never encrypted.
   */
  private rewriteRenameOperand(
    operand: Container,
    handler: Handler
  ): Container {
    let result = operand;
    for (const key of Object.keys(operand)) {
      const source = paths(key);
      const name = String(operand[key]);
      const target = {
        sp2: [...source.sp2.slice(0, -1), name],
        mongo: [...source.mongo.slice(0, -1), ...mongoNames(name)],
      };
      if (
        this.relate(source).kind === "none" &&
        this.relate(target).kind === "none"
      ) {
        continue;
      }
      handler.reject(
        `"$rename" from "${key}" to "${name}" moves a value from or to the password path "${this.docPath}".`
      );
      result = withKey(result, key, undefined);
    }
    return result;
  }
}

type Handler = {
  /** The new value of the password found in an operand. */
  leaf: (leaf: unknown) => unknown;
  /** Called for an operand key that cannot be handled (may throw). */
  reject: (message: string) => void;
  /**
   * Whether the operation is a request's (rejected when it would move a
   * value to the password path: `$rename`, `$pull` / `$pullAll` / `$pop` on
   * a parent; or `$unset` below it) rather than a response's.
   */
  requestSide: boolean;
};

function encryptLeaf(leaf: unknown, encrypt: EncryptFunction): unknown {
  // As before: an empty password (or none) is left as it is.
  return leaf ? encrypt(leaf as string) : leaf;
}
