/**
 * The memory agent store the capability tests stand on, held to the suite the
 * SQL store passes (`agent-store-contract.ts`, `live/agent-store.test.ts`).
 */

import { describeAgentStore } from "./agent-store-contract.js";
import { memoryAgentStore } from "./agent-fixture.js";

describeAgentStore("in memory", () => memoryAgentStore());
