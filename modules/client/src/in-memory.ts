/**
 * `@phenylene/sync-client/in-memory`: the in-memory transport (tests and offline
 * demos). A separate entry so that the root entry does not load
 * `@phenylene/http-rules`.
 */
export {
  createInMemoryTransport,
  PhenylInMemoryTransport,
} from "./in-memory-transport.js";
export type { InMemoryTransportOptions } from "./in-memory-transport.js";
