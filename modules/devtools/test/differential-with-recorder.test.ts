/**
 * The random operation sequences of `@phenylene/redux` (fast-check; the
 * front-ends must agree step by step, and the invariants hold) with a
 * recorder on every client front-end (see harness-instrumentation.ts).
 */
import { instrumentHarness } from "./harness-instrumentation";
import "../../redux/test/differential/random-operation-sequences.test";

instrumentHarness("recorder");
