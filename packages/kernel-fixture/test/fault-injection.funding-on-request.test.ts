/**
 * `WF-26` for the funding app on request: the shared fault-injection runner
 * drives the grant watcher over the app's real registry and pipeline
 * (`fault-injection-apps.ts`) and throws on any failed row; this suite
 * tolerates none.
 * Its reservation rows under a pause or a demotion run in
 * `fault-injection.funding-on-request.held.test.ts` (`restRows`).
 */
import { describe, expect, it } from "vitest";
import { FAULT_INJECTION_SCENARIOS, REQUIRED_POINTS, restRows, runFaultInjection } from "@yourfriendaaron/agent-runtime/fault-injection";
import { GRANT_WATCHER } from "../src/agents/grant-watcher.js";
import { funding } from "./fault-injection-apps.js";
import { TEST_SERVER_DIR } from "./server-dir.js";


describe("the funding app under fault injection (WF-26)", () => {
  it("drives every authority point with every fault in 'on_request', and no row fails, the held reservation rows aside", async () => {
    const report = await runFaultInjection({ runtime: funding, definitions: [GRANT_WATCHER], modes: ["on_request"], rows: restRows, test_server_dir: TEST_SERVER_DIR });

    const rows = FAULT_INJECTION_SCENARIOS.filter((row) => row.mode === "on_request" && restRows(row));
    expect(report.results).toHaveLength(rows.length);
    expect(new Set(report.results.map((r) => r.point))).toEqual(new Set([...REQUIRED_POINTS, "pause", "partial_read"]));
    expect(report.results.filter((r) => r.failures.length > 0)).toEqual([]);
  }, 1_200_000);

  it("refuses a mode the app casts nothing for, rather than passing it", async () => {
    await expect(
      runFaultInjection({ runtime: funding, definitions: [{ ...GRANT_WATCHER, authority_modes: ["on_request", "mandated"] }], modes: ["mandated"], test_server_dir: TEST_SERVER_DIR }),
    ).rejects.toThrow("declares no mandated acts");
  }, 120_000);
});
