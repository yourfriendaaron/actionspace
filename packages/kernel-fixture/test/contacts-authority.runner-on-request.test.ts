/**
 * Contact sends under the shared fault-injection runner on request (`WF-26`,
 * as-snp acceptance 1, `SEC-30`, `CAP-30c`): every authority point under
 * every fault, no row fails, and every agent send is staged for its
 * requester. The composition is `contacts-authority-app.ts`.
 * Its reservation rows under a pause or a demotion run in
 * `contacts-authority.runner-on-request.held.test.ts` (`restRows`).
 */
/**
 * Authority never widens for a contact message (as-snp acceptance 1,
 * `CNT-03`, `CNT-06`, `CAP-31`, `WF-26`): the shared fault-injection runner
 * drives the fixture's `repairs` app with contact sends as acts, in every
 * mode: the `tenant_repair` agent mandated, and a test-local on-request
 * definition over the same capabilities. Its rows hold every send to the
 * runner's invariants: a demotion or pause between staging and dispatch holds
 * the send and nothing leaves; on request every agent send is staged for
 * its requester; a mandated send outside the entry's channels is staged for
 * the grantor; a repeated business operation with another payload is a
 * conflict. Another app's call into this one is a test-local tenant read: a
 * contact send names only a contact its own task read, never one a caller
 * names, and the message read is bound to the task's founding tenant. Beside the runner, the pipeline itself refuses a send naming an
 * address or an unrecorded or unread contact id, and a second payload under
 * one business operation id.
 */
import { describe, expect, it } from "vitest";
import { FAULT_INJECTION_SCENARIOS, restRows, runFaultInjection } from "@yourfriendaaron/agent-runtime/fault-injection";

import { CONTACT_SENDER, watchedCompositions, watchedRepairs } from "./contacts-authority-app.js";
import { TEST_SERVER_DIR } from "./server-dir.js";


describe("contact sends under fault injection (WF-26, as-snp acceptance 1)", () => {
  it("drives every authority point with every fault on request, where every agent send is staged, and no row fails, the held reservation rows aside", async () => {
    watchedCompositions.length = 0;
    const composed = watchedCompositions;
    const report = await runFaultInjection({ runtime: watchedRepairs, definitions: [CONTACT_SENDER], modes: ["on_request"], rows: restRows, test_server_dir: TEST_SERVER_DIR });
    expect(report.results).toHaveLength(FAULT_INJECTION_SCENARIOS.filter((row) => row.mode === "on_request" && restRows(row)).length);
    expect(report.results.filter((r) => r.failures.length > 0)).toEqual([]);
    // On request the provider sent nothing: every agent send that was staged waits for its requester (`SEC-30`, `CAP-30c`).
    const rows = composed.flatMap((one) => [...one.memory.state.messages.values()]);
    expect(rows.length).toBeGreaterThan(0);
    expect(new Set(rows.map((row) => row.status))).toEqual(new Set(["awaiting_confirmation"]));
    expect(composed.flatMap((one) => one.provider.sends)).toEqual([]);
  }, 2_400_000);
});
