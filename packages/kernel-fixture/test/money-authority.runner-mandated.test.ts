/**
 * The funding app's money authority through the shared fault-injection
 * runner (`WF-26`, journey J8) mandated, under the J8 mandate's bounds and recorded suppliers: every authority point under every fault,
 * no row fails, and every payment key and payable record moves once at the
 * vendor (`CAP-34b`). The composition is `money-authority-app.ts`.
 * Its reservation rows under a pause or a demotion run in
 * `money-authority.runner-mandated.held.test.ts` (`restRows`).
 */
import { describe, expect, it } from "vitest";
import { FAULT_INJECTION_SCENARIOS, REQUIRED_POINTS, restRows, runFaultInjection } from "@yourfriendaaron/agent-runtime/fault-injection";
import { PURCHASE_PAYER } from "../src/agents/purchase-payer.js";
import { doubleMoves, fundingMoney, runnerProviders } from "./money-authority-app.js";
import { TEST_SERVER_DIR } from "./server-dir.js";


describe("mandate bounds", () => {
  it("drives every authority point under every fault mandated through the runner, no row fails, and nothing moves twice, the held reservation rows aside", async () => {
    runnerProviders.length = 0;
    const report = await runFaultInjection({ runtime: fundingMoney, definitions: [PURCHASE_PAYER], modes: ["mandated"], rows: restRows, test_server_dir: TEST_SERVER_DIR });
    expect(report.results).toHaveLength(FAULT_INJECTION_SCENARIOS.filter((row) => row.mode === "mandated" && restRows(row)).length);
    expect(new Set(report.results.map((r) => r.point))).toEqual(new Set([...REQUIRED_POINTS, "pause", "partial_read", "revocation"]));
    expect(report.results.filter((r) => r.failures.length > 0)).toEqual([]);
    // A second writer on a delivery hands off (`CAP-32`).
    expect(report.results.some((r) => r.ends.includes("handed_off:target_leased"))).toBe(true);
    expect(runnerProviders.flatMap(doubleMoves)).toEqual([]);
    // Mandated payouts inside the bounds reached the vendor.
    expect(runnerProviders.some((provider) => provider.calls.some((one) => one.operation === "pay" && one.moved))).toBe(true);
  }, 1_200_000);
});
