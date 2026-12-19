import {
  allUpdateOperators,
  GeneralUpdateOperation,
  mergeUpdateOperations,
  normalizeUpdateOperation,
  parseDocumentPath,
} from "sp2";
import deepEqual from "fast-deep-equal";

/**
 * Conflict detection between local operations and operations that came
 * from the server (ADR-0015). Pure and informational: nothing here decides
 * which side wins. The server applies operations in the order it receives
 * them (a push is applied on top of the latest version); these functions
 * only tell an application whether its local operations touched the same
 * part of the document as concurrent operations of others.
 */

/** What `classifyRebase` found. */
export type RebaseClassification =
  /** Local and foreign operations touched overlapping paths. */
  | { kind: "samePath"; paths: string[] }
  /** Foreign operations were rebased under the local ones without overlap. */
  | { kind: "rebased" };

/**
 * The document paths an update operation changes, in dot notation with
 * array indices as segments (`a[0].b` is `a.0.b`), in the order of first
 * appearance and without duplicates. A segment that contains a dot, a
 * backslash or a bracket has it escaped with a backslash (`a\\.b` is the
 * single key "a.b", `c\\[0\\]` the key "c[0]").
 *
 * - A bare operand (no operator) is a `$set`.
 * - Every sp2 update operator (`allUpdateOperators`: `$set`, `$inc`,
 *   `$push`, `$pull`, `$unset`, `$append`, ...) changes the paths of its
 *   operand keys. Other `$` keys (e.g. a query's `$and`) change nothing.
 * - `$rename: { "a.b": "c" }` changes `a.b` and the renamed field `a.c`:
 *   sp2's value is a literal key under the same parent, not a path
 *   (`{ "a.b": "x.y" }` gives the key "x.y" of `a`, `a.x\\.y`).
 *
 * Malformed input (not an object, an operand that is not a plain object or
 * cannot be read, a path that cannot be parsed, has a non-numeric index or
 * a malformed bracket such as `a[`) contributes nothing; this never
 * throws.
 */
export function changedPaths(operation: GeneralUpdateOperation): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (segments: string[]) => {
    const path = formatSegments(segments);
    if (path === "" || seen.has(path)) return;
    seen.add(path);
    out.push(path);
  };
  if (operation == null || typeof operation !== "object") return out;
  const keys = attempt(() => Object.keys(operation));
  if (keys === undefined) return out;
  const hasOperator = keys.some((key) => key.startsWith("$"));
  const operators = hasOperator
    ? keys.filter((key) => UPDATE_OPERATORS.has(key))
    : ["$set"];
  for (const operator of operators) {
    // An operand that cannot be read (a getter or a proxy that throws)
    // contributes nothing; the paths of the other operands are kept.
    const paths = attempt(() =>
      operandPaths(
        operator,
        hasOperator
          ? (operation as Record<string, unknown>)[operator]
          : operation
      )
    );
    paths?.forEach(add);
  }
  return out;
}

/** The paths (segments) that one operator's operand changes; may throw. */
function operandPaths(operator: string, operand: unknown): string[][] {
  const out: string[][] = [];
  if (operand == null || typeof operand !== "object") return out;
  if (Array.isArray(operand)) return out;
  for (const docPath of Object.keys(operand)) {
    const segments = segmentsOf(docPath);
    if (segments === undefined) continue;
    out.push(segments);
    if (operator === "$rename") {
      const renamed = (operand as Record<string, unknown>)[docPath];
      if (typeof renamed === "string" && renamed !== "") {
        out.push([...segments.slice(0, -1), renamed]);
      }
    }
  }
  return out;
}

function attempt<T>(get: () => T): T | undefined {
  try {
    return get();
  } catch {
    return undefined;
  }
}

const UPDATE_OPERATORS: ReadonlySet<string> = new Set(allUpdateOperators);

/**
 * The segments of a document path as sp2 reads it (`parseDocumentPath`),
 * indices as strings, or `undefined` when unparsable (including a
 * non-numeric index, which sp2 reads as `NaN`).
 */
function segmentsOf(docPath: string): string[] | undefined {
  if (!hasWellFormedBrackets(docPath)) return undefined;
  try {
    const segments = parseDocumentPath(docPath);
    if (!Array.isArray(segments) || segments.length === 0) return undefined;
    const out: string[] = [];
    for (const segment of segments) {
      if (typeof segment === "number") {
        if (!Number.isInteger(segment) || segment < 0) return undefined;
        out.push(String(segment));
      } else if (typeof segment === "string") {
        out.push(segment);
      } else {
        return undefined;
      }
    }
    return out;
  } catch {
    return undefined;
  }
}

/**
 * Whether every bracket of a document path is an index (`[` digits `]`,
 * followed by the end, `.` or `[`). sp2 reads a malformed one leniently
 * (`a[` as `a.""`, `a[0` as `a.0`, `a[0]b` as the key "0]b" of `a`),
 * which would report a path the operation may not change.
 */
function hasWellFormedBrackets(docPath: string): boolean {
  return /^(?:[^[\]]|\[\d+\](?=$|[.[]))*$/.test(docPath);
}

/**
 * Dot notation of segments: dots, backslashes and brackets in a segment
 * escaped (a `$rename` target "c[0]" is the literal key, not `c.0`).
 */
function formatSegments(segments: readonly string[]): string {
  return segments.map((s) => s.replace(/[\\.[\]]/g, "\\$&")).join(".");
}

/**
 * The segments of a path in dot notation (`formatSegments`; also a
 * document path: `a[0]` is `a.0`): a backslash escapes the next character,
 * an unescaped `.` separates segments. `undefined` when malformed (a
 * non-numeric index, an unclosed bracket, text right after `]`).
 */
function parseDotted(path: string): string[] | undefined {
  const out: string[] = [];
  let current = "";
  let i = 0;
  while (i < path.length) {
    const c = path[i];
    if (c === "\\" && i + 1 < path.length) {
      current += path[i + 1];
      i += 2;
    } else if (c === ".") {
      out.push(current);
      current = "";
      i++;
    } else if (c === "[") {
      const end = path.indexOf("]", i);
      if (end < 0) return undefined;
      const index = path.slice(i + 1, end);
      if (!/^\d+$/.test(index)) return undefined;
      out.push(current);
      current = String(Number(index));
      i = end + 1;
      if (i < path.length && path[i] !== "." && path[i] !== "[") {
        return undefined;
      }
    } else {
      current += c;
      i++;
    }
  }
  out.push(current);
  return out;
}

/**
 * Whether two paths (dot notation, as returned by `changedPaths`; document
 * paths are normalized too) designate overlapping parts of a document: the
 * same path, or one is a prefix of the other by whole segments (`a.b`
 * overlaps `a.b.c` and `a`, but not `a.bc`; the escaped `a\\.b` is one
 * segment and overlaps neither `a` nor `a.b`).
 */
export function pathsOverlap(a: string, b: string): boolean {
  const x = normalizedSegments(a);
  const y = normalizedSegments(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) {
    if (x[i] !== y[i]) return false;
  }
  return true;
}

function normalizedSegments(path: string): string[] {
  return parseDotted(path) ?? [path];
}

/**
 * The paths of `local` operations and of `remote` operations that overlap
 * (`pathsOverlap`) a path of the other side: both sides' paths, sorted and
 * without duplicates. Empty when the two sides touch disjoint parts of the
 * document (then they commute, see the property test). Symmetric.
 */
export function overlappingPaths(
  local: readonly GeneralUpdateOperation[],
  remote: readonly GeneralUpdateOperation[]
): string[] {
  const localPaths = unique(local.flatMap((op) => changedPaths(op)));
  const remotePaths = unique(remote.flatMap((op) => changedPaths(op)));
  const out = new Set<string>();
  for (const l of localPaths) {
    for (const r of remotePaths) {
      if (pathsOverlap(l, r)) {
        out.add(l);
        out.add(r);
      }
    }
  }
  return [...out].sort();
}

function unique(paths: string[]): string[] {
  return [...new Set(paths)];
}

/**
 * `incoming` (operations from the server: a push result's `operations`, a
 * pull's `operations`, a VersionDiff's `operation`) without the client's
 * own operations echoed back (`own`: operations the client has sent, whose
 * application the server may report together with those of others).
 *
 * The own operations are removed as an ordered subsequence: the server
 * applies the operations of one client in the order it sent them (own
 * operations that `incoming` does not contain are skipped).
 * Operations are compared normalized (a bare operand is a `$set`) and as
 * JSON copies (what came over the wire). An incoming operation equal to
 * the merge of the own operations (a VersionDiff of a multi-operation push
 * carries one merged operation) is removed too.
 *
 * Operations are matched by value, not by identity: a foreign operation
 * equal to an own one is removed as if it were the echo (two clients that
 * both `$inc` the same field once). So `own` must hold only operations
 * that `incoming` may really contain (the caller knows: a push result's
 * `operations` precede the push and contain own operations only when the
 * push may resend some; a pull or a VersionDiff may contain any sent
 * operation). Within that window, an identical foreign operation is still
 * taken as own and not reported.
 */
export function removeOwnOperations(
  incoming: readonly GeneralUpdateOperation[],
  own: readonly GeneralUpdateOperation[]
): GeneralUpdateOperation[] {
  if (own.length === 0) return [...incoming];
  const ownKeys = own.map(canonicalOf);
  const merged = own.length > 1 ? mergedCanonicalOf(own) : undefined;
  const out: GeneralUpdateOperation[] = [];
  let next = 0;
  for (const op of incoming) {
    const key = canonicalOf(op);
    if (key !== undefined) {
      // The next own operation in order that it equals: own operations the
      // incoming ones do not contain (e.g. applied before their base) are
      // skipped.
      let match = next;
      while (match < ownKeys.length && !deepEqual(key, ownKeys[match])) match++;
      if (match < ownKeys.length) {
        next = match + 1;
        continue;
      }
      if (merged !== undefined && deepEqual(key, merged)) continue;
    }
    out.push(op);
  }
  return out;
}

/** The normalized JSON copy of an operation; `undefined` when impossible. */
function canonicalOf(op: GeneralUpdateOperation): unknown {
  try {
    return JSON.parse(JSON.stringify(normalizeUpdateOperation(op as any)));
  } catch {
    return undefined;
  }
}

function mergedCanonicalOf(ops: readonly GeneralUpdateOperation[]): unknown {
  try {
    return canonicalOf(mergeUpdateOperations(...(ops as any[])));
  } catch {
    return undefined;
  }
}

/**
 * Classifies the rebase of local operations over operations from the
 * server (ADR-0015):
 *
 * - `local`: the client's operations concerned (those it pushed, or its
 *   pending commits not sent yet);
 * - `incoming`: the server's operations they are (or will be) applied
 *   after;
 * - `own`: the client's own operations that `incoming` may contain
 *   (`removeOwnOperations`).
 *
 * Returns `samePath` with `overlappingPaths` when the foreign operations
 * touch a path the local ones touch, `rebased` when they touch disjoint
 * paths, and `undefined` when there is nothing to classify (no local
 * operation, or no foreign operation).
 */
export function classifyRebase(input: {
  local: readonly GeneralUpdateOperation[];
  incoming: readonly GeneralUpdateOperation[];
  own?: readonly GeneralUpdateOperation[];
}): RebaseClassification | undefined {
  if (input.local.length === 0) return undefined;
  const foreign = removeOwnOperations(input.incoming, input.own ?? []);
  if (foreign.length === 0) return undefined;
  const paths = overlappingPaths(input.local, foreign);
  return paths.length > 0 ? { kind: "samePath", paths } : { kind: "rebased" };
}
