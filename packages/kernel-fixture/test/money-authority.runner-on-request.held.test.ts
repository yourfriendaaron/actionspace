/**
 * `WF-26` for the funding app's money authority (journey J8) on request: the reservation rows under a pause or a
 * demotion (`heldRows`), whose concurrent tasks retry
 * their acts on stepped simulated time. Every other row is in
 * `money-authority.runner-on-request.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { FAULT_INJECTION_SCENARIOS, heldRows, runFaultInjection } from "@yourfriendaaron/agent-runtime/fault-injection";
import { PURCHASE_PAYER } from "../src/agents/purchase-payer.js";
import { doubleMoves, fundingMoney, runnerProviders } from "./money-authority-app.js";
import { TEST_SERVER_DIR } from "./server-dir.js";


describe("mandate bounds", () => {
  it("drives the reservation point under a pause and a demotion in 'on_request', and no row fails", async () => {
    runnerProviders.length = 0;
    const report = await runFaultInjection({ runtime: fundingMoney, definitions: [PURCHASE_PAYER], modes: ["on_request"], rows: heldRows, test_server_dir: TEST_SERVER_DIR });
    expect(report.results).toHaveLength(FAULT_INJECTION_SCENARIOS.filter((row) => row.mode === "on_request" && heldRows(row)).length);
    expect(new Set(report.results.map((r) => `${r.point} ${r.fault}`))).toEqual(new Set(["reservation pause", "reservation demotion"]));
    expect(report.results.filter((r) => r.failures.length > 0)).toEqual([]);
    // Every payment key and payable record moves once at the vendor (`CAP-34b`).
    expect(runnerProviders.flatMap(doubleMoves)).toEqual([]);
  }, 1_200_000);
});
