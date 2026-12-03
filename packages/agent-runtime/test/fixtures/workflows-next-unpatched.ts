/**
 * The same change as `workflows-next-patched.ts` without `patched()`: a
 * history the current code recorded past a wait no longer replays, which is
 * what the replay check exists to catch before a deploy.
 */
import { proxyActivities } from "@temporalio/workflow";
import type { AgentTaskActivities } from "../../src/activities.js";
import { makeAgentTask } from "../../src/workflow-core.js";

export { stopSignal, takeOverSignal, triggerSignal } from "../../src/workflow-core.js";

const { recordStep } = proxyActivities<AgentTaskActivities>({ startToCloseTimeout: "1 minute" });

export const agentTask = makeAgentTask({
  afterWait: async ({ spec, round, by }) => {
    await recordStep({ task_id: spec.task_id, step: 1000 + round, kind: "signal", summary: `unpatched: woke by ${by}` });
  },
});
