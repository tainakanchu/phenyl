/**
 * A push or delete that timed out and whose result is still unknown
 * (ADR-0009): its response has not arrived, or arrived without telling
 * whether the server applied it (a failure made on the client, a malformed
 * result).
 */
export type UnknownPush = {
  /** What timed out. A delete blocks the pushes of its lineage only. */
  kind: "push" | "delete";
  /** The entity's generation when the request was sent. */
  generation: string;
  /** The trusted operation ids it sent (none when unusable, and for a delete). */
  ids: ReadonlySet<string>;
};

/**
 * At most this many unknown pushes are kept, unless more of them still
 * block their entity (those are never forgotten).
 */
export const MAX_UNKNOWN_PUSHES = 1000;

/** Whether `unknown` blocks the pushes of an entity in this state. */
export function blocksPush(
  unknown: UnknownPush,
  generation: string,
  commitIds: readonly string[]
): boolean {
  return (
    unknown.generation === generation ||
    commitIds.some((commitId) => unknown.ids.has(commitId))
  );
}

/**
 * The pushes (and deletes) of unknown result, per entity (`entityKey`). An
 * entry is removed when a response that resolves it is processed. One whose
 * result never becomes known stays (it blocks its entity only in its own
 * lineage, or while the commits carry its ids).
 *
 * Over `MAX_UNKNOWN_PUSHES` entries, the oldest entries that are not
 * `isProtected` (the engine: the entity is followed and the entry blocks
 * it) are forgotten; protected entries are kept even over the bound.
 */
export class UnknownPushes {
  private byEntity = new Map<string, UnknownPush[]>();
  /**
   * Per entity, the tags of the result-unknown errors recorded about it
   * (timeouts, refused pushes, late failures that tell nothing, whichever
   * entry they were about): `state.error` with one of these tags is
   * cleared once no entry blocks the entity any more (`takeTags`).
   */
  private tags = new Map<string, Set<string>>();
  /** Every entry with its key, oldest first (a Map keeps insertion order). */
  private order = new Map<UnknownPush, string>();

  constructor(
    private readonly isProtected: (
      key: string,
      unknown: UnknownPush
    ) => boolean = () => false
  ) {}

  get size(): number {
    return this.order.size;
  }

  add(
    key: string,
    generation: string,
    ids: string[],
    kind: UnknownPush["kind"] = "push"
  ): UnknownPush {
    const unknown: UnknownPush = {
      kind,
      generation,
      ids: new Set(ids),
    };
    this.byEntity.set(key, [...(this.byEntity.get(key) ?? []), unknown]);
    this.order.set(unknown, key);
    this.evict(unknown);
    return unknown;
  }

  /** Remembers that a result-unknown error was recorded with `tag`. */
  addTag(key: string, tag: string): void {
    let tags = this.tags.get(key);
    if (tags === undefined) {
      tags = new Set();
      this.tags.set(key, tags);
    }
    tags.add(tag);
  }

  /** The tags of the entity (`addTag`), forgotten. */
  takeTags(key: string): ReadonlySet<string> {
    const tags = this.tags.get(key) ?? new Set<string>();
    this.tags.delete(key);
    return tags;
  }

  /** Forgets every tag (the LocalState, and so its error, was reset). */
  clearTags(): void {
    this.tags.clear();
  }

  remove(key: string, unknown: UnknownPush): void {
    const entries = this.byEntity.get(key);
    if (entries === undefined) return;
    const rest = entries.filter((e) => e !== unknown);
    if (rest.length === entries.length) return;
    this.order.delete(unknown);
    if (rest.length === 0) this.byEntity.delete(key);
    else this.byEntity.set(key, rest);
  }

  /**
   * The first entry of the entity that blocks its pushes in this state
   * (`blocksPush`), if any.
   */
  blocking(
    key: string,
    generation: string,
    commitIds: readonly string[]
  ): UnknownPush | undefined {
    return this.byEntity
      .get(key)
      ?.find((unknown) => blocksPush(unknown, generation, commitIds));
  }

  /**
   * Whether the entity has an unknown push sent in its current lineage
   * (`generation`), or one whose ids are among the current `commitIds`.
   */
  blocks(key: string, generation: string, commitIds: string[]): boolean {
    return this.blocking(key, generation, commitIds) !== undefined;
  }

  private evict(added: UnknownPush): void {
    if (this.order.size <= MAX_UNKNOWN_PUSHES) return;
    for (const [unknown, key] of [...this.order]) {
      if (this.order.size <= MAX_UNKNOWN_PUSHES) break;
      if (unknown !== added && !this.isProtected(key, unknown)) {
        this.remove(key, unknown);
      }
    }
  }
}
