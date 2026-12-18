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
   * Per entity, the tag of the latest result-unknown error recorded about
   * it (a timeout, a refused push, a late failure that tells nothing,
   * whichever entry it was about): `state.error` with this tag is cleared
   * once no entry blocks the entity any more (`takeTag`). The latest is
   * enough: each such error is written to the single `state.error` slot,
   * over the earlier ones. Forgotten with the entity's last entry when that
   * is evicted, so the map stays bounded.
   */
  private tags = new Map<string, string>();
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
  setTag(key: string, tag: string): void {
    this.tags.set(key, tag);
  }

  /** The tag of the entity (`setTag`), forgotten. */
  takeTag(key: string): string | undefined {
    const tag = this.tags.get(key);
    this.tags.delete(key);
    return tag;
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
        if (!this.byEntity.has(key)) this.tags.delete(key);
      }
    }
  }
}
