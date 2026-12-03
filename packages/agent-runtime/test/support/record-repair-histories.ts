/**
 * Records journey J3's agent-task histories the replay check runs against
 * (`test/histories/repair-*.json`): Ada's task, which waited and was resumed
 * by her next message on a replacement worker, and Cleo's, which handed off
 * when her reply was refused for consent (`as-snp.8-no-consent-handoff`).
 * Run it when the committed J3 histories should change, as
 * `record-histories.ts` says for slice 1's:
 *
 *   node --import ./test/support/ts-loader.mjs ./test/support/record-repair-histories.ts
 *
 * from `packages/agent-runtime`. Each history is written with
 * `historyToJSON` (never `JSON.stringify`: the history is protobuf).
 */
import { writeFileSync } from "node:fs";
import { historyToJSON } from "@temporalio/common/lib/proto-utils";
import { driveTenantRepair } from "../journey/repairs-world.js";
import { WORKFLOWS, bundle, timeSkippingEnvironment } from "./temporal.js";

const env = await timeSkippingEnvironment();
try {
  const run = await driveTenantRepair({ env, workflowBundle: await bundle(WORKFLOWS) });
  for (const [name, task_id] of [
    ["repair-waited-resumed", run.taskOf.ada],
    ["repair-no-consent", run.taskOf.cleo],
  ] as const) {
    const history = await env.client.workflow.getHandle(task_id).fetchHistory();
    writeFileSync(new URL(`../histories/${name}.json`, import.meta.url), `${historyToJSON(history)}\n`);
    process.stdout.write(`recorded ${name}\n`);
  }
  await run.close();
} finally {
  await env.teardown();
}
