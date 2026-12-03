/**
 * `WF-26` for contact sends on request (as-snp acceptance 1, `SEC-30`, `CAP-30c`): the reservation rows under a pause or a
 * demotion (`heldRows`), whose concurrent tasks retry
 * their acts on stepped simulated time. Every other row is in
 * `contacts-authority.runner-on-request.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { FAULT_INJECTION_SCENARIOS, heldRows, runFaultInjection } from "@yourfriendaaron/agent-runtime/fault-injection";
import { CONTACT_SENDER, watchedCompositions, watchedRepairs } from "./contacts-authority-app.js";
import { TEST_SERVER_DIR } from "./server-dir.js";


describe("contact sends under fault injection (WF-26, as-snp acceptance 1)", () => {
  it("drives the reservation point under a pause and a demotion in 'on_request', and no row fails", async () => {
    watchedCompositions.length = 0;
    const composed = watchedCompositions;
    const report = await runFaultInjection({ runtime: watchedRepairs, definitions: [CONTACT_SENDER], modes: ["on_request"], rows: heldRows, test_server_dir: TEST_SERVER_DIR });
    expect(report.results).toHaveLength(FAULT_INJECTION_SCENARIOS.filter((row) => row.mode === "on_request" && heldRows(row)).length);
    expect(new Set(report.results.map((r) => `${r.point} ${r.fault}`))).toEqual(new Set(["reservation pause", "reservation demotion"]));
    expect(report.results.filter((r) => r.failures.length > 0)).toEqual([]);
    // On request the provider sent nothing, and any send staged waits for its requester (`SEC-30`, `CAP-30c`): a hold at the reservation ends the task before it stages one.
    const rows = composed.flatMap((one) => [...one.memory.state.messages.values()]);
    expect(rows.filter((row) => row.status !== "awaiting_confirmation")).toEqual([]);
    expect(composed.flatMap((one) => one.provider.sends)).toEqual([]);
  }, 1_200_000);
});
