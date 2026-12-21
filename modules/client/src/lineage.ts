import { entityKey } from "./keyed-queue.js";

/**
 * The session a push was sent in: the epoch (changed only by logout / reset)
 * at the time it was sent. See `Lineages.isSameSession`.
 */
export type SessionMark = number;

/**
 * Lineage bookkeeping of the sync engine (see the comment of `SyncEngine`):
 * a private generation per entity, changed whenever the application replaces
 * or removes the entity info, and an epoch changed by logout / reset, which
 * drop every entity at once. A lineage key (`generationOf`) combines both.
 */
export class Lineages {
  /** Generation per entity key. */
  private generations = new Map<string, number>();
  /** Source of generation values; never reused. */
  private generationCounter = 0;
  /** Changed by logout / phenyl/reset, which drop every entity at once. */
  private epoch = 0;

  /**
   * `onRenew(entityName, id)` is called by `bump`, `onRenew()` (no
   * arguments) by `reset`: the engine drops the conflicts of a renewed
   * lineage (ADR-0015).
   */
  constructor(
    private readonly onRenew: (
      entityName?: string,
      id?: string
    ) => void = () => {}
  ) {}

  generationOf(entityName: string, id: string): string {
    const generation = this.generations.get(entityKey(entityName, id)) ?? 0;
    return `${this.epoch}:${generation}`;
  }

  /** Called whenever the entity info is replaced or removed by the application. */
  bump(entityName: string, id: string): void {
    this.generations.set(entityKey(entityName, id), ++this.generationCounter);
    this.onRenew(entityName, id);
  }

  reset(): void {
    this.generations.clear();
    this.epoch++;
    this.onRenew();
  }

  /**
   * The current session (epoch): a transaction (ADR-0020) captures it when
   * it starts and is refused if it changed (`isSameSession`).
   */
  currentSession(): SessionMark {
    return this.epoch;
  }

  /**
   * The session (epoch) a lineage key from `generationOf` belongs to. Taking
   * it from the key, rather than reading the epoch later, keeps the two
   * consistent even if a store subscriber dispatches logout / reset between
   * capturing the generation and sending the request.
   */
  sessionOf(generation: string): SessionMark {
    return Number(generation.slice(0, generation.indexOf(":")));
  }

  /**
   * Whether the session a push was sent in (`mark`) is still current: no
   * logout / reset happened since. Only those wipe the LocalState, so only
   * they are boundaries: a response from before them must not be brought
   * into the new state. Switching to another session id without logout
   * (setSession / login) keeps the state and the followed entities, and the
   * server state of an entity does not depend on the session, so follow-up
   * pulls then simply run with the current session (and their errors are
   * recorded in it).
   */
  isSameSession(mark: SessionMark): boolean {
    return this.epoch === mark;
  }
}
