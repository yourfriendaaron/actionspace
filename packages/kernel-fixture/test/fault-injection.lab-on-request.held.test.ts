/**
 * `WF-26` for the lab app (journey J2) on request, 4 concurrent tasks on one budget: the reservation rows under a pause or a
 * demotion (`heldRows`), whose concurrent tasks retry
 * their acts on stepped simulated time. Every other row is in
 * `fault-injection.lab-on-request.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { FAULT_INJECTION_SCENARIOS, heldRows, runFaultInjection } from "@yourfriendaaron/agent-runtime/fault-injection";
import { LAB_REPRODUCER } from "../src/agents/lab-reproducer.js";
import { lab } from "./fault-injection-apps.js";
import { TEST_SERVER_DIR } from "./server-dir.js";


describe("the lab app under fault injection (WF-26)", () => {
  it("drives the reservation point under a pause and a demotion in 'on_request', and no row fails", async () => {
    const report = await runFaultInjection({ runtime: lab, definitions: [LAB_REPRODUCER], modes: ["on_request"], rows: heldRows, concurrency: 4, test_server_dir: TEST_SERVER_DIR });
    expect(report.results).toHaveLength(FAULT_INJECTION_SCENARIOS.filter((row) => row.mode === "on_request" && heldRows(row)).length);
    expect(new Set(report.results.map((r) => `${r.point} ${r.fault}`))).toEqual(new Set(["reservation pause", "reservation demotion"]));
    expect(report.results.filter((r) => r.failures.length > 0)).toEqual([]);
  }, 1_200_000);
});
