/**
 * The closing round without `patched()`: every task's round at `max_rounds`
 * offers no tool and runs none it proposes, whatever its history says. A
 * history recorded before the patch ran a tool on that round, so it
 * diverges there, which is what `CLOSING_ROUND_PATCH` exists to prevent
 * (`ARCH-21c`).
 */
import { makeAgentTask } from "../../src/workflow-core.js";

export { stopSignal, takeOverSignal, triggerSignal } from "../../src/workflow-core.js";

export const agentTask = makeAgentTask({}, { closesRound: () => true });
