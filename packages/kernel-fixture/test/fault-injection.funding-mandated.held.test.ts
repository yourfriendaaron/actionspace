/**
 * `WF-26` for the funding app mandated (`AUTHZ-15b`): the reservation rows under a pause or a
 * demotion (`heldRows`), whose concurrent tasks retry
 * their acts on stepped simulated time. Every other row is in
 * `fault-injection.funding-mandated.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { FAULT_INJECTION_SCENARIOS, heldRows, runFaultInjection } from "@yourfriendaaron/agent-runtime/fault-injection";
import { ALLOCATION_KEEPER, funding } from "./fault-injection-apps.js";
import { TEST_SERVER_DIR } from "./server-dir.js";


describe("the funding app under fault injection (WF-26)", () => {
  it("drives the reservation point under a pause and a demotion in 'mandated', and no row fails", async () => {
    const report = await runFaultInjection({ runtime: funding, definitions: [ALLOCATION_KEEPER], modes: ["mandated"], rows: heldRows, test_server_dir: TEST_SERVER_DIR });
    expect(report.results).toHaveLength(FAULT_INJECTION_SCENARIOS.filter((row) => row.mode === "mandated" && heldRows(row)).length);
    expect(new Set(report.results.map((r) => `${r.point} ${r.fault}`))).toEqual(new Set(["reservation pause", "reservation demotion"]));
    expect(report.results.filter((r) => r.failures.length > 0)).toEqual([]);
  }, 1_200_000);
});
