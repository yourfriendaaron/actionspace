/**
 * `WF-26` for the lab app (journey J2) in its own account: the shared fault-injection
 * runner drives the lab reproducer (`fault-injection-apps.ts`) with 4
 * concurrent tasks on one budget at the reservation point, and throws on any
 * failed row; this suite tolerates none.
 * Its reservation rows under a pause or a demotion run in
 * `fault-injection.lab-own-account.held.test.ts` (`restRows`).
 */
import { describe, expect, it } from "vitest";
import { FAULT_INJECTION_SCENARIOS, restRows, runFaultInjection } from "@yourfriendaaron/agent-runtime/fault-injection";
import { LAB_REPRODUCER } from "../src/agents/lab-reproducer.js";
import { lab } from "./fault-injection-apps.js";
import { TEST_SERVER_DIR } from "./server-dir.js";


describe("the lab app under fault injection (WF-26)", () => {
  it("drives every authority point with every fault in 'own_account', 4 concurrent tasks on one budget, and no row fails, the held reservation rows aside", async () => {
    const report = await runFaultInjection({ runtime: lab, definitions: [LAB_REPRODUCER], modes: ["own_account"], rows: restRows, concurrency: 4, test_server_dir: TEST_SERVER_DIR });
    expect(report.results).toHaveLength(FAULT_INJECTION_SCENARIOS.filter((row) => row.mode === "own_account" && restRows(row)).length);
    expect(report.results.filter((r) => r.failures.length > 0)).toEqual([]);
  }, 1_200_000);
});
