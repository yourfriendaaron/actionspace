/**
 * The live tier's global setup: builds runtime-pg's live template once per run
 * and drops its stale ones, before any file clones it.
 */

import { prepareTemplateDatabase } from "../../src/test-support/index.js";
import { liveDbConfig } from "./env.js";
import { LIVE_TEMPLATE } from "./template.js";

export async function setup(): Promise<void> {
  await prepareTemplateDatabase(liveDbConfig, LIVE_TEMPLATE);
}
