/**
 * The `funding` app's tick (`ARCH-22`, `ARCH-23`): the job capabilities its
 * host's schedule invokes under the funding service principal and
 * `funding:effects.reconcile`, each one run of a drain.
 *
 * - `drain_money_outcomes` reads every sent collection, payout and refund's
 *   outcome from the payment port and settles or releases its reservation
 *   (`drainMoneyOutcomes`, `CONN-22d`).
 * - `drain_mitigations` runs each ended mandate's recorded mitigation
 *   (`CAP-31c`): J8's collections grant their refund as mitigation, and the
 *   money step (`fundingMitigationSteps`, `CAP-34e`) cancels the purchase's
 *   open payment links, then refunds its contribution as the agent under the
 *   kernel's mitigation envelope, only when the purchase is undelivered.
 */
import { z } from "zod";
import { Conflict, MITIGATION_DRAIN, MONEY_OUTCOME_DRAIN, createMitigationDrain, drainMoneyOutcomes, recordRefOf } from "@yourfriendaaron/capability";
import type { Capability, DomainHandles, MitigationActArgs, MitigationDrainDeps, MitigationStep, MoneyOutcomeDrainDeps, MoneyStore, PaymentProvider, UnitHandle } from "@yourfriendaaron/capability";
import { FUNDING_MONEY_DOMAIN, PaymentDisputed, PurchaseDelivered } from "./money.js";
import { FUNDING_NAMES as N, qualified } from "./names.js";
import type { FundingGrantStore } from "./store.js";

/**
 * Runs `refund_match_contribution` through the app's invoker as the agent
 * under `envelope_id`, with the kernel's token for it (`act.sub` the
 * grantor); `expected_version` is the payment's version the step read.
 */
export type FundingRefundAct = (args: MitigationActArgs & { input: { purchase_request_id: string; expected_version: number } }) => Promise<unknown>;

/**
 * `CAP-34e`. The money mitigation step for each collection a mandated act
 * reserved: read the payment's version, then, for an undelivered purchase,
 * cancel its open links and refund its remainder at that version.
 */
export function fundingMitigationSteps(args: {
  store: FundingGrantStore;
  money: MoneyStore;
  provider: Pick<PaymentProvider, "cancelCollection">;
  handles: DomainHandles;
  refund: FundingRefundAct;
}): MitigationStep[] {
  const read = async <T>(work: (tx: UnitHandle) => Promise<T>, read_only = true): Promise<T> => {
    const unit = await args.handles.begin({ domain: FUNDING_MONEY_DOMAIN, read_only });
    try {
      const result = await work(unit);
      await unit.commit();
      return result;
    } catch (err) {
      await unit.rollback().catch(() => undefined);
      throw err;
    }
  };
  const payableOf = (target: MitigationActArgs["target"]) =>
    target === null || target.resource_type !== N.resource_purchase_request ? undefined : { type: N.resource_purchase_request, id: target.id };
  return [
    {
      capability: qualified(N.refund_match_contribution),
      money: true,
      async readVersion({ target }) {
        const payable = payableOf(target);
        if (payable === undefined) return undefined;
        return read(async (tx) => {
          const open = (await args.money.collectionsFor(tx, payable)).filter((one) => one.state === "open");
          const payment = await args.money.paymentFor(tx, payable);
          const refundable = payment === undefined ? undefined : await args.money.refundable(tx, payment.payment_id);
          const owed = refundable !== undefined && (refundable.remainder_minor > 0 || refundable.payment.disputed_minor > 0);
          // Nothing collected and no link open, or all of it returned: nothing is left to clean up.
          if (open.length === 0 && !owed) return undefined;
          return String(refundable?.payment.version ?? 0);
        });
      },
      async run(act) {
        const payable = payableOf(act.target);
        if (payable === undefined) return "done";
        // A delivered purchase keeps its links and its contribution; the refund's own transaction checks again under the payment's lock.
        if (args.store.deliveryFor(payable.id) !== undefined) return { hand_off: "delivered" };
        // First every open link of the record, so no payer pays after the refund.
        const open = await read(async (tx) => (await args.money.collectionsFor(tx, payable)).filter((one) => one.state === "open"));
        for (const collection of open) {
          // A link not yet known at the vendor is cancelled once the outcome drain learns its id: the mitigation stays open until then.
          if (collection.vendor_ref === undefined) throw new Error("an open payment link is not yet known at the vendor");
          const cancelled = await args.provider.cancelCollection({
            idempotency_key: `${collection.operation_id}:cancel`,
            record_ref: recordRefOf(payable),
            payment_id: collection.vendor_ref,
          });
          if (cancelled.outcome === "retryable") throw new Error("the payment provider could not cancel a payment link");
          // A link the payer paid meanwhile answers not open: its payment is the outcome drain's to record.
          if (cancelled.outcome === "accepted") await read((tx) => args.money.markCollection(tx, { collection_id: collection.collection_id, to: "cancelled" }), false);
        }
        const payment = await read((tx) => args.money.paymentFor(tx, payable));
        if (payment === undefined) return act.version === "0" ? "done" : "version_mismatch";
        try {
          const answered = await args.refund({ ...act, input: { purchase_request_id: payable.id, expected_version: Number(act.version) } });
          // A refund its policy staged for the finance officer moved nothing: the cleanup is not done, and a person has it.
          const status = (answered as { status?: unknown } | null | undefined)?.status;
          return status === "sent" ? "done" : { hand_off: "not_sent" };
        } catch (err) {
          if (err instanceof PurchaseDelivered) return { hand_off: "delivered" };
          if (err instanceof PaymentDisputed) return { hand_off: "disputed" };
          if (err instanceof Conflict) return "version_mismatch";
          throw err;
        }
      },
    },
  ];
}

const count = z.number().int().nonnegative();
const outcomes = z.object({ claimed: count, succeeded: count, failed: count, pending: count, overdue: count });
const mitigations = z.object({ open: count, ran: count, handed_off: count, closed: count, retry: count });

const drain = { required_scope: N.scope_reconcile, data_class: "internal", resource_type: N.resource_drain, surfaces: ["job"], failure_states: [] } as const;

/** `drain_money_outcomes`: one run of the money outcome drain, its counts on the run's one audit row. */
export function defineDrainMoneyOutcomes(deps: () => MoneyOutcomeDrainDeps): Capability<z.ZodType<Record<string, never>>, typeof outcomes> {
  const input = z.strictObject({});
  return {
    ...drain,
    name: MONEY_OUTCOME_DRAIN.job,
    title: "Run the money outcome drain",
    summary: "Reads each sent collection, payout and refund's outcome from the payment provider, records it and settles or releases its reservation; one past its window goes to the grantor.",
    side_effects: ["write", "external"],
    audit_action: `${N.app}.${MONEY_OUTCOME_DRAIN.job}`,
    input,
    output: outcomes,
    handler: async (_input, ctx) => {
      const out = await drainMoneyOutcomes(deps(), { correlation_id: ctx.correlation_id });
      for (const key of ["claimed", "succeeded", "failed", "pending", "overdue", "recorded", "unrecorded", "deferred"] as const) ctx.auditExtra(`${N.app}.money_${key}`, out[key]);
      return { claimed: out.claimed, succeeded: out.succeeded, failed: out.failed, pending: out.pending, overdue: out.overdue };
    },
  };
}

/** `drain_mitigations`: one run of the mitigation drain, its counts on the run's one audit row. */
export function defineDrainMitigations(deps: () => MitigationDrainDeps): Capability<z.ZodType<Record<string, never>>, typeof mitigations> {
  const input = z.strictObject({});
  return {
    ...drain,
    name: MITIGATION_DRAIN.job,
    title: "Run the mitigation drain",
    summary: "Runs each ended mandate's recorded cleanup acts: an undelivered purchase's open links cancelled and its contribution refunded, a delivered one handed to the grantor.",
    side_effects: ["write"],
    audit_action: `${N.app}.${MITIGATION_DRAIN.job}`,
    input,
    output: mitigations,
    handler: async (_input, ctx) => {
      const out = await createMitigationDrain(deps())({ correlation_id: ctx.correlation_id });
      for (const key of ["mandates", "open", "ran", "handed_off", "closed", "retry", "deferred"] as const) ctx.auditExtra(`${N.app}.mitigation_${key}`, out[key]);
      return { open: out.open, ran: out.ran, handed_off: out.handed_off, closed: out.closed, retry: out.retry };
    },
  };
}
