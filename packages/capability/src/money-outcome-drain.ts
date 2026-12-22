// SECURITY: settles or releases a money act's ledger reservation on the payment vendor's reported outcome, `contracts/security.md` "Security-sensitive paths".
/**
 * The money outcome drain (`CONN-22d`, `CAP-34d`, `CAP-18c`, `CONN-19`,
 * `ARCH-22`): the scheduled read of every sent money movement's outcome.
 * Nothing depends on a vendor webhook. A money capability watches each
 * collection, payout and refund it records (`MoneyOutcomeWatch`, on the same
 * unit, with the act's reservation); each run claims up to `batch` (50)
 * watches due a poll and, per watch:
 *
 * - a send whose answer was lost (`unobserved`) is asked by `reconcile`
 *   first: `failed` ends it failed and releases its reservation; `sent` asks
 *   the app's payment adapter again under the same key (`replay`), which the vendor answers
 *   with what it did, so the row learns the vendor's id; `unknown` waits;
 * - a sent movement's `status` maps to its row: a collection that succeeded
 *   records its payment (an amount other than the collection's is recorded as
 *   reported, `payment_amount_mismatch`) and settles its reservation at the
 *   collected amount; a payout that succeeded settles at the vendor's total,
 *   amount plus fee (`money_fee_over_ceiling` past its ceiling); a refund
 *   settles once the vendor's refunded total covers it; a failed or expired
 *   one releases its reservation. Each is settled or released once.
 * - a collected payment is watched after its collection for what the vendor
 *   reports later: a refund it made that no row holds (a `vendor` refund,
 *   `vendor_refund_unrecorded`), a chargeback (`disputed`, which refuses every
 *   refund, `payment_disputed`), the dispute's end, and its refunded states.
 *   A `succeeded` or `partially_refunded` status ends a dispute with the
 *   `disputed_minor` it carries: 0 frees the amount, more keeps it out of
 *   every refund. `refunded` ends it and keeps the amount out; no other
 *   state ends it.
 * - an outcome still unknown past its window (a card link's expiry plus the
 *   card rail's window, a bank payout's or a refund's window from its send)
 *   posts one `payment_outcome_overdue` item to the person the act was for,
 *   its reservation still held, and logs `payment_outcome_overdue`.
 *
 * A movement whose send has not happened (held at dispatch, or not yet sent)
 * is left alone: the held-effect drain sends it or fails it. The ledger is
 * told before the row records the outcome, and both are idempotent, so a
 * failure between them is finished on the next poll. Nothing here throws for
 * one watch; a store whose claim fails fails the run.
 *
 * An app wires it in a capability its tick invokes under
 * `<app>:effects.reconcile` (`ARCH-23`):
 *
 * ```ts
 * const report = await drainMoneyOutcomes({ app, store, handles, domain, provider, replay, ledger, inbox, logger, now, newId }, { correlation_id });
 * ```
 */
import type { AgentLedger, InboxPort } from "./agent-ports.js";
import type { EffectResult, ExternalEffect, InvocationContext } from "./invocation-context.js";
import { recordRefOf } from "./money.js";
import type { CollectionRecord, MoneyOutcomeKind, MoneyOutcomeWatch, MoneyOutcomeWatchWrite, MoneyStore, PayableRef, PaymentRecord, PayoutRecord } from "./money-store.js";
import { PAYMENT_PROVIDER_NAME } from "./payment-provider.js";
import type { PaymentProvider, PaymentStatus } from "./payment-provider.js";
import type { DomainHandles, Logger, UnitHandle } from "./ports.js";

/** `ARCH-22d`. The drain's timing and limits, the named constants a test holds the relations of. */
export const MONEY_OUTCOME_DRAIN = Object.freeze({
  /** The capability the tick invokes, and the job's name on its log lines. */
  job: "drain_money_outcomes",
  /** The host's schedule: the app's tick, every five minutes. */
  period_seconds: 300,
  /** How early or late the host may call one run. */
  jitter_seconds: 60,
  /** The most watches one run claims: 50 rows a pass. */
  batch: 50,
  /** A claimed watch is kept from every other run this long, and is due again after it. */
  poll_seconds: 200,
  /** A run starts no new poll past this (`ARCH-22e`). */
  run_budget_seconds: 120,
  /** One poll's worst case: the adapter bounds its own calls (`ERR-12`). */
  poll_worst_case_seconds: 30,
  /** A refund's outcome window from its send: card refunds land on the vendor's payout schedule. */
  refund_window_seconds: 3 * 24 * 3600,
  /** How long a collected payment is watched for a later refund or chargeback. */
  payment_watch_seconds: 120 * 24 * 3600,
  /** The overdue item's deadline from its post. */
  inbox_deadline_seconds: 7 * 24 * 3600,
});

export type MoneyOutcomeDrainSettings = {
  -readonly [K in Exclude<keyof typeof MONEY_OUTCOME_DRAIN, "job">]: number;
};

/** `ARCH-22d`, `ARCH-22g`: each relation the drain's timing holds, a line a test asserts. */
export function moneyOutcomeTimingRelations(settings: MoneyOutcomeDrainSettings = MONEY_OUTCOME_DRAIN): Record<string, boolean> {
  return {
    claim_outlasts_a_run: settings.poll_seconds > settings.run_budget_seconds + settings.poll_worst_case_seconds,
    run_fits_in_a_period: settings.run_budget_seconds + settings.poll_worst_case_seconds < settings.period_seconds,
    each_period_polls_again: settings.poll_seconds <= settings.period_seconds - settings.jitter_seconds,
  };
}

/**
 * The watch a money capability records beside its row (`CONN-22d`): the
 * act's reservation when it was reserved, and the person it was for.
 */
export function moneyOutcomeWatchOf(
  ctx: Pick<InvocationContext, "principal" | "acting_for" | "mandate">,
  kind: Exclude<MoneyOutcomeKind, "payment">,
  row_id: string,
  at: Date,
): MoneyOutcomeWatchWrite {
  const reservation_id = ctx.mandate?.reservation_id;
  return {
    kind,
    row_id,
    accountable_sub: ctx.acting_for.sub,
    watched_at: at,
    ...(reservation_id === undefined ? {} : { reservation_id }),
    ...(ctx.principal.type === "agent" ? { agent_sub: ctx.principal.sub } : {}),
  };
}

export interface MoneyOutcomeDrainDeps {
  /** The running app: the overdue item's app. */
  app: string;
  store: MoneyStore;
  handles: DomainHandles;
  /** The domain the money tables live in. */
  domain: string;
  provider: Pick<PaymentProvider, "status" | "reconcile" | "outcome_windows">;
  /**
   * The app's payment adapter asked again under a key the vendor confirmed it
   * holds (`reconcile` answered `sent`): it answers what the vendor did and
   * moves nothing new (`CONN-22a`), so a lost answer learns the vendor's id.
   * It is no dispatch: nothing leaves that had not left.
   */
  replay: (effect: ExternalEffect) => Promise<EffectResult | void>;
  /** The kernel's agent ledger: absent, a watch holding a reservation stays open. */
  ledger?: Pick<AgentLedger, "settle" | "release">;
  inbox: InboxPort;
  logger: Logger;
  now: () => Date;
  /** Ids for the payment and vendor refund rows the drain writes. */
  newId: (prefix: string) => string;
  /** Tests may shorten the drain's limits. */
  settings?: Partial<MoneyOutcomeDrainSettings>;
}

export interface MoneyOutcomeDrainReport {
  readonly claimed: number;
  /** Movements that succeeded, their reservations settled. */
  readonly succeeded: number;
  /** Movements that failed or expired, their reservations released. */
  readonly failed: number;
  /** Still pending at the vendor, or not sent yet. */
  readonly pending: number;
  /** Posted to the grantor past their window. */
  readonly overdue: number;
  /** Payment states recorded after collection: a refund, a dispute. */
  readonly recorded: number;
  /** A known outcome the ledger or store could not record: polled again. */
  readonly unrecorded: number;
  /** Claimed but not started: the run budget ran out. */
  readonly deferred: number;
}

type Final = "succeeded" | "failed";
type PollResult = Final | "pending" | "recorded" | "unrecorded";

export async function drainMoneyOutcomes(deps: MoneyOutcomeDrainDeps, args: { correlation_id: string }): Promise<MoneyOutcomeDrainReport> {
  const { job: _job, ...defaults } = MONEY_OUTCOME_DRAIN;
  const settings: MoneyOutcomeDrainSettings = { ...defaults, ...deps.settings };
  const { store, logger, correlation_id } = { ...deps, ...args };
  const started = deps.now();

  const inUnit = async <T>(read_only: boolean, work: (tx: UnitHandle) => Promise<T>): Promise<T> => {
    const unit = await deps.handles.begin({ domain: deps.domain, read_only });
    try {
      const result = await work(unit);
      await unit.commit();
      return result;
    } catch (err) {
      await unit.rollback().catch(() => undefined);
      throw err;
    }
  };

  const claimed = await inUnit(false, (tx) => store.dueOutcomes(tx, { now: started, limit: settings.batch, poll_seconds: settings.poll_seconds }));
  const counts = { succeeded: 0, failed: 0, pending: 0, overdue: 0, recorded: 0, unrecorded: 0, deferred: 0 };

  const unrecorded = (watch: MoneyOutcomeWatch, step: string): "unrecorded" => {
    logger.internal("payment_outcome_unrecorded", { correlation_id, kind: watch.kind, row_id: watch.row_id, step });
    return "unrecorded";
  };
  const end = async (tx: UnitHandle, watch: MoneyOutcomeWatch): Promise<void> => {
    await store.updateOutcome(tx, { kind: watch.kind, row_id: watch.row_id, ended_at: deps.now() });
  };
  /** The ledger first: settle and release are idempotent, so a row left unrecorded settles nothing twice. */
  const book = async (watch: MoneyOutcomeWatch, outcome: Final, total?: { currency: string; amount_minor: number }): Promise<boolean> => {
    if (watch.reservation_id === undefined) return true;
    if (deps.ledger === undefined) return false;
    try {
      if (outcome === "succeeded") {
        await deps.ledger.settle({ reservation_id: watch.reservation_id, correlation_id, ...(total === undefined ? {} : { vendor_total: total }) });
      } else {
        await deps.ledger.release({ reservation_id: watch.reservation_id, correlation_id });
      }
      return true;
    } catch {
      return false;
    }
  };
  /** Books the outcome, then records it on the row and ends the watch in one unit. */
  const finish = async (
    watch: MoneyOutcomeWatch,
    outcome: Final,
    record: (tx: UnitHandle) => Promise<unknown>,
    total?: { currency: string; amount_minor: number },
  ): Promise<PollResult> => {
    if (!(await book(watch, outcome, total))) return unrecorded(watch, "ledger");
    try {
      await inUnit(false, async (tx) => {
        await record(tx);
        await end(tx, watch);
      });
    } catch {
      return unrecorded(watch, "store");
    }
    logger.internal("payment_outcome_recorded", { correlation_id, kind: watch.kind, row_id: watch.row_id, state: outcome });
    return outcome;
  };

  /** `CONN-22d`: past its window, one item reaches the person the act was for; its reservation stays held. */
  const overdue = async (watch: MoneyOutcomeWatch, due: Date): Promise<PollResult> => {
    const now = deps.now();
    if (now.getTime() < due.getTime() || watch.overdue_at !== undefined) return "pending";
    try {
      await deps.inbox.post({
        kind: "payment_outcome_overdue",
        app: deps.app,
        ref_id: `${watch.kind}:${watch.row_id}`,
        rendered: `A ${watch.kind} through the payment provider has no final outcome past its window (${watch.kind} ${watch.row_id}). Its reservation stays held until the vendor reports one or you settle it.`,
        recipient_sub: watch.accountable_sub,
        ...(watch.agent_sub === undefined ? {} : { agent_sub: watch.agent_sub }),
        deadline: new Date(now.getTime() + settings.inbox_deadline_seconds * 1000),
        correlation_id,
      });
      await inUnit(false, (tx) => store.updateOutcome(tx, { kind: watch.kind, row_id: watch.row_id, overdue_at: now }));
    } catch {
      // The post is idempotent on (app, kind, ref_id): the next poll posts it again harmlessly.
      return unrecorded(watch, "overdue");
    }
    logger.internal("payment_outcome_overdue", {
      correlation_id,
      kind: watch.kind,
      row_id: watch.row_id,
      ...(watch.reservation_id === undefined ? {} : { reservation_id: watch.reservation_id }),
    });
    counts.overdue += 1;
    return "pending";
  };

  /**
   * `CONN-19`: a send whose answer was lost. The vendor's id when it holds the
   * movement, `failed` when it never took it, `unknown` while it cannot say.
   */
  const learn = async (watch: MoneyOutcomeWatch, operation_id: string, payable: PayableRef): Promise<string | "failed" | "unknown"> => {
    let answer: "sent" | "failed" | "unknown" = "unknown";
    try {
      const reconciled = await deps.provider.reconcile(operation_id);
      if (reconciled.outcome === "accepted") answer = reconciled.answer;
    } catch {
      answer = "unknown";
    }
    if (answer !== "sent") return answer;
    // The same key asked again answers what the vendor did; it moves nothing new (`CONN-22a`).
    const effect: ExternalEffect = { provider: PAYMENT_PROVIDER_NAME, target: recordRefOf(payable), idempotency_key: operation_id };
    let vendor_ref: unknown;
    try {
      vendor_ref = (await deps.replay(effect))?.["vendor_ref"];
    } catch {
      return "unknown";
    }
    if (typeof vendor_ref !== "string" || vendor_ref === "") return "unknown";
    const kind = watch.kind === "payment" ? undefined : watch.kind;
    if (kind !== undefined) await inUnit(false, (tx) => store.markSent(tx, { kind, row_id: watch.row_id, vendor_ref }));
    return vendor_ref;
  };

  const statusOf = async (payment_id: string, rail: "card_link" | "bank"): Promise<PaymentStatus | undefined> => {
    try {
      const answered = await deps.provider.status({ payment_id, rail });
      return answered.outcome === "accepted" ? answered : undefined;
    } catch {
      return undefined;
    }
  };

  /** A status whose every amount is a non-negative whole minor unit; anything else is no answer the drain may book (`DATA-12`). */
  const soundStatus = (status: PaymentStatus): boolean =>
    [status.amount_minor, status.fee_minor, status.refunded_minor, status.disputed_minor].every((one) => Number.isSafeInteger(one) && one >= 0);

  /**
   * What a collected payment's later status changes on its rows: a vendor-made
   * refund, a dispute or its end, its refunded state. `current` says no write
   * reached the payment after the vendor was asked: an older status never
   * lowers a disputed amount.
   */
  const applyPayment = async (tx: UnitHandle, payment: PaymentRecord, status: PaymentStatus, current: boolean): Promise<boolean> => {
    let changed = false;
    if (status.refunded_minor > 0) {
      const vendor = await store.recordVendorRefunded(tx, { payment_id: payment.payment_id, refund_id: deps.newId("rfd"), refunded_minor: status.refunded_minor });
      if (vendor !== undefined && vendor !== "not_found") changed = true;
    }
    if (status.state === "disputed" && payment.state !== "disputed") {
      await store.recordPaymentState(tx, { payment_id: payment.payment_id, state: "disputed", disputed_minor: status.disputed_minor > 0 ? status.disputed_minor : payment.collected_minor });
      logger.internal("payment_disputed", { correlation_id, payment_id: payment.payment_id });
      return true;
    }
    const paid = status.state === "succeeded" || status.state === "partially_refunded";
    if (payment.state === "disputed" && !(current && (paid || status.state === "refunded"))) return changed;
    // Only a paid state says what a dispute's end left disputed; `refunded` keeps the amount the row holds.
    const disputed = paid && (current || status.disputed_minor > payment.disputed_minor) ? status.disputed_minor : payment.disputed_minor;
    if (status.state !== "pending" && (status.state !== payment.state || disputed !== payment.disputed_minor)) {
      await store.recordPaymentState(tx, { payment_id: payment.payment_id, state: status.state, disputed_minor: disputed });
      changed = true;
    }
    return changed;
  };

  const pollCollection = async (watch: MoneyOutcomeWatch): Promise<PollResult> => {
    const row = await inUnit(true, (tx) => store.collection(tx, watch.row_id));
    if (row === undefined) return finish(watch, "failed", async () => undefined);
    if (row.state === "failed" || row.state === "expired" || row.state === "cancelled") return finish(watch, "failed", async () => undefined);
    let vendor_ref = row.vendor_ref;
    if (row.state === "open" && vendor_ref === undefined) {
      // A collection still unsent past its window reaches the person it was for: its held effect may yet send.
      if (!watch.unobserved) return overdue(watch, collectionDue(row));
      const learned = await learn(watch, row.operation_id, row.payable);
      if (learned === "failed") return finish(watch, "failed", (tx) => store.markCollection(tx, { collection_id: row.collection_id, to: "failed" }));
      if (learned === "unknown") return overdue(watch, collectionDue(row));
      vendor_ref = learned;
    }
    if (vendor_ref === undefined) return unrecorded(watch, "vendor_ref");
    const status = await statusOf(vendor_ref, "card_link");
    if (status === undefined || !soundStatus(status) || status.state === "pending") return row.state === "open" ? overdue(watch, collectionDue(row)) : "pending";
    if (status.state === "failed" || status.state === "expired") {
      const to = status.state;
      return finish(watch, "failed", (tx) => store.markCollection(tx, { collection_id: row.collection_id, to, vendor_ref }));
    }
    // A vendor total in another currency settles nothing; the person the act was for has it past the window (`CONN-22b`).
    if (status.currency !== row.currency) return overdue(watch, deps.now());
    return finish(
      watch,
      "succeeded",
      async (tx) => {
        const payment = await store.recordCollected(tx, { collection_id: row.collection_id, payment_id: deps.newId("pay"), collected_minor: status.amount_minor, currency: status.currency, vendor_ref });
        if (typeof payment === "string") throw new Error(`the collection could not be recorded: ${payment}`);
        await store.watchOutcome(tx, { kind: "payment", row_id: payment.payment_id, accountable_sub: watch.accountable_sub, watched_at: deps.now(), ...(watch.agent_sub === undefined ? {} : { agent_sub: watch.agent_sub }) });
        if (status.state !== "succeeded" || status.refunded_minor > 0) await applyPayment(tx, payment, status, false);
      },
      { currency: status.currency, amount_minor: status.amount_minor },
    );
  };

  const collectionDue = (row: CollectionRecord): Date => new Date(row.expires_at.getTime() + deps.provider.outcome_windows.card_link * 1000);

  const pollPayout = async (watch: MoneyOutcomeWatch): Promise<PollResult> => {
    const row: PayoutRecord | undefined = await inUnit(true, (tx) => store.payout(tx, watch.row_id));
    if (row === undefined || row.state === "failed") return finish(watch, "failed", async () => undefined);
    const due = new Date(watch.watched_at.getTime() + deps.provider.outcome_windows.bank * 1000);
    let vendor_ref = row.vendor_ref;
    if (vendor_ref === undefined) {
      if (row.state !== "pending" || !watch.unobserved) {
        // A payout still unsent past the bank window reaches the person it was for: its held effect may yet send, so the drain never fails it on time alone.
        if (row.state === "pending") return overdue(watch, due);
        return unrecorded(watch, "vendor_ref");
      }
      const learned = await learn(watch, row.operation_id, row.payable);
      if (learned === "failed") return finish(watch, "failed", (tx) => store.markPayout(tx, { payout_id: row.payout_id, to: "failed" }));
      if (learned === "unknown") return overdue(watch, due);
      vendor_ref = learned;
    }
    const status = await statusOf(vendor_ref, "bank");
    if (status === undefined || !soundStatus(status) || status.state === "pending") return overdue(watch, due);
    if (status.state === "failed" || status.state === "expired") {
      return finish(watch, "failed", (tx) => store.markPayout(tx, { payout_id: row.payout_id, to: "failed", vendor_ref }));
    }
    if (status.currency !== row.currency) return overdue(watch, deps.now());
    // A payout's final total is amount plus fee: above its fee ceiling the ledger records it and logs `money_fee_over_ceiling` (`CAP-18c`).
    return finish(watch, "succeeded", (tx) => store.markPayout(tx, { payout_id: row.payout_id, to: "succeeded", vendor_ref }), {
      currency: status.currency,
      amount_minor: status.amount_minor + status.fee_minor,
    });
  };

  const pollRefund = async (watch: MoneyOutcomeWatch): Promise<PollResult> => {
    const read = await inUnit(true, async (tx) => {
      const row = await store.refund(tx, watch.row_id);
      const payment = row === undefined ? undefined : await store.payment(tx, row.payment_id);
      const rows = row === undefined ? [] : await store.refundsFor(tx, row.payment_id);
      return { row, payment, rows };
    });
    const { row, payment } = read;
    if (row === undefined || payment === undefined || row.state === "failed") return finish(watch, "failed", async () => undefined);
    const total = { currency: row.currency, amount_minor: row.amount_minor };
    if (row.state === "succeeded") return finish(watch, "succeeded", async () => undefined, total);
    const due = new Date(watch.watched_at.getTime() + settings.refund_window_seconds * 1000);
    if (row.vendor_ref === undefined) {
      // A refund still unsent past its window reaches the person it was for: its held effect may yet send.
      if (!watch.unobserved) return overdue(watch, due);
      const learned = row.operation_id === undefined ? "unknown" : await learn(watch, row.operation_id, payment.payable);
      if (learned === "failed") return finish(watch, "failed", (tx) => store.markRefund(tx, { refund_id: row.refund_id, to: "failed" }));
      if (learned === "unknown") return overdue(watch, due);
    }
    const status = payment.vendor_ref === undefined ? undefined : await statusOf(payment.vendor_ref, "card_link");
    if (status === undefined || !soundStatus(status)) return overdue(watch, due);
    // A vendor total in another currency refunds nothing; the person the act was for has it past the window (`CONN-22b`).
    if (status.currency !== payment.currency) return overdue(watch, deps.now());
    // Covered once the vendor's refunded total reaches every refund the vendor made itself, whenever it was recorded, the app's refunds recorded before this one, and its own.
    const live = read.rows.filter((one) => one.state !== "failed");
    const own = live.filter((one) => one.source !== "vendor");
    const covering = [...live.filter((one) => one.source === "vendor"), ...own.slice(0, own.findIndex((one) => one.refund_id === row.refund_id) + 1)];
    if (status.refunded_minor < covering.reduce((sum, one) => sum + one.amount_minor, 0)) return overdue(watch, due);
    return finish(watch, "succeeded", (tx) => store.markRefund(tx, { refund_id: row.refund_id, to: "succeeded" }), total);
  };

  const pollPayment = async (watch: MoneyOutcomeWatch): Promise<PollResult> => {
    const payment = await inUnit(true, (tx) => store.payment(tx, watch.row_id));
    if (payment?.vendor_ref === undefined) return finish(watch, "failed", async () => undefined);
    const status = await statusOf(payment.vendor_ref, "card_link");
    const past = deps.now().getTime() >= watch.watched_at.getTime() + settings.payment_watch_seconds * 1000;
    if (status === undefined || !soundStatus(status)) return past ? finish(watch, "succeeded", async () => undefined) : "pending";
    // A vendor status in another currency reports nothing on this payment; no row records it (`CONN-22b`).
    if (status.currency !== payment.currency) return past ? finish(watch, "succeeded", async () => undefined) : "pending";
    try {
      const changed = await inUnit(false, async (tx) => {
        // `refundable` holds the row, so no write lands between this read and what the status records.
        const current = (await store.refundable(tx, payment.payment_id))?.payment;
        if (current === undefined) return false;
        if (status.amount_minor !== current.collected_minor && status.currency === current.currency) {
          await store.recordCollected(tx, { collection_id: current.collection_id, payment_id: current.payment_id, collected_minor: status.amount_minor, currency: status.currency });
        }
        const applied = await applyPayment(tx, current, status, current.version === payment.version);
        // A payment fully refunded has nothing left to report; one past its watch is no longer read.
        if (status.state === "refunded" || past) await end(tx, watch);
        return applied;
      });
      return changed ? "recorded" : "pending";
    } catch {
      return unrecorded(watch, "store");
    }
  };

  for (const watch of claimed) {
    if (deps.now().getTime() - started.getTime() >= settings.run_budget_seconds * 1000) {
      counts.deferred += 1;
      continue;
    }
    let result: PollResult;
    try {
      result =
        watch.kind === "collection"
          ? await pollCollection(watch)
          : watch.kind === "payout"
            ? await pollPayout(watch)
            : watch.kind === "refund"
              ? await pollRefund(watch)
              : await pollPayment(watch);
    } catch {
      result = unrecorded(watch, "read");
    }
    counts[result] += 1;
  }

  const report: MoneyOutcomeDrainReport = { claimed: claimed.length, ...counts };
  logger.internal("money_outcome_drain_finished", { correlation_id, ...report });
  return report;
}
