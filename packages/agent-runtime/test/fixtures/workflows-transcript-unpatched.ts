/**
 * The transcript store without `patched()`: the loop records every task's
 * turns and tool results as transcript rows, whatever its history says. Any
 * history recorded before the patch diverges from that, failing at its first
 * round, which is what `TRANSCRIPT_STORE_PATCH` exists to prevent
 * (`ARCH-21c`).
 */
import { makeAgentTask } from "../../src/workflow-core.js";

export { stopSignal, takeOverSignal, triggerSignal } from "../../src/workflow-core.js";

export const agentTask = makeAgentTask({}, { recordsTranscript: () => true });
