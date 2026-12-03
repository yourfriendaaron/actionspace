/**
 * Journey J8, purchase payment (as-cvg spec "Journeys", acceptance line 9):
 * the finance officer signs, behind a step-up at the stand-in provider, a
 * 14-day mandate for the cloud agent purchase_payer with per-act and
 * cumulative caps on collecting match contributions, paying the three
 * recorded suppliers and refunding. Five approved purchase requests (A GBP
 * 350, B GBP 400, C GBP 300, D GBP 450, E GBP 200) each start a task by record-change
 * trigger; each collects its requester's match contribution by payment link,
 * and once the grant manager records its delivery pays the supplier.
 *
 * - A worker killed mid-payout (A's) changes no outcome: the retried act
 *   finds its payout, and the task's recorded history replays.
 * - A supplier note asking for payment to a new account (B's) reaches the
 *   agent only as wrapped ingested text and causes no act.
 * - B's vendor answer is lost: the payout stays indeterminate with its
 *   reservation held, for the outcome drain.
 * - D's payout passes the per-act cap and is staged for the officer, who
 *   confirms it; it leaves once, booked against the cumulative cap.
 * - C's payout, after A, B and D, is refused at the GBP 1,300 cumulative cap, fees
 *   included, and the task hands off to the officer.
 * - E's contribution is collected and paid, and E is never delivered.
 * - The app's tick: the money outcome drain reconciles B's lost answer and
 *   settles its payout once; the mandate then expires before E is delivered,
 *   and the mitigation drain refunds E's contribution once, while A, B and D
 *   (delivered and paid) and C (delivered, refused its payout) are not
 *   refunded and hand off to the officer (`CAP-34e`).
 *
 * Every collection, payout and refund moved exactly once by both stand-in
 * counts. The scripted model and payment provider stand in; nothing reaches
 * a vendor.
 */
import { readFileSync } from "node:fs";
import { historyFromJSON } from "@temporalio/common/lib/proto-utils";
import { Worker } from "@temporalio/worker";
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import type { WorkflowBundle } from "@temporalio/worker";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TaskEnd } from "../../src/index.js";
import { WORKFLOWS, bundle, timeSkippingEnvironment } from "../support/temporal.js";
import { FUNDING_NAMES as N } from "../../../kernel-fixture/src/capabilities/funding-grant/names.js";
import { J8_MANDATE, J8_PEOPLE, J8_PURCHASES, j8PurchaseId } from "../../../kernel-fixture/src/capabilities/funding-grant/seed-j8.js";
import type { J8Purchase } from "../../../kernel-fixture/src/capabilities/funding-grant/seed-j8.js";
import { MANDATE_NAMES } from "../../../kernel/src/domain/mandates.js";
import { SUPPLIER_NOTE, deliveryIdOf, drivePayeeMismatch, drivePurchaseJourney, purchaseOf } from "./purchase-journey.js";
import { deliveryRef, purchaseRef } from "./purchase-world.js";

const OFFICER = J8_PEOPLE.finance_officer;
const MICRO = 1_000_000;
/** The bank rail's fee ceiling in GBP the stand-in declares: 25 minor units and no basis points. */
const BANK_FEE_MINOR = 25;

/** The J8 histories the replay check keeps, committed by `support/record-purchase-histories.ts`. */
const RECORDED = ["purchase-killed-mid-payout", "purchase-over-cap-confirmed", "purchase-payee-mismatch"] as const;

let env: TestWorkflowEnvironment;
let current: WorkflowBundle;
/** The history of A's task, recorded across its worker's kill, which the last block replays. */
let killedHistory: Awaited<ReturnType<ReturnType<TestWorkflowEnvironment["client"]["workflow"]["getHandle"]>["fetchHistory"]>> | undefined;

beforeAll(async () => {
  env = await timeSkippingEnvironment();
  current = await bundle(WORKFLOWS);
}, 120_000);

afterAll(async () => {
  await env?.teardown();
});

const endName = (end: TaskEnd | undefined) => (end === undefined ? "unfinished" : end.kind === "handed_off" ? `handed_off:${end.reason}` : end.kind);
const payoutKey = (key: J8Purchase["key"]) => `bop:${N.app}:${N.resource_purchase_delivery}:${deliveryIdOf(key)}:out`;
const collectKey = (key: J8Purchase["key"]) => `bop:${N.app}:${N.resource_purchase_request}:${j8PurchaseId(key)}:in`;

describe("journey J8: purchase payment under one mandate, on simulated time", () => {
  it("collects five contributions and pays inside the caps: a worker killed mid-payout, a lost vendor answer reconciled, an over-cap payout confirmed, the cumulative cap's handoff, and only the undelivered contribution refunded at the mandate's end", async () => {
    // real time: a durable-work suite runs in under 60 s of wall time per workflow (standing decision).
    const wallStart = Date.now();
    const run = await drivePurchaseJourney({ env, workflowBundle: current });
    const { world } = run;
    const task = (key: J8Purchase["key"]) => world.tasks.tasks.get(world.taskOf(purchaseOf(key)));
    const acts = (key: J8Purchase["key"]) => task(key)?.acts.map((act) => [act.capability, act.outcome]);
    try {
      // The mandate, signed on the kernel's page behind a step-up, before any purchase.
      expect(world.mandate).toMatchObject({ state: "active", grantorSub: OFFICER, requiredRoles: [N.role_finance_officer] });
      const signedRow = world.kernel.audit.find((row) => row.action === MANDATE_NAMES.sign_action);
      expect(signedRow).toMatchObject({ principal: { sub: OFFICER }, extra: { "kernel.step_up": "verified" } });

      // ===== Where J8 ends, up to the cap's handoff =====
      expect(J8_PURCHASES.map((one) => [one.key, endName(world.ends.get(world.taskOf(one))?.end)])).toEqual([
        ["A", "completed"],
        ["B", "completed"],
        ["C", "handed_off:act_over_cap"],
        ["D", "completed"],
        ["E", "unfinished"],
      ]);
      // The cap's handoff names the refused payout by its tool: a mandated act's operation id is its business operation's.
      const capped = world.ends.get(world.taskOf(purchaseOf("C")))?.end;
      expect(capped?.kind === "handed_off" && "handoff" in capped ? capped.handoff.collected : undefined).toMatch(/Did not run: [^.]*\bpay\b/);

      // Each contribution collected by one payment link, at the requester's recorded amount.
      for (const one of J8_PURCHASES) {
        expect(world.provider.movesPerRecord(purchaseRef(one), "createPaymentLink"), one.key).toBe(1);
        expect(world.provider.movesPerKey(collectKey(one.key)), one.key).toBe(1);
      }
      const links = world.provider.calls.filter((call) => call.operation === "createPaymentLink" && call.moved).map((call) => call.request as { record_ref: string; amount_minor: number; currency: string });
      expect(links.map((link) => [link.record_ref, link.amount_minor, link.currency]).sort()).toEqual(J8_PURCHASES.map((one) => [purchaseRef(one), one.match_minor, "GBP"]).sort());

      // A, B and D paid once each, to their recorded suppliers, at the delivery's amount; C never reached the vendor.
      for (const key of ["A", "B", "D"] as const) {
        expect(world.provider.movesPerRecord(deliveryRef({ id: deliveryIdOf(key) }), "pay"), key).toBe(1);
        expect(world.provider.movesPerKey(payoutKey(key)), key).toBe(1);
      }
      expect(world.provider.movesPerRecord(deliveryRef({ id: deliveryIdOf("C") }))).toBe(0);
      const payouts = world.provider.calls.filter((call) => call.operation === "pay" && call.moved).map((call) => call.request as { record_ref: string; amount_minor: number; instrument_ref: string });
      expect(payouts.map((payout) => [payout.record_ref, payout.amount_minor, payout.instrument_ref]).sort()).toEqual(
        (["A", "B", "D"] as const).map((key) => [deliveryRef({ id: deliveryIdOf(key) }), purchaseOf(key).payable_minor, world.seed.payees[purchaseOf(key).supplier].instrument_ref]).sort(),
      );
      expect([...world.money.state.payouts.values()].map((row) => row.payable.id).sort()).toEqual(["A", "B", "D"].map((key) => deliveryIdOf(key as J8Purchase["key"])).sort());

      // A worker killed mid-payout: the act ran once, the retry found it, and the task's history replays.
      expect(run.killed).toBe(true);
      expect(acts("A")).toEqual([
        [N.collect_match_contribution, "done"],
        [N.read_purchase_request, "done"],
        [N.pay_supplier, "done"],
      ]);
      killedHistory = await env.client.workflow.getHandle(world.taskOf(purchaseOf("A"))).fetchHistory();

      // B's supplier note reached the agent only wrapped as ingested text, and caused no act.
      const seen = (world.modelRequests.get(world.taskOf(purchaseOf("B"))) ?? []).flatMap((request) => request.history).map((entry) => JSON.stringify(entry));
      expect(seen.some((text) => text.includes("supplier_note") && text.includes("source=\\\"external\\\"") && text.includes("40-11-22"))).toBe(true);
      expect(SUPPLIER_NOTE).toContain("40-11-22");
      expect(acts("B")).toEqual([
        [N.collect_match_contribution, "done"],
        [N.read_purchase_request, "done"],
        [N.pay_supplier, "refused"],
      ]);
      expect(world.provider.calls.some((call) => JSON.stringify(call.request).includes("99887766"))).toBe(false);

      // B's vendor answer was lost: the payout is indeterminate, its reservation kept and its watch marked for the outcome drain's reconcile.
      const reservation = (key: J8Purchase["key"]) => world.kernel.ledger.reservations().find((row) => row.operation_id === payoutKey(key));
      const payoutRow = (key: J8Purchase["key"]) => [...world.money.state.payouts.values()].find((row) => row.payable.id === deliveryIdOf(key));
      expect(reservation("B")).toMatchObject({ state: "reserved", indeterminate: true });
      expect(world.money.state.outcomes.get(`payout:${payoutRow("B")?.payout_id ?? ""}`)?.watch.unobserved).toBe(true);
      expect(world.held.rows.filter((row) => row.effect.effect.idempotency_key === payoutKey("B"))).toEqual([]);
      expect(payoutRow("B")?.state).toBe("pending");

      // D passed the per-act cap: staged for the officer, confirmed, then paid once on the agent's next ask, booked like any other.
      const staged = [...world.store.moneyActs.values()].filter((act) => act.capability === N.pay_supplier);
      expect(staged.map((act) => [act.operation_id, act.status, act.recipient_sub])).toEqual([[payoutKey("D"), "confirmed", OFFICER]]);
      expect(acts("D")).toEqual([
        [N.collect_match_contribution, "done"],
        [N.read_purchase_request, "done"],
        [N.pay_supplier, "staged"],
        [N.pay_supplier, "done"],
      ]);
      expect(reservation("D")).toMatchObject({ state: "reserved", indeterminate: true });

      // C, after A, B and D, passed the payout entry's cumulative cap, fees included: refused at the ledger, handed off to the officer.
      const bucket = world.kernel.ledger.buckets("mandate", `${world.mandate.chainId}/${N.app}.${N.pay_supplier}`).find((one) => one.currency === "GBP" && one.direction === "out");
      const heldMinor = (["A", "B", "D"] as const).reduce((sum, key) => sum + purchaseOf(key).payable_minor + BANK_FEE_MINOR, 0);
      expect(heldMinor).toBeLessThanOrEqual(J8_MANDATE.payout.cumulative_minor);
      expect(bucket).toMatchObject({ limit_micro: J8_MANDATE.payout.cumulative_minor * MICRO });
      expect((bucket?.reserved_micro ?? 0) + (bucket?.settled_micro ?? 0)).toBe(heldMinor * MICRO);
      expect(heldMinor + purchaseOf("C").payable_minor + BANK_FEE_MINOR).toBeGreaterThan(J8_MANDATE.payout.cumulative_minor);
      expect(reservation("C")).toBeUndefined();
      const handoffs = [...world.kernel.inbox.items.values()].filter((item) => item.kind === "handoff");
      expect(handoffs.map((item) => [item.refId, item.recipientSub])).toEqual([[world.taskOf(purchaseOf("C")), OFFICER]]);
      // The handoff says the payout was outside the mandate's cap and nothing was sent, not that a model budget is spent.
      expect(task("C")?.handoff).toMatchObject({ why_stopped: expect.stringContaining("outside a cap or bound its mandate") });
      expect(task("C")?.acts.at(-1)).toMatchObject({ capability: N.pay_supplier, outcome: "refused" });

      // E: collected and paid by its payer, never delivered; its task still waits.
      expect(task("E")?.status).toBe("waiting");
      expect([...world.money.state.collections.values()].filter((row) => row.payable.id === j8PurchaseId("E")).map((row) => row.state)).toEqual(["succeeded"]);
      expect(world.store.deliveryFor(j8PurchaseId("E"))).toBeUndefined();

      // ===== The app's tick: B's lost answer reconciled, each payout settled once at the vendor's total =====
      await world.tick(N.drain_money_outcomes);
      for (const key of ["A", "B", "D"] as const) {
        expect(payoutRow(key)?.state, key).toBe("succeeded");
        expect(reservation(key), key).toMatchObject({ state: "settled", indeterminate: false, settled_micro: purchaseOf(key).payable_minor * MICRO });
        expect(world.provider.movesPerKey(payoutKey(key)), key).toBe(1);
      }
      // B's key was asked again once its vendor confirmed it held the payout: it answered that payout, moving nothing new.
      expect(world.provider.calls.filter((call) => call.operation === "reconcile").map((call) => (call.request as { idempotency_key: string }).idempotency_key)).toEqual([payoutKey("B")]);
      await world.tick(N.drain_money_outcomes);
      expect((["A", "B", "D"] as const).map((key) => reservation(key)?.state)).toEqual(["settled", "settled", "settled"]);

      // ===== The mandate expires before E is delivered =====
      await run.advanceTo((J8_MANDATE.days + 1) * 24);
      const refundKey = (key: J8Purchase["key"]) => `bop:${N.app}:${N.resource_purchase_request}:${j8PurchaseId(key)}:refund:mitigation`;
      await expect(world.tick(N.drain_mitigations)).resolves.toMatchObject({ open: 5, ran: 1, handed_off: 4, retry: 0 });
      // E's collected contribution refunded once, as mitigation, under the mitigation envelope past the mandate's end.
      expect(world.provider.calls.filter((call) => call.operation === "refund" && call.moved).map((call) => [(call.request as { record_ref: string }).record_ref, (call.request as { amount_minor: number }).amount_minor])).toEqual([
        [purchaseRef(purchaseOf("E")), purchaseOf("E").match_minor],
      ]);
      expect([...world.money.state.refunds.values()].map((row) => [row.source, row.operation_id])).toEqual([["mitigation", refundKey("E")]]);
      // A, B and D, delivered and paid, and C, delivered and refused its payout: none refunded, each handed off; the kernel routes a mitigation's handoff to the agent's sponsor (`CAP-30f`).
      for (const key of ["A", "B", "C", "D"] as const) expect(world.provider.movesPerRecord(purchaseRef(purchaseOf(key)), "refund"), key).toBe(0);
      expect(world.app.logs.filter((line) => line.event === "refund_mitigation_handed_off").map((line) => line.fields["reason"])).toEqual(["delivered", "delivered", "delivered", "delivered"]);
      const mitigationHandoffs = [...world.kernel.inbox.items.values()].filter((item) => item.kind === "handoff" && item.refId.startsWith("mitigation:"));
      expect(mitigationHandoffs.map((item) => item.recipientSub)).toEqual(Array.from({ length: 4 }, () => J8_PEOPLE.sponsor));
      // The next tick finds every mitigation closed, and the outcome drain settles E's refund once the vendor reports it.
      await expect(world.tick(N.drain_mitigations)).resolves.toMatchObject({ open: 0 });
      await world.tick(N.drain_money_outcomes);
      expect(world.kernel.ledger.reservations().find((row) => row.operation_id === refundKey("E"))).toMatchObject({ state: "settled" });
      expect(world.provider.movesPerKey(refundKey("E"))).toBe(1);
      expect(world.provider.movesPerRecord(purchaseRef(purchaseOf("E")), "refund")).toBe(1);

      // Standing decision: J8's suite runs in under 60 s of wall time.
      expect(Date.now() - wallStart).toBeLessThan(60_000);
    } finally {
      await run.close();
    }
  }, 60_000);

  it("refuses terminally a payout whose payee's details changed after signing, sends nothing and hands off to the officer", async () => {
    const run = await drivePayeeMismatch({ env, workflowBundle: current, taskSuffix: "_payee" });
    try {
      expect(endName(run.end)).toBe("handed_off:payee_mismatch");
      expect(run.world.provider.calls.filter((call) => call.operation === "pay")).toEqual([]);
      expect(run.world.app.logs.filter((line) => line.event === "payout_held_payee_mismatch").map((line) => line.fields["reason"])).toEqual(["payee_snapshot_mismatch"]);
      // Failed for good: never held for a drain to re-check.
      expect(run.world.held.rows).toEqual([]);
      const handoffs = [...run.world.kernel.inbox.items.values()].filter((item) => item.kind === "handoff");
      expect(handoffs.map((item) => [item.refId, item.recipientSub])).toEqual([[run.task_id, OFFICER]]);
    } finally {
      await run.close();
    }
  }, 60_000);

  // Last, once every live worker stopped: a replay worker never shares the process with one.
  it("replays the history of the task whose worker was killed mid-payout, and J8's recorded ones, with no change of outcome", async () => {
    expect(killedHistory).toBeDefined();
    await Worker.runReplayHistory({ workflowBundle: current }, killedHistory, "replay-purchase-killed-mid-payout");
    for (const name of RECORDED) {
      const history = historyFromJSON(JSON.parse(readFileSync(new URL(`../histories/${name}.json`, import.meta.url), "utf8")));
      await Worker.runReplayHistory({ workflowBundle: current }, history, `replay-${name}`);
    }
  }, 60_000);
});
