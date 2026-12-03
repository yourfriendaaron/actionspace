/**
 * The workflow module a worker bundles (`workflowsPath`): the agent-task
 * workflow under its registered type name, `AGENT_RUNTIME_NAMES.workflow`.
 * An app that extends the loop bundles its own module instead, exporting
 * `makeAgentTask(extensions)` under the same name.
 */
import { makeAgentTask } from "./workflow-core.js";

export { stopSignal, takeOverSignal, triggerSignal } from "./workflow-core.js";

export const agentTask = makeAgentTask();
