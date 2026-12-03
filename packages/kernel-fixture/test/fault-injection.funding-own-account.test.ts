/**
 * `WF-26` for the funding app in the agent's own account (`AUTHZ-15c`): the
 * shared fault-injection runner drives the test-local allocation keeper
 * (`fault-injection-apps.ts`) and throws on any failed row; this suite
 * tolerates none.
 * Its reservation rows under a pause or a demotion run in
 * `fault-injection.funding-own-account.held.test.ts` (`restRows`).
 */
import { describe, expect, it } from "vitest";
import { FAULT_INJECTION_SCENARIOS, REQUIRED_POINTS, restRows, runFaultInjection } from "@yourfriendaaron/agent-runtime/fault-injection";
import { ALLOCATION_KEEPER, funding } from "./fault-injection-apps.js";
import { TEST_SERVER_DIR } from "./server-dir.js";


describe("the funding app under fault injection (WF-26)", () => {
  it("drives every authority point with every fault in 'own_account', and no row fails, the held reservation rows aside", async () => {
    const report = await runFaultInjection({ runtime: funding, definitions: [ALLOCATION_KEEPER], modes: ["own_account"], rows: restRows, test_server_dir: TEST_SERVER_DIR });

    expect(report.results).toHaveLength(FAULT_INJECTION_SCENARIOS.filter((row) => row.mode === "own_account" && restRows(row)).length);
    expect(new Set(report.results.map((r) => r.point))).toEqual(new Set([...REQUIRED_POINTS, "pause", "partial_read"]));
    expect(report.results.filter((r) => r.failures.length > 0)).toEqual([]);
    // An own-account task that reaches outward hands off (`SEC-21f`).
    expect(report.results.some((r) => r.ends.includes("handed_off:outward_refused"))).toBe(true);
    // A pause by definition stops every task (as-8wp.6).
    expect(report.results.filter((r) => r.point === "pause").every((r) => r.ends.every((end) => end.startsWith("handed_off")))).toBe(true);
  }, 1_200_000);
});
