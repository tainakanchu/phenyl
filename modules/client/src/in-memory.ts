/**
 * `@phenyl/client/in-memory`: the in-memory transport (tests and offline
 * demos). A separate entry so that the root entry does not load
 * `@phenyl/http-rules`.
 */
export {
  createInMemoryTransport,
  PhenylInMemoryTransport,
} from "./in-memory-transport";
export type { InMemoryTransportOptions } from "./in-memory-transport";
