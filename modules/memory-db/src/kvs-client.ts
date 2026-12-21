import { Entity, KvsClient, PreEntity } from "@phenylene/interfaces";

import { randomString } from "@phenylene/utils";
import { updateAndRestore } from "sp2";

interface KeyValuePool<T> {
  [id: string]: T;
}

type MemoryKvsClientParams<T> = {
  pool?: KeyValuePool<T>;
};

export default class MemoryKvsClient<T extends Entity> implements KvsClient<T> {
  pool: KeyValuePool<T>;

  constructor(params: MemoryKvsClientParams<T> = {}) {
    this.pool = params.pool || {};
  }

  async get(id?: string): Promise<T | undefined> {
    if (id === null || id === undefined) {
      return;
    }
    return this.pool[id];
  }

  async create(value: PreEntity<T>): Promise<T> {
    if (value.id != null) {
      if (this.pool[value.id] != null) {
        throw new Error(
          `The given id "${value.id}" already exists in memory pool.`
        );
      }
      // A value with an id is a complete entity.
      return this.set(value as T);
    }

    const newValue = updateAndRestore(value, { id: randomString() });
    // The id was just set.
    return this.set(newValue as T);
  }

  async set(value: T): Promise<T> {
    this.pool = updateAndRestore(this.pool, { $set: { [value.id]: value } });
    return value;
  }

  async delete(id?: string | null): Promise<boolean> {
    if (id == null || this.pool[id] == null) {
      return false;
    }
    this.pool = updateAndRestore(this.pool, { $unset: { [id]: "" } });
    return true;
  }
}
