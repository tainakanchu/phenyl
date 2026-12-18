/**
 * A push that timed out and whose response has not arrived: its result is
 * unknown (ADR-0009).
 */
export type UnknownPush = {
  /** The entity's generation when the commits were read for the push. */
  generation: string;
  /** The trusted operation ids it sent (none when they were unusable). */
  ids: ReadonlySet<string>;
};

/** At most this many unknown pushes are kept (the oldest are forgotten). */
export const MAX_UNKNOWN_PUSHES = 1000;

/**
 * The pushes of unknown result, per entity (`entityKey`). An entry is
 * removed when its late response is processed. One whose response never
 * arrives stays (it blocks its entity only in its own lineage, or while the
 * commits carry its ids); at most `MAX_UNKNOWN_PUSHES` are kept.
 */
export class UnknownPushes {
  private byEntity = new Map<string, UnknownPush[]>();
  private count = 0;

  add(key: string, generation: string, ids: string[]): UnknownPush {
    const unknown: UnknownPush = { generation, ids: new Set(ids) };
    this.byEntity.set(key, [...(this.byEntity.get(key) ?? []), unknown]);
    this.count++;
    while (this.count > MAX_UNKNOWN_PUSHES) {
      // Maps iterate in insertion order: the entity with the oldest entry.
      const [oldestKey, entries] = this.byEntity.entries().next().value!;
      this.removeEntry(oldestKey, entries[0]);
    }
    return unknown;
  }

  remove(key: string, unknown: UnknownPush): void {
    this.removeEntry(key, unknown);
  }

  /**
   * Whether the entity has an unknown push sent in its current lineage
   * (`generation`), or one whose ids are among the current `commitIds`.
   */
  blocks(key: string, generation: string, commitIds: string[]): boolean {
    const entries = this.byEntity.get(key);
    if (entries === undefined) return false;
    return entries.some(
      (unknown) =>
        unknown.generation === generation ||
        commitIds.some((commitId) => unknown.ids.has(commitId))
    );
  }

  private removeEntry(key: string, unknown: UnknownPush): void {
    const entries = this.byEntity.get(key);
    if (entries === undefined) return;
    const rest = entries.filter((e) => e !== unknown);
    if (rest.length === entries.length) return;
    this.count -= entries.length - rest.length;
    if (rest.length === 0) this.byEntity.delete(key);
    else this.byEntity.set(key, rest);
  }
}
