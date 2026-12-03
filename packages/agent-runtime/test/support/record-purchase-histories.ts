/**
 * Records journey J8's agent-task histories the replay check runs against
 * (`test/histories/purchase-*.json`): the purchases' days
 * (`drivePurchaseJourney`: A's task, whose worker died mid-payout, and D's,
 * whose over-cap payout was staged, confirmed and paid, and C's, whose payout
 * the cumulative cap refused, handed off `act_over_cap`) and a payout refused
 * for a payee changed after signing (`drivePayeeMismatch`). Run it when the
 * committed J8 histories should change, as `record-histories.ts` says for
 * slice 1's:
 *
 *   node --import ./test/support/ts-loader.mjs ./test/support/record-purchase-histories.ts
 *
 * from `packages/agent-runtime`. Each history is written with
 * `historyToJSON` (never `JSON.stringify`: the history is protobuf).
 */
import { writeFileSync } from "node:fs";
import { historyToJSON } from "@temporalio/common/lib/proto-utils";
import { drivePayeeMismatch, drivePurchaseJourney } from "../journey/purchase-journey.js";
import { WORKFLOWS, bundle, timeSkippingEnvironment } from "./temporal.js";

const write = (name: string, history: Parameters<typeof historyToJSON>[0]): void => {
  writeFileSync(new URL(`../histories/${name}.json`, import.meta.url), `${historyToJSON(history)}\n`);
  process.stdout.write(`recorded ${name}\n`);
};

const env = await timeSkippingEnvironment();
try {
  const current = await bundle(WORKFLOWS);
  const journey = await drivePurchaseJourney({ env, workflowBundle: current });
  try {
    // Each kept task has ended; its history is read once its workflow has completed, not while its last task runs.
    for (const [name, task_id] of Object.entries(journey.histories)) {
      const handle = env.client.workflow.getHandle(task_id);
      await handle.result();
      write(name, await handle.fetchHistory());
    }
  } finally {
    await journey.close();
  }
  const mismatch = await drivePayeeMismatch({ env, workflowBundle: current, taskSuffix: "_payee" });
  try {
    write("purchase-payee-mismatch", await env.client.workflow.getHandle(mismatch.task_id).fetchHistory());
  } finally {
    await mismatch.close();
  }
} finally {
  await env.teardown();
}
