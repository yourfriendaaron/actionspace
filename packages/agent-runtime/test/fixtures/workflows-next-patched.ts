/**
 * The next deploy of the agent-task workflow, as a deploy mid-wait meets it:
 * a step after each wait, behind `patched()`, so a task recorded by the
 * current code replays without it and a task past the patch point runs it.
 */
import { patched, proxyActivities } from "@temporalio/workflow";
import type { AgentTaskActivities } from "../../src/activities.js";
import { makeAgentTask } from "../../src/workflow-core.js";

export { stopSignal, takeOverSignal, triggerSignal } from "../../src/workflow-core.js";

const { recordStep } = proxyActivities<AgentTaskActivities>({ startToCloseTimeout: "1 minute" });

export const agentTask = makeAgentTask({
  afterWait: async ({ spec, round, by }) => {
    if (patched("note-wake")) {
      await recordStep({ task_id: spec.task_id, step: 1000 + round, kind: "signal", summary: `patched: woke by ${by}` });
    }
  },
});
