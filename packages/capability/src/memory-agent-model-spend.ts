/**
 * An in-memory agent ledger (as-fsy.5, `CAP-18b`) for tests and the
 * in-process fixture: the kernel ledger's rules over one process's memory.
 * A bucket per kind, subject, window and currency holds its limits, what is
 * reserved and what is settled, in micro-units and counts; a reserve plans
 * its buckets with the kernel's own `planAgentLedgerReservation`, then checks
 * and books every one in one synchronous step, so concurrent callers never
 * pass a limit together. It is idempotent on `operation_id`: a repeat with
 * another payload is `Conflict` (`CAP-31a`), and one with a later deadline
 * holds the reservation until an hour past it. Settle and release are
 * idempotent on `reservation_id`, and a settle in a currency the reservation
 * never booked is `Conflict` and moves nothing; `recover` releases what its deadline plus
 * the recovery window has passed, as the kernel's drain does, except a
 * reservation marked indeterminate (`DATA-14`). A money act books its
 * direction's buckets and settles to the vendor's total, as the kernel does
 * (`CAP-18c`). It serves one app's tasks:
 * an orchestrator task's bucket is keyed on the task id alone, where the
 * kernel keys it on the calling app and the task id.
 */
import type { AgentLedger, AgentLedgerWindow, AgentMitigation, ModelSpendLedger, MoneyDirection, ReserveVerdict } from "./agent-ports.js";
import { AGENT_LEDGER_COUNT_CURRENCY, KernelUnreachable } from "./agent-ports.js";
import type { AgentBudgetRow, AgentLedgerBucketKind, AgentLedgerMandate, AgentTaskBucketRow } from "./agent-reservation.js";
import {
  MICRO_PER_MINOR,
  agentLedgerBucketFits,
  agentLedgerBucketKey,
  agentLedgerRetryAfter,
  agentReservationDimensions,
  planAgentLedgerReservation,
} from "./agent-reservation.js";
import { Conflict, Forbidden } from "./errors.js";
import { liveAuthorityVerdict } from "./live-authority.js";
import type { Logger } from "./ports.js";

/** The kernel releases an unsettled reservation this long after its round's deadline. */
export const MODEL_SPEND_RECOVERY_WINDOW_SECONDS = 60 * 60;

/** The most minor units one vendor total may carry, as the kernel route's `MINOR` schema holds it (`DATA-12`). */
const MAX_VENDOR_TOTAL_MINOR = Math.floor(Number.MAX_SAFE_INTEGER / MICRO_PER_MINOR);

export interface MemoryModelSpendBucket {
  readonly limit_micro: number;
  readonly reserved_micro: number;
  readonly settled_micro: number;
}

export interface MemoryModelSpendReservation {
  readonly reservation_id: string;
  readonly operation_id: string;
  readonly agent_sub: string;
  readonly envelope_id: string;
  readonly app: string;
  readonly currency: string;
  readonly amount_micro: number;
  readonly window_day: string;
  readonly release_after: Date;
  readonly state: "reserved" | "settled" | "released";
  readonly settled_micro?: number;
}

export interface MemoryModelSpendLedger extends ModelSpendLedger {
  /** The cloud agent's model budget per UTC day in `currency`; absent, every reserve is refused. */
  setBudget(agent_sub: string, currency: string, per_day_micro: number): void;
  bucket(agent_sub: string, currency: string, window_day: string): MemoryModelSpendBucket | undefined;
  reservations(): readonly MemoryModelSpendReservation[];
  /** While true every method throws `KernelUnreachable`, as a client does when the kernel is down. */
  unreachable: boolean;
  /** Releases each reservation whose recovery horizon `now` has passed; returns how many. */
  recover(now: Date): number;
}

/** One bucket of any kind, with its counts. */
export interface MemoryAgentLedgerBucket extends MemoryModelSpendBucket {
  readonly kind: AgentLedgerBucketKind;
  readonly subject: string;
  readonly window_kind: AgentLedgerWindow;
  readonly window_start: string;
  readonly currency: string;
  /** A money act's direction (`CAP-18c`); every other reservation books `out`. */
  readonly direction: MoneyDirection;
  readonly limit_count: number | null;
  readonly reserved_count: number;
  readonly settled_count: number;
}

export interface MemoryAgentLedgerReservation extends MemoryModelSpendReservation {
  readonly kind: "model_round" | "sandbox" | "act";
  /** The agent task the reservation spends for, as the kernel records it (`CAP-18b`). */
  readonly task_id?: string;
  readonly count: number;
  readonly exposure_micro: number;
  readonly payload_hash?: string;
  readonly mandate_chain_id?: string;
  readonly mitigation?: AgentMitigation;
  /** Held for an effect whose outcome is unknown: recovery never releases it. */
  readonly indeterminate: boolean;
  /** The natural key of each bucket booked, with what was booked there. */
  readonly buckets: readonly { readonly key: string; readonly amount_micro: number; readonly count: number }[];
}

/** A mandate the stand-in books acts under, as the kernel reads `kernel.mandate`. */
export interface MemoryAgentLedgerMandate extends AgentLedgerMandate {
  readonly id: string;
  readonly agent_ids: readonly string[];
  readonly state: "draft" | "active" | "revoked" | "replaced" | "expired";
  readonly not_before: Date;
}

export interface MemoryAgentLedger extends Omit<MemoryModelSpendLedger, "reserve" | "settle" | "release" | "reservations">, AgentLedger {
  /** A grantor's or organisation's budget, as `set_agent_budget` writes it. */
  setAgentBudget(budget: AgentBudgetRow): void;
  setMandate(mandate: MemoryAgentLedgerMandate): void;
  /** Opens an orchestrator task's bucket, as the fleet's worker allowance does; a second of its window kind and currency, whatever its day, opens and widens nothing. */
  openTaskBucket(task_id: string, bucket: AgentTaskBucketRow): void;
  /** Every bucket of a kind and subject. */
  buckets(kind: AgentLedgerBucketKind, subject: string): readonly MemoryAgentLedgerBucket[];
  reservations(): readonly MemoryAgentLedgerReservation[];
}

function utcDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

type MutableBucket = { -readonly [K in keyof MemoryAgentLedgerBucket]: MemoryAgentLedgerBucket[K] };

export function createMemoryModelSpendLedger(options: { now: () => Date; newId?: () => string }): MemoryModelSpendLedger {
  return createMemoryAgentLedger(options);
}

export function createMemoryAgentLedger(options: {
  now: () => Date;
  newId?: () => string;
  /** The envelope's organisation (its tenant); default `default`. */
  organisationOf?: (envelope_id: string) => string | undefined;
  /** The mandate a mandated envelope was opened on, as the kernel reads `agent_envelope.mandate_id`; default none. */
  mandateOf?: (envelope_id: string) => string | undefined;
  /** The act a mitigation envelope cleans up after, as the kernel reads `agent_envelope.mitigation_reservation_id`; default none. */
  mitigationReservationOf?: (envelope_id: string) => string | undefined;
  /** Where `money_fee_over_ceiling` goes; absent, nowhere. */
  logger?: Pick<Logger, "internal">;
}): MemoryAgentLedger {
  const modelBudgets = new Map<string, number>();
  const budgets = new Map<string, AgentBudgetRow>();
  const mandates = new Map<string, MemoryAgentLedgerMandate>();
  const taskBuckets = new Map<string, AgentTaskBucketRow[]>();
  const buckets = new Map<string, MutableBucket>();
  const byId = new Map<string, MemoryAgentLedgerReservation>();
  const byOperation = new Map<string, string>();
  let counter = 0;
  const newId = options.newId ?? (() => `rsv_${String(++counter).padStart(6, "0")}`);
  const organisationOf = options.organisationOf ?? (() => "default");
  const budgetKey = (agent: string, currency: string) => `${agent}\u0000${currency}`;
  const cloudAgentKey = (agent: string, currency: string, day: string) =>
    agentLedgerBucketKey({ kind: "cloud_agent", subject: agent, window_kind: "utc_day", window_start: day, currency, direction: "out" });

  /**
   * Moves a reservation's holds off its buckets, and `settled` (per currency,
   * and a count) onto them; with no count, each count bucket settles what it booked.
   */
  const move = (found: MemoryAgentLedgerReservation, held: boolean, settled: ReadonlyMap<string, number>, settledCount: number | undefined): void => {
    for (const booked of found.buckets) {
      const bucket = buckets.get(booked.key)!;
      if (held) {
        bucket.reserved_micro -= booked.amount_micro;
        bucket.reserved_count -= booked.count;
      }
      if (bucket.currency === AGENT_LEDGER_COUNT_CURRENCY) bucket.settled_count += settledCount ?? booked.count;
      else bucket.settled_micro += settled.get(bucket.currency) ?? 0;
    }
  };

  const ledger: MemoryAgentLedger = {
    unreachable: false,

    setBudget(agent_sub, currency, per_day_micro) {
      modelBudgets.set(budgetKey(agent_sub, currency), per_day_micro);
    },

    setAgentBudget(budget) {
      budgets.set([budget.kind, budget.subject, budget.window_kind, budget.currency].join("\u0000"), { ...budget });
    },

    setMandate(mandate) {
      mandates.set(mandate.id, mandate);
    },

    openTaskBucket(task_id, bucket) {
      const open = taskBuckets.get(task_id) ?? [];
      if (open.some((held) => held.window_kind === bucket.window_kind && held.currency === bucket.currency)) return;
      taskBuckets.set(task_id, [...open, { ...bucket }]);
    },

    bucket(agent_sub, currency, window_day) {
      const found = buckets.get(cloudAgentKey(agent_sub, currency, window_day));
      return found === undefined ? undefined : { limit_micro: found.limit_micro, reserved_micro: found.reserved_micro, settled_micro: found.settled_micro };
    },

    buckets(kind, subject) {
      return [...buckets.values()].filter((b) => b.kind === kind && b.subject === subject).map((b) => ({ ...b }));
    },

    reservations() {
      return [...byId.values()];
    },

    async reserve(input): Promise<ReserveVerdict> {
      if (ledger.unreachable) throw new KernelUnreachable("model_spend");
      // Yield once, so concurrent callers interleave here as requests do; the
      // check and the booking below run with no await between them.
      await Promise.resolve();
      const kind = input.kind ?? "model_round";
      const { amounts, count } = agentReservationDimensions(input);
      const first = [...amounts.entries()][0];
      const currency = first?.[0] ?? AGENT_LEDGER_COUNT_CURRENCY;
      const amount_micro = first?.[1] ?? 0;
      const payload_hash = input.kind === "act" ? input.payload_hash : undefined;
      const deadline = input.kind === "sandbox" ? input.wall_clock_deadline : input.kind === "act" ? input.effect_deadline : input.round_deadline;
      const release_after = new Date(deadline.getTime() + MODEL_SPEND_RECOVERY_WINDOW_SECONDS * 1000);
      const existing = byOperation.get(input.operation_id);
      if (existing !== undefined) {
        const found = byId.get(existing)!;
        const same =
          found.kind === kind &&
          found.agent_sub === input.agent_sub &&
          found.app === input.app &&
          (found.task_id ?? null) === (input.task_id ?? null) &&
          (kind === "act" ? found.payload_hash === payload_hash : found.currency === currency && found.amount_micro === amount_micro && found.count === count);
        if (!same) throw new Conflict("operation_reused", "this operation id was reserved with another payload");
        if (found.state === "settled") throw new Conflict("operation_settled", "this business operation already took effect");
        // A released one books afresh below, checked against every bucket as a first reserve is.
        if (found.state === "reserved") {
          // The repeat's call runs after it, so the hold outlasts the later deadline; an earlier one moves nothing.
          if (found.release_after < release_after) byId.set(existing, { ...found, release_after });
          return { ok: true, reservation_id: existing };
        }
      }
      const now = options.now();
      // An act names its mandate; a model round or sandbox run books under its envelope's (`CAP-18b`).
      const mandateId = input.kind === "act" ? input.mandate_id : options.mandateOf?.(input.envelope_id);
      const mandate = mandateId === undefined ? undefined : mandates.get(mandateId);
      // A mitigation refund stands on its envelope's recorded mitigation: that act's chain, and a capability it grants (`CAP-31c`).
      const mitigation = input.kind === "act" && input.money?.mitigation === true;
      if (mitigation) {
        const cleanedId = options.mitigationReservationOf?.(input.envelope_id);
        const cleaned = cleanedId === undefined ? undefined : byId.get(cleanedId);
        const granted = cleaned?.mitigation?.capabilities.includes(input.capability ?? "") === true;
        // The recorded act must still hold its reservation, and the refund books under the envelope's own mandate, never another member of the chain;
        // a twin wired with no envelope's mandate holds the chain alone.
        const envelopeMandate = options.mandateOf?.(input.envelope_id);
        if (
          !granted ||
          cleaned?.state === "released" ||
          mandate === undefined ||
          cleaned?.mandate_chain_id !== mandate.chain_id ||
          (options.mandateOf !== undefined && input.mandate_id !== envelopeMandate)
        ) {
          throw new Forbidden("business_rule", "A mitigation refund runs under a mitigation envelope whose act grants it.");
        }
      }
      const live = liveAuthorityVerdict({ mandate }, { at: now, agent_sub: input.agent_sub, point: "reserve", ...(mitigation ? { mitigation } : {}) });
      const standing = live.kind === "pass" && mandate !== undefined;
      if (mandateId !== undefined && !standing) throw new Forbidden("business_rule", "The mandate is not active, or does not cover this cloud agent.");
      // A twin seeded with its mandate's entries checks them as the kernel does; one seeded without them books on its caps alone.
      if (input.kind === "act" && input.mitigation !== undefined && mandate?.entries !== undefined) {
        // The mitigation authority recorded is what the signed entry grants, never more (`CAP-31c`).
        const granted = new Set(mandate.entries.find((entry) => entry.capability === input.capability)?.mitigation ?? []);
        if (!input.mitigation.capabilities.every((name) => granted.has(name))) {
          throw new Forbidden("business_rule", "The act records mitigation its mandate entry does not grant.");
        }
      }
      const modelBudget = kind === "model_round" ? modelBudgets.get(budgetKey(input.agent_sub, currency)) : undefined;
      const plan = planAgentLedgerReservation(
        input,
        {
          ...(modelBudget === undefined ? {} : { model_budget_micro: modelBudget }),
          ...(standing ? { mandate } : {}),
          organisation: organisationOf(input.envelope_id),
          budgets: [...budgets.values()],
          task_buckets: input.parent_task_id === undefined ? [] : (taskBuckets.get(input.parent_task_id) ?? []),
        },
        now,
      );
      if (!plan.ok) {
        if (plan.outside !== undefined) throw new Forbidden("business_rule", plan.outside);
        return { ok: false, reason: "budget_exhausted", retry_after_seconds: plan.retry_after_seconds };
      }
      const held: MutableBucket[] = [];
      const refused: (typeof plan.buckets)[number][] = [];
      for (const planned of plan.buckets) {
        const key = agentLedgerBucketKey(planned);
        const bucket: MutableBucket = buckets.get(key) ?? {
          kind: planned.kind,
          subject: planned.subject,
          window_kind: planned.window_kind,
          window_start: planned.window_start,
          currency: planned.currency,
          direction: planned.direction,
          limit_micro: planned.limit_micro,
          limit_count: planned.limit_count,
          reserved_micro: 0,
          settled_micro: 0,
          reserved_count: 0,
          settled_count: 0,
        };
        if (!planned.existing) {
          bucket.limit_micro = planned.limit_micro;
          bucket.limit_count = planned.limit_count;
        }
        buckets.set(key, bucket);
        held.push(bucket);
        if (!agentLedgerBucketFits(bucket, planned)) refused.push(planned);
      }
      if (refused.length > 0) return { ok: false, reason: "budget_exhausted", retry_after_seconds: agentLedgerRetryAfter(refused, now) };
      plan.buckets.forEach((planned, i) => {
        held[i]!.reserved_micro += planned.amount_micro;
        held[i]!.reserved_count += planned.count;
      });
      const reservation_id = newId();
      byOperation.set(input.operation_id, reservation_id);
      byId.set(reservation_id, {
        reservation_id,
        operation_id: input.operation_id,
        agent_sub: input.agent_sub,
        envelope_id: input.envelope_id,
        app: input.app,
        currency,
        amount_micro,
        window_day: utcDay(now),
        release_after,
        state: "reserved",
        kind,
        ...(input.task_id === undefined ? {} : { task_id: input.task_id }),
        count,
        exposure_micro: input.kind === "act" ? input.exposure_micro : 0,
        ...(payload_hash === undefined ? {} : { payload_hash }),
        ...(standing && input.kind === "act" ? { mandate_chain_id: mandate.chain_id } : {}),
        ...(input.kind === "act" && input.mitigation !== undefined ? { mitigation: input.mitigation } : {}),
        indeterminate: false,
        buckets: plan.buckets.map((planned) => ({ key: agentLedgerBucketKey(planned), amount_micro: planned.amount_micro, count: planned.count })),
      });
      return { ok: true, reservation_id };
    },

    async settle(args) {
      if (ledger.unreachable) throw new KernelUnreachable("model_spend");
      const found = byId.get(args.reservation_id);
      if (found === undefined) throw new Error(`No reservation ${args.reservation_id}.`);
      if (found.state === "settled") return;
      const reserved = new Map<string, number>();
      let direction: MoneyDirection = "out";
      for (const booked of found.buckets) {
        const bucket = buckets.get(booked.key)!;
        direction = bucket.direction;
        if (bucket.currency !== AGENT_LEDGER_COUNT_CURRENCY) reserved.set(bucket.currency, booked.amount_micro);
      }
      const total = args.vendor_total;
      if (total !== undefined && (!Number.isSafeInteger(total.amount_minor) || total.amount_minor < 0 || total.amount_minor > MAX_VENDOR_TOTAL_MINOR)) {
        throw new Conflict("vendor_total_invalid", "the vendor's total is a non-negative whole number of minor units the ledger counts");
      }
      if (total !== undefined && total.currency !== found.currency) {
        throw new Conflict("currency_mismatch", "the vendor's total is in another currency than the reservation");
      }
      if (args.amounts?.some((a) => a.amount_micro > 0 && a.currency !== found.currency && !reserved.has(a.currency)) === true) {
        throw new Conflict("currency_mismatch", "a settled amount is in a currency the reservation never booked");
      }
      const settled =
        total !== undefined
          ? new Map([[total.currency, total.amount_minor * MICRO_PER_MINOR]])
          : args.amounts !== undefined
            ? new Map(args.amounts.map((a) => [a.currency, a.amount_micro]))
            : args.amount_micro !== undefined
              ? new Map([[found.currency, args.amount_micro]])
              : reserved;
      if (total !== undefined && direction === "out" && (settled.get(total.currency) ?? 0) > (reserved.get(total.currency) ?? 0)) {
        // Recorded as reported: the bucket refuses reserves until back under its cap (`CAP-18c`).
        options.logger?.internal("money_fee_over_ceiling", { reservation_id: found.reservation_id, currency: total.currency, correlation_id: args.correlation_id });
      }
      // A reservation recovery released is no longer held; reported spend still counts.
      move(found, found.state === "reserved", settled, args.count);
      byId.set(found.reservation_id, { ...found, state: "settled", settled_micro: settled.get(found.currency) ?? 0, indeterminate: false });
    },

    async release(args) {
      if (ledger.unreachable) throw new KernelUnreachable("model_spend");
      const found = byId.get(args.reservation_id);
      if (found === undefined) throw new Error(`No reservation ${args.reservation_id}.`);
      if (found.state !== "reserved") return;
      if (args.indeterminate === true) {
        byId.set(found.reservation_id, { ...found, indeterminate: true });
        return;
      }
      move(found, true, new Map(), 0);
      byId.set(found.reservation_id, { ...found, state: "released", indeterminate: false });
    },

    recover(now) {
      let released = 0;
      for (const found of byId.values()) {
        if (found.state !== "reserved" || found.indeterminate || found.release_after.getTime() > now.getTime()) continue;
        move(found, true, new Map(), 0);
        byId.set(found.reservation_id, { ...found, state: "released" });
        released += 1;
      }
      return released;
    },
  };
  return ledger;
}
