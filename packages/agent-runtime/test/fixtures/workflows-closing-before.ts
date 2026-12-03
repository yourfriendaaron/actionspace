/**
 * The agent-task workflow as it ran before the closing round
 * (`CLOSING_ROUND_PATCH`): the round at `max_rounds` offers its tools and
 * runs what it proposes, and the task hands off `round_limit` after it. It
 * records the history of a task from before the patch.
 */
import { makeAgentTask } from "../../src/workflow-core.js";

export { stopSignal, takeOverSignal, triggerSignal } from "../../src/workflow-core.js";

export const agentTask = makeAgentTask({}, { closesRound: () => false });
