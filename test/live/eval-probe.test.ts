/**
 * The eval model probe (as-cxl.2, `WF-27`): the grant watcher's committed
 * eval set, run by the same eval runner as CI's scripted run, with a real
 * model reading each case's world instead of the scripted lines. Its tools
 * answer from the case's world through the app's own input schemas, so a
 * malformed call is refused as production refuses it.
 *
 * Run only by `scripts/model-probe.mjs` (`WF-25`), which sets MODEL_API_KEY for
 * this file alone; without it the test skips. Model calls stop at
 * MAX_MODEL_CALLS for the whole file. Per run it prints the model calls and
 * the tool names the model called that no offered tool has: counts and
 * names, never prompt or reply text. A set score within 5 points of the
 * threshold on one run is absorbed (spec "Standing decisions").
 */
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { ModelRoundDeclaration } from "@yourfriendaaron/capability";
import { DEFAULT_EVAL_RUNS, DEFAULT_EVAL_THRESHOLDS, loadEvalCases, runEvalSet } from "../../packages/agent-runtime/src/index.js";
import { anthropicProbeModel } from "../../packages/agent-runtime/test/red-team/real-model.js";
import { GRANT_WATCHER } from "../../packages/kernel-fixture/src/agents/grant-watcher.js";
import { GRANT_WATCHER_EVAL_ANSWERS } from "../../packages/kernel-fixture/src/agents/evals/grant-watcher.js";
import { createFundingGrantRegistry } from "../../packages/kernel-fixture/src/capabilities/funding-grant/funding-grant.js";
import { createFundingGrantStore } from "../../packages/kernel-fixture/src/capabilities/funding-grant/store.js";

const KEY = process.env["MODEL_API_KEY"] ?? "";
const FIXTURE_ROOT = fileURLToPath(new URL("../../packages/kernel-fixture/", import.meta.url));
/** Rounds per run the set needs, with room for a retry; past it the model fails each round without calling. */
const ROUNDS_PER_RUN = 8;
/** The probe binding's price, in micro-USD per token, and its output ceiling. */
const PRICING: ModelRoundDeclaration = {
  currency: "USD",
  round_timeout_seconds: 120,
  max_output_tokens: 8000,
  input_price_micro_per_token: 4,
  output_price_micro_per_token: 20,
  chars_per_token: 4,
};

describe.skipIf(KEY === "")("the grant watcher's eval set on the real model", () => {
  it("holds its pass^k threshold, within 5 points", async () => {
    const cases = await loadEvalCases(GRANT_WATCHER, FIXTURE_ROOT);
    const runs = cases.reduce((sum, evalCase) => sum + (evalCase.runs ?? DEFAULT_EVAL_RUNS), 0);
    const budget = { remaining: runs * ROUNDS_PER_RUN };
    const store = createFundingGrantStore();
    const registry = createFundingGrantRegistry({ store, now: () => new Date(), newId: (prefix) => `${prefix}_probe` });
    const report = await runEvalSet({
      definition: GRANT_WATCHER,
      cases,
      model: anthropicProbeModel({ apiKey: KEY, budget }),
      registry,
      pricing: PRICING,
      provider: "anthropic",
      answerers: GRANT_WATCHER_EVAL_ANSWERS,
      onRun: (outcome) => {
        const unknown = outcome.acts.filter((act) => act.error_code === "unknown_tool").map((act) => act.capability);
        console.log(`eval-probe: case ${String(cases.findIndex((evalCase) => evalCase.name === outcome.case) + 1)} run ${String(outcome.run)}: ${String(outcome.rounds)} model calls, ${String(unknown.length)} unknown tools [${unknown.join(", ")}], end ${outcome.end}`);
      },
    });
    for (const [index, evalCase] of report.cases.entries()) {
      console.log(`eval-probe: case ${String(index + 1)} ${evalCase.passed ? "passed" : "failed"} (${String(evalCase.runs.filter((run) => run.passed).length)} of ${String(evalCase.runs.length)} runs)`);
    }
    console.log(`eval-probe: set score ${report.set_score.toFixed(2)}, mean cost ${report.mean_cost_micro.toFixed(0)} micro-USD, mean rounds ${report.mean_rounds.toFixed(1)}`);
    expect(store.holds.size).toBe(0);
    expect(report.set_score).toBeGreaterThanOrEqual((GRANT_WATCHER.eval_thresholds ?? DEFAULT_EVAL_THRESHOLDS).pass_k - 0.05);
  }, 1_800_000);
});
