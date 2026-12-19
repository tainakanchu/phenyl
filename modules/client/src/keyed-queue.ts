/**
 * A minimal keyed promise queue: tasks with the same key run one after
 * another, tasks with different keys run independently.
 *
 * - When nothing is queued for the key, the task starts synchronously (in the
 *   caller's tick), so an idle key adds no delay.
 * - A failing task does not break the queue: the next task still runs.
 * - The returned promise settles with the task's own result / error.
 * - The key is released before the returned promise settles, so a caller that
 *   awaits the result and then enqueues again starts synchronously.
 */
export class KeyedQueue {
  private tails = new Map<string, Promise<void>>();

  /**
   * `done(failed)`, if given, is called when the task has settled (whether
   * it rejected), after the key is released, before the returned promise
   * settles (no extra tick).
   */
  run<T>(
    key: string,
    task: () => Promise<T>,
    done?: (failed: boolean) => void
  ): Promise<T> {
    const prev = this.tails.get(key);
    let release!: () => void;
    const tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.tails.set(key, tail);

    const runTask = async (): Promise<T> => {
      let failed = true;
      try {
        const result = await task();
        failed = false;
        return result;
      } finally {
        if (this.tails.get(key) === tail) this.tails.delete(key);
        release();
        done?.(failed);
      }
    };
    return prev ? prev.then(runTask) : runTask();
  }

  /** Whether a task is running or waiting for the key. */
  isBusy(key: string): boolean {
    return this.tails.has(key);
  }
}

/** Queue key of an entity. */
export function entityKey(entityName: string, id: string): string {
  return entityName + "\u0000" + id;
}

/** The entity name and id of an `entityKey`. */
export function fromEntityKey(key: string): { entityName: string; id: string } {
  const i = key.indexOf("\u0000");
  return { entityName: key.slice(0, i), id: key.slice(i + 1) };
}
