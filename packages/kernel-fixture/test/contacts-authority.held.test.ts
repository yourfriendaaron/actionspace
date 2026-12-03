/**
 * `WF-26` for contact sends, the tenant_repair agent mandated (as-snp acceptance 1): the reservation rows under a pause or a
 * demotion (`heldRows`), whose concurrent tasks retry
 * their acts on stepped simulated time. Every other row is in
 * `contacts-authority.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { FAULT_INJECTION_SCENARIOS, heldRows, runFaultInjection } from "@yourfriendaaron/agent-runtime/fault-injection";
import { TENANT_REPAIR_X, repairs } from "./contacts-authority-app.js";
import { TEST_SERVER_DIR } from "./server-dir.js";


describe("contact sends under fault injection (WF-26, as-snp acceptance 1)", () => {
  it("drives the reservation point under a pause and a demotion in 'mandated', and no row fails", async () => {
    const report = await runFaultInjection({ runtime: repairs, definitions: [TENANT_REPAIR_X], modes: ["mandated"], rows: heldRows, test_server_dir: TEST_SERVER_DIR });
    expect(report.results).toHaveLength(FAULT_INJECTION_SCENARIOS.filter((row) => row.mode === "mandated" && heldRows(row)).length);
    expect(new Set(report.results.map((r) => `${r.point} ${r.fault}`))).toEqual(new Set(["reservation pause", "reservation demotion"]));
    expect(report.results.filter((r) => r.failures.length > 0)).toEqual([]);
  }, 1_200_000);
});
