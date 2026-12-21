/**
 * The sync-reliability scenarios of `@phenylene/redux` with a recorder on
 * every client front-end: outcomes identical to the uninstrumented Redux
 * leg (see harness-instrumentation.ts).
 */
import { instrumentHarness } from "./harness-instrumentation";
import "../../redux/test/spec/sync-reliability.test";
import "../../redux/test/spec/sync-reliability-2.test";
import "../../redux/test/spec/sync-reliability-3.test";
import "../../redux/test/spec/sync-reliability-4.test";
import "../../redux/test/spec/sync-reliability-5.test";
import "../../redux/test/spec/sync-reliability-6.test";
import "../../redux/test/spec/sync-reliability-7.test";
import "../../redux/test/spec/sync-reliability-8.test";
import "../../redux/test/spec/sync-reliability-9.test";

instrumentHarness("recorder");
