/**
 * Records journey J2's agent-task histories the replay check runs against
 * (`test/histories/lab-*.json`): the fleet's days (`driveLabJourney`) and a
 * reproducer's 14-day review wait, taken mid-wait (`driveLabReview`). Run it
 * when the committed J2 histories should change, as `record-histories.ts`
 * says for slice 1's:
 *
 *   node --import ./test/support/ts-loader.mjs ./test/support/record-lab-histories.ts
 *
 * from `packages/agent-runtime`. Each history is written with
 * `historyToJSON` (never `JSON.stringify`: the history is protobuf).
 */
import { writeFileSync } from "node:fs";
import { historyToJSON } from "@temporalio/common/lib/proto-utils";
import { driveLabJourney, driveLabReview } from "../journey/lab-journey.js";
import { WORKFLOWS, bundle, fixturePath, timeSkippingEnvironment } from "./temporal.js";

const write = (name: string, history: Parameters<typeof historyToJSON>[0]): void => {
  writeFileSync(new URL(`../histories/${name}.json`, import.meta.url), `${historyToJSON(history)}\n`);
  process.stdout.write(`recorded ${name}\n`);
};

const env = await timeSkippingEnvironment();
try {
  const [current, next] = await Promise.all([bundle(WORKFLOWS), bundle(fixturePath("workflows-next-patched.ts"))]);
  const journey = await driveLabJourney({ env, workflowBundle: current });
  try {
    for (const [name, task_id] of Object.entries(journey.histories)) write(name, await env.client.workflow.getHandle(task_id).fetchHistory());
  } finally {
    await journey.close();
  }
  const review = await driveLabReview({ env, current, next, onWaiting: async (history) => write("lab-waiting-review", history) });
  await review.world.close();
} finally {
  await env.teardown();
}
