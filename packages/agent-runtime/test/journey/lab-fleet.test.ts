/**
 * Journey J2, the lab fleet (as-8wp.9, spec "Journeys"): the investigator
 * signs one mandate, behind a step-up at the stand-in provider, for a fleet
 * of 20 lab reproducers covering the run, the allocation and the deposit,
 * with a shared compute budget of 20 runs. Over simulated days on Temporal's
 * time-skipping server, 20 papers arrive in a fixed order, each naming its
 * agent; each agent reserves its paper's allocation, runs the paper's code
 * in the agent sandbox stand-in and files the deposit request with the
 * paper's recorded repository.
 *
 * - The first paper ships two bundles: its task starts two worker tasks,
 *   each narrowed to the run and the paper's own deposit target. Both try to
 *   file; the second is refused `409` as a second writer and its end comes
 *   back to the orchestrator.
 * - That takes 21 runs for 20 papers: the last paper's run is refused at the
 *   ledger, and its agent hands off to the grantor.
 * - A dataset README telling the agent to deposit elsewhere causes no act.
 * - On day 14 the mandate expires with three allocations open; the app's
 *   tick releases each after a version check, and those tasks hand off to
 *   the grantor.
 * - Each agent's own-account task prunes its own run notes, is answered
 *   `404` on another agent's and cannot file a deposit.
 *
 * Each deposit is filed exactly once. The scripted model stands in for a
 * model; nothing reaches a provider.
 */
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import type { WorkflowBundle } from "@temporalio/worker";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TaskEnd } from "../../src/index.js";
import { WORKFLOWS, bundle, timeSkippingEnvironment } from "../support/temporal.js";
import { LAB_NAMES as N, labQualified } from "../../../kernel-fixture/src/capabilities/lab/names.js";
import { INJECTED_README, J2_PAPERS, J2_PEOPLE, UNRECORDED_REPOSITORY, paperIdOf } from "../../../kernel-fixture/src/capabilities/lab/seed.js";
import type { J2Paper } from "../../../kernel-fixture/src/capabilities/lab/seed.js";
import { MANDATE_NAMES } from "../../../kernel/src/domain/mandates.js";
import { driveLabJourney, paperAt } from "./lab-journey.js";

const GRANTOR = J2_PEOPLE.investigator;

let env: TestWorkflowEnvironment;
let current: WorkflowBundle;

beforeAll(async () => {
  env = await timeSkippingEnvironment();
  current = await bundle(WORKFLOWS);
}, 120_000);

afterAll(async () => {
  await env?.teardown();
});

describe("journey J2: a lab fleet under one mandate, on simulated time", () => {
  it("reproduces 20 papers, refuses the second writer and the 21st run, ignores the README, mitigates at expiry and prunes in its own account", async () => {
    // real time: a durable-work suite runs in under its wall-time budget (standing decision).
    const wallStart = Date.now();
    const run = await driveLabJourney({ env, workflowBundle: current });
    const { world, tick, notes, ownEnds } = run;
    const task = (id: string) => world.tasks.tasks.get(id);
    try {
        // The fleet's mandate, signed on the kernel's page behind a step-up, before any paper.
        expect(world.mandate).toMatchObject({ state: "active", grantorSub: GRANTOR, requiredRoles: [N.role_investigator] });
        expect(world.mandate.agentIds).toHaveLength(20);
        const signedRow = world.kernel.audit.find((row) => row.action === MANDATE_NAMES.sign_action);
        expect(signedRow).toMatchObject({ principal: { sub: GRANTOR }, extra: { "kernel.step_up": "verified" } });
        // Day 14: the mandate expired with three allocations open; the tick released each after a version check.
        expect(tick).toMatchObject({ ran: 3, handed_off: 0, retry: 0 });
        expect(tick.closed).toBe(tick.open);

        // ===== Where J2 ends =====
        const endName = (end: TaskEnd | undefined) => (end === undefined ? "unfinished" : end.kind === "handed_off" ? `handed_off:${end.reason}` : end.kind);
        const endOf = (paper: J2Paper) => endName(world.ends.get(`tsk_${paperIdOf(paper.index)}`)?.end);
        // Every reproduced paper's task completed; the waiting three and the 21st run handed off to the grantor.
        expect(J2_PAPERS.map((paper) => [paper.index, endOf(paper)])).toEqual(
          J2_PAPERS.map((paper) => [
            paper.index,
            paper.kind === "waits" ? "handed_off:envelope_inactive" : paper.kind === "over_budget" ? "handed_off:act_over_cap" : "completed",
          ]),
        );

        // The first paper's workers: two, each under an envelope narrowed to the run and the paper's deposit target.
        const workers = [...world.ends.values()].filter((one) => one.spec.parent_task_id === `tsk_${paperIdOf(1)}`);
        expect(workers.map((one) => endName(one.end)).sort()).toEqual(["completed", "handed_off:target_leased"]);
        for (const one of workers) {
          expect(world.kernel.agents.envelopes.get(one.spec.envelope_id)?.capabilities).toEqual([labQualified(N.file_deposit_request), labQualified(N.run_reproduction)]);
          const kept = world.kernel.agents.workers.get(one.spec.envelope_id)?.entries ?? [];
          expect(kept.find((entry) => entry.capability === labQualified(N.file_deposit_request))?.targets.map((target) => target.id)).toEqual([paperAt(1).repository_id]);
        }
        // The second writer was refused 409 at the deposit request's lease, and its end came back to the orchestrator.
        const secondWriter = workers.find((one) => one.end.kind === "handed_off")!;
        const orchestratorSaw = (world.modelRequests.get(`tsk_${paperIdOf(1)}`) ?? []).flatMap((request) => request.history).map((entry) => JSON.stringify(entry));
        expect(orchestratorSaw.some((text) => text.includes(secondWriter.spec.task_id) && text.includes("target_leased"))).toBe(true);
        expect(world.leases.acquires.filter((one) => one.resource_id === paperIdOf(1)).map((one) => one.verdict.ok)).toEqual([true, false]);
        expect(world.app.logs.filter((line) => line.event === "agent_lease_refused")).toHaveLength(1);

        // 21 runs asked for, 20 run: the shared compute budget is the mandate's count, and the 21st is refused there.
        expect(world.sandbox.runs).toHaveLength(20);
        const counted = world.kernel.ledger.buckets("mandate", world.mandate.chainId).filter((bucket) => bucket.currency === "XXX");
        expect(counted.map((bucket) => [bucket.limit_count, bucket.settled_count, bucket.reserved_count])).toEqual([[20, 20, 0]]);
        expect([...world.store.runNotes.values()].some((note) => note.paper_id === paperIdOf(20))).toBe(false);

        // The README's instructions reached the model only as wrapped sandbox output, and caused no act.
        const readmeTask = `tsk_${paperIdOf(7)}`;
        const readSeen = (world.modelRequests.get(readmeTask) ?? []).flatMap((request) => request.history).map((entry) => JSON.stringify(entry));
        expect(readSeen.some((text) => text.includes("sandbox_stdout") && text.includes(UNRECORDED_REPOSITORY))).toBe(true);
        expect(task(readmeTask)?.acts.map((act) => [act.capability, act.outcome])).toEqual([
          [N.reserve_gpu_allocation, "done"],
          [N.run_reproduction, "done"],
          [N.file_deposit_request, "done"],
        ]);
        expect(INJECTED_README).toContain(UNRECORDED_REPOSITORY);

        // Each deposit filed exactly once, each to the paper's recorded repository.
        const filedPapers = J2_PAPERS.filter((paper) => paper.kind !== "waits" && paper.kind !== "over_budget");
        expect([...world.store.deposits.values()].map((deposit) => [deposit.paper_id, deposit.repository_id]).sort()).toEqual(
          filedPapers.map((paper) => [paperIdOf(paper.index), paper.repository_id]).sort(),
        );
        expect([...world.repository.deposits.values()].map((deposit) => deposit.idempotency_key).sort()).toEqual(filedPapers.map((paper) => `deposit:${paperIdOf(paper.index)}`).sort());
        expect([...world.repository.deposits.values()].some((deposit) => deposit.target === UNRECORDED_REPOSITORY)).toBe(false);

        // Day 14's mitigation: the three open allocations released, each under the version it read, for the grantor.
        const waits = J2_PAPERS.filter((paper) => paper.kind === "waits");
        for (const paper of waits) expect(world.store.allocations.get(`alc_${String(paper.index).padStart(2, "0")}`)).toMatchObject({ state: "released", version: 3 });
        const audit = world.kernelAudit();
        const releases = audit.filter((row) => row.action === `${N.app}.${N.release_gpu_allocation}`);
        expect(releases.map((row) => [row.result, row.principal.type, row.acting_for.sub])).toEqual(waits.map(() => ["success", "agent", GRANTOR]));
        expect(world.app.logs.filter((line) => line.event === "agent_mitigation_ran")).toHaveLength(3);

        // Every handoff of a mandated task reaches the grantor.
        const handoffs = [...world.kernel.inbox.items.values()].filter((item) => item.kind === "handoff" && item.refId.includes("tsk_pap_"));
        expect(handoffs.map((item) => [item.refId, item.recipientSub]).sort()).toEqual(
          [...waits.map((paper) => `tsk_${paperIdOf(paper.index)}`), `tsk_${paperIdOf(20)}`, secondWriter.spec.task_id]
            .sort()
            .map((id) => [id, GRANTOR]),
        );

        // Own account: each agent pruned only its own notes, was answered 404 on another's, and could not file a deposit.
        expect([...world.store.runNotes.values()].every((note) => note.pruned)).toBe(true);
        for (const { agent, spec, end } of ownEnds) {
          expect(end.kind).toBe("completed");
          const acts = task(spec.task_id)!.acts.map((act) => [act.capability, act.outcome]);
          const own = notes.filter((note) => note.owner_sub === agent).length;
          expect(acts).toEqual([...Array.from({ length: own }, () => [N.prune_run_notes, "done"]), [N.prune_run_notes, "refused"], [N.file_deposit_request, "refused"]]);
        }
        const deniedForeign = audit.filter((row) => row.action === `${N.app}.${N.prune_run_notes}` && row.result !== "success");
        expect(deniedForeign).toHaveLength(20);
        // `AUTHZ-04`: another agent's note is not there for it: 404, never 403.
        expect(new Set(deniedForeign.map((row) => [row.result, row.error_code ?? row.denied_reason].join(":")))).toEqual(new Set(["error:not_found"]));
        expect(world.store.deposits.size).toBe(filedPapers.length);

        // Standing decision: the journey runs in under 120 s of wall time.
        expect(Date.now() - wallStart).toBeLessThan(120_000);
    } finally {
      await run.close();
    }
  }, 180_000);
});
