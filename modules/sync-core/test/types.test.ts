/**
 * Compile-time checks (verified by `pnpm type-check`; Vitest only runs the runtime assertions).
 */
import { describe, it, expect } from "vitest";
import {
  EntitySyncState,
  applyPullResult,
  applyPushResult,
  commit,
  follow,
  getHead,
  planPush,
} from "../src";

type Item = { id: string; count: number };

/** Fails to compile unless A and B are mutually assignable. */
type Equals<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const assertType = <T extends true>(_: T): void => undefined;

describe("types", () => {
  it("infers the entity type through follow / commit / getHead", () => {
    const s0 = follow({ id: "a", count: 0 } as Item, "v1");
    const s1 = commit(s0, { $inc: { count: 1 } });
    const head = getHead(s1);
    assertType<Equals<typeof s0, EntitySyncState<Item>>>(true);
    assertType<Equals<typeof s1, EntitySyncState<Item>>>(true);
    assertType<Equals<typeof head, Item>>(true);
    const count: number = head.count;
    expect(count).toBe(1);

    // @ts-expect-error unknown property on the inferred entity type
    head.missing;
  });

  it("rejects misuse", () => {
    // Never executed: only compiled.
    const misuse = () => {
      const s = follow({ id: "a", count: 0 } as Item, "v1");

      // @ts-expect-error a string is not an update operation
      commit(s, "not an operation");

      // @ts-expect-error unknown update operator
      commit(s, { $bogus: { count: 1 } });

      applyPushResult(
        s,
        { baseVersionId: "v1", operations: [] },
        // @ts-expect-error push result without hasEntity flag
        { operations: [], versionId: "v2" }
      );

      applyPushResult(
        s,
        planPush(s) ?? { baseVersionId: "v1", operations: [] },
        {
          hasEntity: 1,
          // @ts-expect-error entity of a different type
          entity: { other: true },
          versionId: "v2",
        }
      );

      applyPullResult(
        s,
        { baseVersionId: "v1" },
        // @ts-expect-error diff pull result without operations
        { pulled: 1, versionId: "v2" }
      );

      // @ts-expect-error versionId must be a string / null / undefined
      follow({ id: "a", count: 0 }, 1);
    };
    expect(typeof misuse).toBe("function");
  });
});
