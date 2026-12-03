/**
 * Reservation planning and the pipeline's reserve and finish hooks for an
 * agent's spend (`CAP-18`, `CAP-18b`, `CAP-31`): the pure plan of which ledger
 * buckets one reservation books, the model round reserved at step 4b and
 * settled after step 7b, and the mandated act judged and reserved at step 5.
 * Sections below: model round, mandated act, ledger plan.
 */
import type { AuthzContext, OperatorContext } from "./context.js";
import type { RegisteredCapability } from "./descriptor.js";
import { canonicalize } from "./canonical.js";
import { Conflict, InternalError, secondsToSpendWindowReset } from "./errors.js";
import type { ReportedSpend } from "./invocation-context.js";
import { reportedMicroUnits } from "./invocation-context.js";
import type { CapabilityRuntimePorts } from "./ports.js";
import type { AdmittedMandate, AgentAdmission } from "./agent-admission.js";
import type {
  AgentBudgetKind,
  AgentLedgerCalendarWindow,
  AgentLedgerWindow,
  AgentMitigation,
  AgentReserveInput,
  EnvelopeIntrospection,
  MandateEvaluation,
  MoneyDirection,
  MoneyReserve,
} from "./agent-ports.js";
import { AGENT_LEDGER_COUNT_CURRENCY, accountableSubOf, agentLedgerWindow, modelRoundCeilingMicro } from "./agent-ports.js";
import type { MandateCap, MandateEntry } from "./mandate-grant.js";
import { errorLogFields } from "./redact.js";

// ---- Model round

export type ModelRound =
  | { readonly kind: "none" }
  | {
      readonly kind: "reserved";
      readonly reservation_id: string;
      readonly amount_micro: number;
      /** The declaration's currency: only reported spend in it settles the round. */
      readonly currency: string;
    }
  /** The ledger refused: a spend cap reached, with the code an agent task turns into a handoff. */
  | { readonly kind: "refused"; readonly retry_after_seconds: number }
  /** The ledger unreachable: admission refuses with 503. */
  | { readonly kind: "unavailable" };

/**
 * The characters the round's input is bounded by: the validated input's
 * canonical JSON, so two equal inputs reserve the same ceiling whatever their
 * key order. No token count is known before the model call, so the ceiling's
 * input half is characters over the declared ratio.
 */
export function modelRoundInputChars(input: unknown): number {
  return canonicalize(input ?? null).length;
}

/** Never throws: a ledger failure is `unavailable`, so the caller answers 503, not 500. */
export async function reserveModelRound(args: {
  ports: CapabilityRuntimePorts;
  cap: RegisteredCapability;
  ctx: AuthzContext | OperatorContext;
  admission: AgentAdmission;
  /**
   * The run's ledger operation id: the step 4a key and its claim when one was
   * claimed, else the correlation id, the capability and a fresh id. Called
   * only when a round is reserved, so an invocation without one takes no id.
   */
  operation_id: () => string;
  /** A worker task's orchestrator: the round also books its task bucket (`CAP-18b`). */
  parent_task_id?: string | undefined;
  /** The agent task the round spends for; the ledger records it (`CAP-18b`). */
  task_id?: string | undefined;
  correlation_id: string;
  /** Validated input. */
  input: unknown;
}): Promise<ModelRound> {
  const declared = args.cap.model_round;
  // Keyed on the envelope, as admission is, so a token derived from an agent's is charged to it.
  if (declared === undefined || (args.ctx.principal.type !== "agent" && args.ctx.envelope_id === undefined)) {
    return { kind: "none" };
  }
  // Admission refuses every other outcome before 4b; an agent that reaches here
  // unadmitted has no envelope to charge, so it fails closed.
  if (args.admission.kind !== "admitted") return { kind: "unavailable" };
  const ledger = args.ports.agent_authority?.ledger;
  if (ledger === undefined) return { kind: "unavailable" };
  try {
    const amount_micro = modelRoundCeilingMicro(declared, { chars: modelRoundInputChars(args.input) });
    if (!Number.isSafeInteger(amount_micro) || amount_micro < 0) {
      // A declaration whose ceiling is no whole micro-unit amount is a descriptor bug (`DATA-12`).
      throw new Error(`${args.cap.name}: the model round's ceiling is not a non-negative whole number of micro-units (DATA-12).`);
    }
    const envelope = args.admission.envelope;
    const verdict = await ledger.reserve({
      operation_id: args.operation_id(),
      agent_sub: envelope.agent_sub,
      envelope_id: envelope.envelope_id,
      app: args.ports.app,
      amount_micro,
      currency: declared.currency,
      round_deadline: new Date(args.ports.now().getTime() + declared.round_timeout_seconds * 1000),
      correlation_id: args.correlation_id,
      ...(args.parent_task_id === undefined ? {} : { parent_task_id: args.parent_task_id }),
      ...(args.task_id === undefined ? {} : { task_id: args.task_id }),
    });
    if (!verdict.ok) return { kind: "refused", retry_after_seconds: verdict.retry_after_seconds };
    return { kind: "reserved", reservation_id: verdict.reservation_id, amount_micro, currency: declared.currency };
  } catch (err) {
    args.ports.logger.internal("model_spend_reserve_failed", {
      capability: args.cap.name,
      correlation_id: args.correlation_id,
      ...errorLogFields(err),
    });
    return { kind: "unavailable" };
  }
}

/**
 * The reported spend in the round's currency, in micro-units (`DATA-12`, as
 * `reportedMicroUnits` counts it), and how many reports were in another
 * currency or no amount at all. A malformed amount is the pipeline's own
 * refusal at step 5; here it settles nothing.
 */
function settledMicro(spends: readonly ReportedSpend[], currency: string): { micro: bigint; skipped: number } {
  let micro = 0n;
  let skipped = 0;
  for (const spend of spends) {
    const amount = spend.currency === currency ? reportedMicroUnits(spend.amount) : undefined;
    if (amount === undefined) skipped += 1;
    else micro += amount;
  }
  return { micro, skipped };
}

/**
 * Never throws: a ledger failure is logged and answers false, and recovery
 * releases the reservation. True when the round settled, released or had none.
 */
export async function finishModelRound(args: {
  ports: CapabilityRuntimePorts;
  round: ModelRound;
  /** True once the unit committed; false on any failure path. */
  committed: boolean;
  spends: readonly ReportedSpend[];
  correlation_id: string;
}): Promise<boolean> {
  const round = args.round;
  if (round.kind !== "reserved") return true;
  const ledger = args.ports.agent_authority?.ledger;
  const outcome = args.committed ? "settle" : "release";
  try {
    if (ledger === undefined) throw new Error("No model-spend ledger is wired.");
    if (!args.committed) {
      // A rolled-back invocation may still have paid a model: whatever it
      // reported is in the per-app ledger already (`CAP-18`), and the agent's
      // bucket frees the ceiling, as the round produced nothing.
      await ledger.release({ reservation_id: round.reservation_id, correlation_id: args.correlation_id });
      return true;
    }
    const { micro, skipped } = settledMicro(args.spends, round.currency);
    if (skipped > 0) {
      args.ports.logger.internal("model_spend_unsettled_reports", {
        correlation_id: args.correlation_id,
        currency: round.currency,
        reports: skipped,
      });
    }
    if (micro > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error("The round's reported spend is past what the ledger counts (DATA-12).");
    }
    if (micro > BigInt(round.amount_micro)) {
      // Reported usage is what settles (`CAP-18`); a round past its declared
      // ceiling means the declaration under-states the model's price or output.
      args.ports.logger.internal("model_spend_over_ceiling", {
        correlation_id: args.correlation_id,
        currency: round.currency,
      });
    }
    await ledger.settle({
      reservation_id: round.reservation_id,
      amount_micro: Number(micro),
      correlation_id: args.correlation_id,
    });
    return true;
  } catch (err) {
    args.ports.logger.internal("model_spend_finish_failed", {
      correlation_id: args.correlation_id,
      outcome,
      ...errorLogFields(err),
    });
    return false;
  }
}

// ---- Mandated act

/** A mandated act's effect deadline: past it and the recovery window, an unsettled reservation is released. */
export const MANDATED_ACT_DEADLINE_SECONDS = 60 * 60;

export type MandatedAct =
  | { readonly kind: "none" }
  /** Inside the bounds, reserved: the act runs without confirmation; a money act's names its direction. */
  | { readonly kind: "reserved"; readonly reservation_id: string; readonly mandate_id: string; readonly money?: MoneyDirection }
  /** Outside the bounds, on a capability declaring confirmation: the handler stages it for the grantor. */
  | { readonly kind: "staged"; readonly mandate_id: string }
  /** Outside the bounds with no confirmation: `403 out_of_scope`, never run. */
  | { readonly kind: "outside"; readonly reason: string }
  /** The ledger refused a bucket: the task hands off (`CAP-18b`). */
  | { readonly kind: "refused"; readonly retry_after_seconds: number }
  /** The ledger unreachable or unwired, or the mandate no longer stands there: 503. */
  | { readonly kind: "unavailable" };

/**
 * Judges and reserves one mandated act. `operation_id` is its business
 * operation: a money capability's record-keyed id, else the step 4a key;
 * absent, the act is `unavailable`, since a mandated act without a business
 * operation could be booked twice. Throws the ledger's `Conflict`, an
 * `InternalError` when the policy books money in a direction its
 * capability's `money_movement` does not declare (`CAP-34`), and
 * what the capability's evaluator throws.
 */
export async function reserveMandatedAct(args: {
  ports: CapabilityRuntimePorts;
  cap: RegisteredCapability;
  envelope: EnvelopeIntrospection;
  mandate: AdmittedMandate;
  operation_id: string | undefined;
  /** Hex SHA-256 of the act's intent: the same operation with another one is `409`. */
  payload_hash: string;
  /** Validated input. */
  input: unknown;
  /** The invocation's unit handle, under its visibility session. */
  db: unknown;
  correlation_id: string;
  /** A worker task's orchestrator: the act also books its task bucket (`CAP-18b`). */
  parent_task_id?: string | undefined;
  /** The agent task the act runs for; the ledger records it (`CAP-18b`). */
  task_id?: string | undefined;
  /** Under a mitigation envelope (`CAP-31c`): a money refund reserves with its mandate's end waived (`CAP-18c`). */
  mitigation?: boolean;
}): Promise<MandatedAct> {
  const policy = args.cap.mandate_policy;
  if (policy === undefined) return { kind: "outside", reason: "the capability declares no mandate_policy" };
  const now = args.ports.now();
  const evaluation: MandateEvaluation = await policy.evaluate(args.input, args.mandate.entry, {
    db: args.db,
    now,
    agent_sub: args.envelope.agent_sub,
    accountable_sub: accountableSubOf(args.envelope),
    ...(args.operation_id === undefined ? {} : { operation_id: args.operation_id }),
  });
  if (!evaluation.within) {
    return args.cap.confirmation === undefined
      ? { kind: "outside", reason: evaluation.reason }
      : { kind: "staged", mandate_id: args.mandate.mandate_id };
  }
  // `CAP-34`: a money capability's policy books its own direction, and only a money capability books money.
  const declared = args.cap.money_movement?.direction;
  if (evaluation.reserve.money?.direction !== declared) {
    args.ports.logger.internal("money_effect_undeclared", {
      capability: args.cap.name,
      correlation_id: args.correlation_id,
      reason: "policy_direction",
    });
    throw new InternalError(
      `${args.cap.name}: its mandate_policy reserves money ${evaluation.reserve.money?.direction ?? "in no direction"} and its money_movement declares ${declared ?? "none"} (CAP-34, CAP-18c).`,
    );
  }
  const ledger = args.ports.agent_authority?.ledger;
  if (ledger === undefined || args.operation_id === undefined) return { kind: "unavailable" };
  const mitigation = mitigationOf(args.mandate, args.cap, args.input);
  const reserved = evaluation.reserve.money;
  const money = reserved !== undefined && args.mitigation === true && reserved.direction === "refund" ? { ...reserved, mitigation: true } : reserved;
  try {
    const verdict = await ledger.reserve({
      kind: "act",
      operation_id: args.operation_id,
      agent_sub: args.envelope.agent_sub,
      envelope_id: args.envelope.envelope_id,
      app: args.ports.app,
      correlation_id: args.correlation_id,
      mandate_id: args.mandate.mandate_id,
      capability: args.mandate.entry.capability,
      payload_hash: args.payload_hash,
      amounts: evaluation.reserve.amounts,
      count: evaluation.reserve.count,
      exposure_micro: evaluation.reserve.exposure_micro,
      effect_deadline: new Date(now.getTime() + MANDATED_ACT_DEADLINE_SECONDS * 1000),
      ...(mitigation === undefined ? {} : { mitigation }),
      ...(money === undefined ? {} : { money }),
      ...(args.parent_task_id === undefined ? {} : { parent_task_id: args.parent_task_id }),
      ...(args.task_id === undefined ? {} : { task_id: args.task_id }),
    });
    if (!verdict.ok) return { kind: "refused", retry_after_seconds: verdict.retry_after_seconds };
    return {
      kind: "reserved",
      reservation_id: verdict.reservation_id,
      mandate_id: args.mandate.mandate_id,
      ...(evaluation.reserve.money === undefined ? {} : { money: evaluation.reserve.money.direction }),
    };
  } catch (err) {
    if (err instanceof Conflict) throw err;
    args.ports.logger.internal("mandated_act_reserve_failed", {
      capability: args.cap.name,
      correlation_id: args.correlation_id,
      ...errorLogFields(err),
    });
    return { kind: "unavailable" };
  }
}

/** The mitigation authority the entry grants, on the act's own target when its id is in the input (`CAP-31c`). */
function mitigationOf(mandate: AdmittedMandate, cap: RegisteredCapability, input: unknown): AgentMitigation | undefined {
  if (mandate.entry.mitigation.length === 0) return undefined;
  // `resource_id_path` is dotted, as the lease and admission read it.
  let id: unknown = cap.resource_id_path === undefined ? undefined : input;
  for (const segment of cap.resource_id_path?.split(".") ?? []) {
    id = id !== null && typeof id === "object" && Object.prototype.hasOwnProperty.call(id, segment) ? (id as Record<string, unknown>)[segment] : undefined;
  }
  return {
    capabilities: [...mandate.entry.mitigation],
    ...(typeof id === "string" ? { target: { resource_type: cap.resource_type, id } } : {}),
  };
}

/**
 * Settles a reserved act once its unit committed (at what it reserved), or
 * releases it: on rollback, and marked `indeterminate` when an effect's
 * outcome is unknown (`DATA-14`), which holds it until a reconcile outcome.
 * A committed money act is held the same way: its vendor outcome settles it
 * to the reported total, or releases it on failed or expired (`CAP-18c`).
 * Never throws: answers whether the ledger took it, and a failure is logged
 * and left to recovery. Nothing to finish answers true.
 */
export async function finishMandatedAct(args: {
  ports: CapabilityRuntimePorts;
  act: MandatedAct;
  outcome: "committed" | "rolled_back" | "indeterminate";
  capability: string;
  correlation_id: string;
}): Promise<boolean> {
  if (args.act.kind !== "reserved") return true;
  const ledger = args.ports.agent_authority?.ledger;
  if (ledger === undefined) return false;
  const reservation_id = args.act.reservation_id;
  try {
    if (args.outcome === "committed" && args.act.money === undefined) await ledger.settle({ reservation_id, correlation_id: args.correlation_id });
    else if (args.outcome === "committed") await ledger.release({ reservation_id, correlation_id: args.correlation_id, indeterminate: true });
    else await ledger.release({ reservation_id, correlation_id: args.correlation_id, ...(args.outcome === "indeterminate" ? { indeterminate: true } : {}) });
    return true;
  } catch (err) {
    args.ports.logger.internal("mandated_act_finish_failed", {
      capability: args.capability,
      correlation_id: args.correlation_id,
      outcome: args.outcome,
      ...errorLogFields(err),
    });
    return false;
  }
}

// ---- Ledger plan (`CAP-18b`)

export type AgentLedgerBucketKind = "cloud_agent" | "mandate" | "grantor" | "organisation" | "task";

/** A budget row a kernel admin set (`kernel.agent_budget`): money in a currency, or a count under `XXX`. */
export interface AgentBudgetRow {
  readonly kind: AgentBudgetKind;
  readonly subject: string;
  readonly window_kind: AgentLedgerCalendarWindow;
  readonly currency: string;
  readonly limit_micro: number | null;
  readonly limit_count: number | null;
}

/** An orchestrator task's bucket, opened when its workers were allowed a share of its allowance. */
export interface AgentTaskBucketRow {
  readonly window_kind: AgentLedgerWindow;
  readonly window_start: string;
  readonly currency: string;
  readonly limit_micro: number;
  readonly limit_count: number | null;
}

/** What a mandate entry signs for its own acts (`IDN-15`): the most one act moves, how often it recurs, its cumulative caps, and the cleanup acts it authorises. */
export type AgentLedgerEntryLimits = Pick<MandateEntry, "capability" | "per_act" | "frequency" | "caps"> & {
  /** The mitigation acts the entry grants (`CAP-31c`); absent where no reader needs it. */
  readonly mitigation?: readonly string[];
};

/** The mandate an act books under: its chain, grantor, window, caps and entries. */
export interface AgentLedgerMandate {
  readonly chain_id: string;
  readonly grantor_sub: string;
  /** The chain's first mandate's `not_before`: where its `mandate_life` window starts. */
  readonly chain_not_before: Date;
  readonly not_after: Date;
  readonly caps: readonly MandateCap[];
  /** Each entry's limits; absent, a stand-in that books none (the kernel always reads them). */
  readonly entries?: readonly AgentLedgerEntryLimits[];
}

/** What the ledger knows that a reservation's buckets depend on. */
export interface AgentLedgerFacts {
  /** The cloud agent's model budget per UTC day in the round's currency; absent, none. */
  readonly model_budget_micro?: number;
  /** The mandate an act names, or the one its envelope was opened on for a model round or sandbox run. */
  readonly mandate?: AgentLedgerMandate;
  /** The envelope's organisation (its tenant). */
  readonly organisation?: string | undefined;
  /** The grantor's and the organisation's budget rows. */
  readonly budgets: readonly AgentBudgetRow[];
  /** The parent task's buckets. */
  readonly task_buckets: readonly AgentTaskBucketRow[];
}

/** One bucket a reservation books, with what it books there. */
export interface PlannedBucket {
  readonly kind: AgentLedgerBucketKind;
  readonly subject: string;
  readonly window_kind: AgentLedgerWindow;
  readonly window_start: string;
  readonly currency: string;
  /** A money act's direction (`CAP-18c`); every other reservation books `out`. */
  readonly direction: MoneyDirection;
  readonly limit_micro: number;
  readonly limit_count: number | null;
  /** When the window resets; a task bucket's never does. */
  readonly window_end: Date | undefined;
  /** A task bucket is opened by its orchestrator and only booked here, never created. */
  readonly existing: boolean;
  readonly amount_micro: number;
  readonly count: number;
}

export type AgentLedgerPlan =
  | { readonly ok: true; readonly buckets: readonly PlannedBucket[]; readonly amounts: ReadonlyMap<string, number>; readonly count: number }
  | { readonly ok: false; readonly retry_after_seconds: number; readonly outside?: never }
  /** The act is outside its mandate: no window reset lets it in (`403`). */
  | { readonly ok: false; readonly outside: string; readonly retry_after_seconds?: never };

const MANDATE_WINDOW: Record<MandateCap["window"], AgentLedgerWindow> = {
  day: "utc_day",
  iso_week: "iso_week",
  utc_month: "utc_month",
  mandate_life: "mandate_life",
};

/** Micro-units per minor unit: the ledger books money in micro-units (`DATA-12`, `CAP-18c`). */
export const MICRO_PER_MINOR = 1_000_000;

/** `CAP-18c`: an `out`'s fee ceiling in minor units, `fixed_minor + ceil(amount_minor * basis_points / 10000)`. */
export function paymentFeeCeilingMinor(amount_minor: number, ceiling: { readonly fixed_minor: number; readonly basis_points: number }): number {
  return Number(BigInt(ceiling.fixed_minor) + (BigInt(amount_minor) * BigInt(ceiling.basis_points) + 9_999n) / 10_000n);
}

/**
 * What a money movement holds, in micro-units: an `out`'s amount plus its fee
 * ceiling, else its amount, times `MICRO_PER_MINOR`. A malformed movement (no
 * whole positive amount, a fee ceiling on anything but `out` or none on one,
 * past what the ledger counts) is a caller's bug, and throws.
 */
export function moneyReservedMicro(money: MoneyReserve): number {
  const whole = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  const ceiling = money.fee_ceiling;
  const shaped =
    whole(money.amount_minor) &&
    money.amount_minor > 0 &&
    (money.direction === "out"
      ? ceiling !== undefined && whole(ceiling.fixed_minor) && whole(ceiling.basis_points) && ceiling.basis_points <= 10_000
      : ceiling === undefined);
  if (!shaped) throw new Error("agent ledger: a money movement is a whole positive amount in minor units, with a fee ceiling on an out alone (CAP-18c, DATA-12).");
  const minor = money.amount_minor + (ceiling === undefined ? 0 : paymentFeeCeilingMinor(money.amount_minor, ceiling));
  const micro = BigInt(minor) * BigInt(MICRO_PER_MINOR);
  if (micro > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("agent ledger: a money movement is past what the ledger counts (DATA-12).");
  return Number(micro);
}

/** Why a money movement is outside what the ledger books, or undefined (`CAP-18c`, `CAP-34d`). */
function moneyOutside(money: MoneyReserve): string | undefined {
  if (money.direction !== "refund") {
    if (money.refundable_minor !== undefined || money.mitigation !== undefined) return "Only a refund names a refundable remainder or mitigation.";
    return undefined;
  }
  if (money.refundable_minor === undefined || !Number.isSafeInteger(money.refundable_minor)) return "A refund reserves against its payment's refundable remainder.";
  if (money.amount_minor > money.refundable_minor) return "The refund is above the payment's refundable remainder.";
  return undefined;
}

/** The direction a reservation books: a money act's own, else `out`. */
export function agentReservationDirection(input: AgentReserveInput): MoneyDirection {
  return input.kind === "act" ? (input.money?.direction ?? "out") : "out";
}

/** The micro-units per currency and the count a reservation moves; a collection always counts one. */
export function agentReservationDimensions(input: AgentReserveInput): { amounts: Map<string, number>; count: number } {
  if (input.kind === "sandbox") {
    return {
      amounts: input.ceiling_micro === undefined || input.currency === undefined ? new Map() : new Map([[input.currency, input.ceiling_micro]]),
      count: input.ceiling_count,
    };
  }
  if (input.kind === "act" && input.money !== undefined) {
    if (input.amounts.length > 0) throw new Error("agent ledger: a money act's amount is its movement's, so it carries no other amounts (CAP-18c).");
    const count = input.money.direction === "in" ? Math.max(input.count, 1) : input.count;
    return { amounts: new Map([[input.money.currency, moneyReservedMicro(input.money)]]), count };
  }
  if (input.kind === "act") return { amounts: new Map(input.amounts.map((a) => [a.currency, a.amount_micro])), count: input.count };
  return { amounts: new Map([[input.currency, input.amount_micro]]), count: 0 };
}

/** A bucket's natural key, the order every booking locks buckets in. */
export function agentLedgerBucketKey(b: Pick<PlannedBucket, "kind" | "subject" | "window_kind" | "window_start" | "currency" | "direction">): string {
  return [b.kind, b.subject, b.window_kind, b.window_start, b.currency, b.direction].join("\u0000");
}

/** Whether a bucket holding these counters has room for the booking. */
export function agentLedgerBucketFits(
  held: { limit_micro: number | bigint; limit_count: number | bigint | null; reserved_micro: number | bigint; settled_micro: number | bigint; reserved_count: number | bigint; settled_count: number | bigint },
  booking: { amount_micro: number; count: number },
): boolean {
  const money = BigInt(held.reserved_micro) + BigInt(held.settled_micro) + BigInt(booking.amount_micro) <= BigInt(held.limit_micro);
  if (!money) return false;
  if (booking.count === 0) return true;
  return held.limit_count !== null && BigInt(held.reserved_count) + BigInt(held.settled_count) + BigInt(booking.count) <= BigInt(held.limit_count);
}

/** Seconds until every refusing bucket's window resets; a window that never resets answers the UTC day's. */
export function agentLedgerRetryAfter(refused: readonly Pick<PlannedBucket, "window_end">[], now: Date): number {
  let latest = 0;
  for (const bucket of refused) {
    const seconds = bucket.window_end === undefined ? secondsToSpendWindowReset(now) : Math.ceil((bucket.window_end.getTime() - now.getTime()) / 1000);
    latest = Math.max(latest, seconds);
  }
  return Math.max(1, latest === 0 ? secondsToSpendWindowReset(now) : latest);
}

/**
 * The buckets `input` books, in lock order, or a refusal when one it needs
 * is unset or an exposure cap is passed. Whether each has room is the
 * caller's check, under the buckets' locks.
 */
export function planAgentLedgerReservation(input: AgentReserveInput, facts: AgentLedgerFacts, now: Date): AgentLedgerPlan {
  const money = input.kind === "act" ? input.money : undefined;
  const outside = money === undefined ? undefined : moneyOutside(money);
  if (outside !== undefined) return { ok: false, outside };
  const { amounts, count } = agentReservationDimensions(input);
  // Every bucket of a money act is its direction's, so a mandate's caps per direction are separate buckets (`CAP-18c`).
  const direction = agentReservationDirection(input);
  const dimensions = [...amounts.keys(), ...(count > 0 ? [AGENT_LEDGER_COUNT_CURRENCY] : [])];
  const unset: AgentLedgerPlan = { ok: false, retry_after_seconds: secondsToSpendWindowReset(now) };
  const planned = new Map<string, PlannedBucket>();
  const book = (unkeyed: Omit<PlannedBucket, "amount_micro" | "count" | "direction">, bookedCount = count): void => {
    const bucket = { ...unkeyed, direction };
    const counting = bucket.currency === AGENT_LEDGER_COUNT_CURRENCY;
    const key = agentLedgerBucketKey(bucket);
    const prior = planned.get(key);
    // Two caps on one bucket: the narrower of each limit holds.
    const limit_micro = prior === undefined ? bucket.limit_micro : Math.min(prior.limit_micro, bucket.limit_micro);
    const limit_count =
      prior === undefined || prior.limit_count === null ? bucket.limit_count : bucket.limit_count === null ? prior.limit_count : Math.min(prior.limit_count, bucket.limit_count);
    planned.set(key, {
      ...bucket,
      limit_micro,
      limit_count,
      amount_micro: counting ? 0 : (amounts.get(bucket.currency) ?? 0),
      count: counting ? Math.max(prior?.count ?? 0, bookedCount) : 0,
    });
  };
  const fromBudgets = (kind: AgentBudgetKind, subject: string | undefined): boolean => {
    if (subject === undefined) return false;
    for (const currency of dimensions) {
      const rows = facts.budgets.filter((row) => row.kind === kind && row.subject === subject && row.currency === currency);
      if (rows.length === 0) return false;
      for (const row of rows) {
        const window = agentLedgerWindow(row.window_kind, now);
        const counting = currency === AGENT_LEDGER_COUNT_CURRENCY;
        if (counting ? row.limit_count === null : row.limit_micro === null) return false;
        book({
          kind,
          subject,
          window_kind: row.window_kind,
          window_start: window.start,
          window_end: window.end,
          currency,
          limit_micro: counting ? 0 : (row.limit_micro ?? 0),
          limit_count: counting ? row.limit_count : null,
          existing: false,
        });
      }
    }
    return true;
  };

  // Every reservation under a mandated envelope books its mandate's, grantor's and organisation's buckets.
  const underMandate = (mandate: AgentLedgerMandate): AgentLedgerPlan | undefined => {
    const exposure = input.kind === "act" ? input.exposure_micro : 0;
    // A money act books one move at the mandate level too, as its entry's buckets do, so a mandate-level count cap binds payouts and refunds (`CAP-18c`).
    const counted = money === undefined ? count : Math.max(count, 1);
    const refused = mandateBuckets(exposure, mandate, mandate.chain_id, mandate.caps, amounts, counted, now, book);
    if (refused !== undefined) return { ok: false, retry_after_seconds: refused };
    const entry = input.kind === "act" ? mandate.entries?.find((e) => e.capability === input.capability) : undefined;
    // A mitigation refund stands on authority its collection's entry granted (`CAP-31c`); the app's admission refuses one with no entry of its own, so its per-act and entry caps bind.
    if (input.kind === "act" && mandate.entries !== undefined && entry === undefined && money?.mitigation !== true) {
      return { ok: false, outside: "The mandate has no entry for this capability." };
    }
    if (entry !== undefined) {
      // A money act its grantor confirmed above the per-act cap waives that cap alone (`CAP-34c`).
      if (entry.per_act !== undefined && money?.confirmed !== true) {
        const per = entry.per_act;
        // A money act's per-act cap bounds its amount alone, never its fee ceiling (`CAP-34c`).
        const perAct = money === undefined ? amounts : new Map([[money.currency, money.amount_minor * MICRO_PER_MINOR]]);
        if ([...perAct].some(([currency, amount]) => currency !== per.currency || amount > per.amount_micro)) {
          return { ok: false, outside: "The act moves more than its mandate entry's per-act cap." };
        }
      }
      // An entry's buckets, keyed on the chain and the capability: its caps, and its frequency as a count cap.
      const subject = `${mandate.chain_id}/${entry.capability}`;
      const caps: MandateCap[] = [...entry.caps, ...(entry.frequency === undefined ? [] : [{ window: entry.frequency.window, count: entry.frequency.count }])];
      const entryRefused = mandateBuckets(exposure, mandate, subject, caps, amounts, Math.max(count, 1), now, book);
      if (entryRefused !== undefined) return { ok: false, retry_after_seconds: entryRefused };
    }
    if (!fromBudgets("grantor", mandate.grantor_sub)) return unset;
    if (!fromBudgets("organisation", facts.organisation)) return unset;
    return undefined;
  };
  if (input.kind === "sandbox") {
    if (facts.mandate !== undefined) {
      const refused = underMandate(facts.mandate);
      if (refused !== undefined) return refused;
    } else if (!fromBudgets("organisation", facts.organisation)) return unset;
  } else if (input.kind === "act") {
    const mandate = facts.mandate;
    if (mandate === undefined) return unset;
    const refused = underMandate(mandate);
    if (refused !== undefined) return refused;
  } else {
    if (facts.mandate !== undefined) {
      const refused = underMandate(facts.mandate);
      if (refused !== undefined) return refused;
    }
    if (facts.model_budget_micro === undefined) return unset;
    const window = agentLedgerWindow("utc_day", now);
    book({
      kind: "cloud_agent",
      subject: input.agent_sub,
      window_kind: "utc_day",
      window_start: window.start,
      window_end: window.end,
      currency: input.currency,
      limit_micro: facts.model_budget_micro,
      limit_count: null,
      existing: false,
    });
  }

  // An orchestrator's allowance bounds what its workers spend; money taken in or refunded spends none of it.
  if (input.parent_task_id !== undefined && direction === "out") {
    for (const currency of dimensions) {
      const rows = facts.task_buckets.filter((row) => row.currency === currency);
      // The allowance `open_worker_envelope` opens is money; a count row bounds a worker's runs only where one was opened.
      if (rows.length === 0 && currency === AGENT_LEDGER_COUNT_CURRENCY) continue;
      if (rows.length === 0) return unset;
      for (const row of rows) {
        book({
          kind: "task",
          subject: input.parent_task_id,
          window_kind: row.window_kind,
          window_start: row.window_start,
          window_end: undefined,
          currency,
          limit_micro: row.limit_micro,
          limit_count: row.limit_count,
          existing: true,
        });
      }
    }
  }

  const buckets = [...planned.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, bucket]) => bucket);
  return { ok: true, buckets, amounts, count };
}

/**
 * Books `caps` as mandate buckets of `subject` (the chain, or an entry's
 * chain and capability), each count cap at `counted` when the reservation
 * counts; answers the retry-after when an exposure cap refuses an act's exposure.
 */
function mandateBuckets(
  exposure_micro: number,
  mandate: AgentLedgerMandate,
  subject: string,
  caps: readonly MandateCap[],
  amounts: ReadonlyMap<string, number>,
  counted: number,
  now: Date,
  book: (bucket: Omit<PlannedBucket, "amount_micro" | "count" | "direction">, bookedCount?: number) => void,
): number | undefined {
  for (const cap of caps) {
    const window_kind = MANDATE_WINDOW[cap.window];
    const window =
      window_kind === "mandate_life"
        ? { start: mandate.chain_not_before.toISOString().slice(0, 10), end: mandate.not_after }
        : agentLedgerWindow(window_kind, now);
    const base = { kind: "mandate" as const, subject, window_kind, window_start: window.start, window_end: window.end, existing: false };
    const moves = cap.currency !== undefined && amounts.has(cap.currency);
    if (moves && cap.exposure_micro !== undefined && exposure_micro > cap.exposure_micro) {
      return agentLedgerRetryAfter([{ window_end: window.end }], now);
    }
    if (moves && cap.amount_micro !== undefined && cap.currency !== undefined) {
      book({ ...base, currency: cap.currency, limit_micro: cap.amount_micro, limit_count: null });
    }
    if (cap.count !== undefined && counted > 0) {
      book({ ...base, currency: AGENT_LEDGER_COUNT_CURRENCY, limit_micro: 0, limit_count: cap.count }, counted);
    }
  }
  return undefined;
}
