/**
 * The `lab` app's mandate policies (`CAP-31`): for each capability a mandate
 * may cover, the bounds JSON Schema the definition registers
 * (`mandate_bounds`), the evaluator that judges one act against its entry
 * from the app's own records, and the comparison a replacement's bounds are
 * ordered by.
 *
 * - `run_reproduction`: a run of one of the paper's code bundles. It
 *   reserves nothing here: the run itself reserves kind `sandbox`, one count
 *   against the mandate's shared compute budget (`CAP-18b`).
 * - `reserve_gpu_allocation`: exposure bounded. Its exposure is the
 *   allocation's recorded rate times the days held, plus the vendor's
 *   declared overshoot; an allocation never outlives the mandate, since its
 *   mitigation releases it when the mandate ends (`CAP-31c`).
 * - `file_deposit_request`: the strict profile. The repository is one of the
 *   entry's recorded targets and the one the paper record names, and every
 *   slot it releases is a typed paper field the grant lists.
 * - `start_worker_task`: delegation reserves nothing; the worker's envelope
 *   is narrowed by the kernel (`IDN-14e`), and its fan-out is the entry's
 *   `max_workers`, held by `withWorkerFanOut` on the app's record of the
 *   workers each task started.
 */
import type { z } from "zod";
import { Forbidden } from "@yourfriendaaron/capability";
import type { BoundsComparison, Capability, CoveredEntry, EnvelopePort, MandatePolicy } from "@yourfriendaaron/capability";
import { LAB_NAMES as N, labQualified } from "./names.js";
import type { LabStore, PaperSlot } from "./store.js";

/** The vendor's declared overshoot on one allocation, in USD micro-units: what it may bill past the days held. */
export const ALLOCATION_OVERSHOOT_MICRO = 2_000_000;

const integer = { type: "integer", minimum: 0 } as const;

/** The bounds schemas the definition registers, by qualified capability (`IDN-15`). */
export const LAB_MANDATE_BOUNDS: Readonly<Record<string, Record<string, unknown>>> = {
  [labQualified(N.run_reproduction)]: {
    type: "object",
    properties: { max_bundles_per_paper: { type: "integer", minimum: 1 } },
    required: ["max_bundles_per_paper"],
    additionalProperties: false,
  },
  [labQualified(N.reserve_gpu_allocation)]: {
    type: "object",
    properties: { max_rate_micro_per_day: integer, max_days: { type: "integer", minimum: 1 } },
    required: ["max_rate_micro_per_day", "max_days"],
    additionalProperties: false,
  },
  [labQualified(N.file_deposit_request)]: {
    type: "object",
    properties: { max_slots: { type: "integer", minimum: 1 } },
    required: ["max_slots"],
    additionalProperties: false,
  },
  [labQualified(N.start_worker_task)]: {
    type: "object",
    properties: { max_workers: { type: "integer", minimum: 1, maximum: 10 } },
    required: ["max_workers"],
    additionalProperties: false,
  },
};

export function numberAt(bounds: Readonly<Record<string, unknown>>, key: string): number | undefined {
  const value = bounds[key];
  return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
}

/** Orders two bounds over the same numeric caps: a smaller cap is narrower; caps moving apart are incomparable. */
export function compareCaps(keys: readonly string[]): (old: Readonly<Record<string, unknown>>, next: Readonly<Record<string, unknown>>) => BoundsComparison {
  return (old, next) => {
    let narrower = false;
    let wider = false;
    for (const key of keys) {
      const [a, b] = [numberAt(old, key), numberAt(next, key)];
      if (a === undefined || b === undefined) return "incomparable";
      if (b < a) narrower = true;
      if (b > a) wider = true;
    }
    if (narrower && wider) return "incomparable";
    return wider ? "wider" : narrower ? "narrower" : "equal";
  };
}

const nothing = { amounts: [], count: 0, exposure_micro: 0 } as const;

/** The exposure one allocation holds: the recorded rate times the days held, plus the declared overshoot. */
export function allocationExposureMicro(rate_micro_per_day: number, days: number): number {
  return rate_micro_per_day * days + ALLOCATION_OVERSHOOT_MICRO;
}

export interface LabPolicies {
  readonly run_reproduction: MandatePolicy<{ paper_id: string; bundle: number }>;
  readonly reserve_gpu_allocation: MandatePolicy<{ paper_id: string; allocation_id: string; days: number }>;
  readonly file_deposit_request: MandatePolicy<{ paper_id: string; repository_id: string; slots: readonly string[] }>;
  readonly start_worker_task: MandatePolicy<{ plan: string }>;
}

/** The policies, each reading the app's records as they stand (`CAP-22`). */
export function labPolicies(store: LabStore, now: () => Date): LabPolicies {
  const schema = (capability: string) => LAB_MANDATE_BOUNDS[labQualified(capability)] as Record<string, unknown>;
  return {
    run_reproduction: {
      bounds: schema(N.run_reproduction),
      evaluate: (input, entry) => {
        const max = numberAt(entry.bounds, "max_bundles_per_paper") ?? 0;
        return input.bundle < max ? { within: true, reserve: nothing } : { within: false, reason: "the bundle passes the entry's max_bundles_per_paper" };
      },
      compare: compareCaps(["max_bundles_per_paper"]),
    },
    reserve_gpu_allocation: {
      bounds: schema(N.reserve_gpu_allocation),
      evaluate: (input, entry) => {
        const allocation = store.allocationAt(input.allocation_id, now());
        if (allocation === undefined || allocation.paper_id !== input.paper_id) return { within: false, reason: "the allocation is not the paper's" };
        const maxRate = numberAt(entry.bounds, "max_rate_micro_per_day") ?? -1;
        const maxDays = numberAt(entry.bounds, "max_days") ?? -1;
        if (allocation.rate_micro_per_day > maxRate) return { within: false, reason: "the allocation's rate passes the entry's max_rate_micro_per_day" };
        if (input.days > maxDays) return { within: false, reason: "the days held pass the entry's max_days" };
        const exposure = allocationExposureMicro(allocation.rate_micro_per_day, input.days);
        return { within: true, reserve: { amounts: [{ currency: "USD", amount_micro: exposure }], count: 0, exposure_micro: exposure } };
      },
      compare: compareCaps(["max_rate_micro_per_day", "max_days"]),
    },
    file_deposit_request: {
      bounds: schema(N.file_deposit_request),
      evaluate: (input, entry) => strictDeposit(store, input, entry),
      compare: compareCaps(["max_slots"]),
    },
    start_worker_task: {
      bounds: schema(N.start_worker_task),
      evaluate: () => ({ within: true, reserve: nothing }),
      compare: compareCaps(["max_workers"]),
    },
  };
}

/** The strict profile: a recorded target, the paper's own repository, and typed slots the grant lists. */
function strictDeposit(store: LabStore, input: { paper_id: string; repository_id: string; slots: readonly string[] }, entry: CoveredEntry) {
  const paper = store.papers.get(input.paper_id);
  if (paper === undefined) return { within: false as const, reason: "the paper is not recorded" };
  if (!entry.targets.some((target) => target.resource_type === N.resource_repository && target.id === input.repository_id)) {
    return { within: false as const, reason: "the repository is not a target the mandate records" };
  }
  if (paper.repository_id !== input.repository_id) return { within: false as const, reason: "the repository is not the one the paper record names" };
  const listed = new Set(entry.slots.filter((slot) => slot.resource_type === N.resource_paper).map((slot) => slot.field));
  const unlisted = input.slots.filter((slot) => !listed.has(slot));
  if (unlisted.length > 0) return { within: false as const, reason: "a slot is not one the mandate releases" };
  if (input.slots.length > (numberAt(entry.bounds, "max_slots") ?? 0)) return { within: false as const, reason: "the slots pass the entry's max_slots" };
  return { within: true as const, reserve: nothing };
}

/**
 * `start_worker_task` with its entry's `max_workers` held (`IDN-14e`): a
 * mandated orchestrator task starts at most that many workers, counted on
 * the app's record of the workers each task started. The mandate's
 * evaluator is handed no task, so the count is the handler's: it reads the
 * entry's bounds from the task's envelope, takes a place before it asks the
 * kernel, and gives it back when the start fails. A retried act names the
 * same worker and holds the place it took.
 */
export function withWorkerFanOut<C extends Capability<z.ZodType<{ plan: string }>, z.ZodType<{ worker_task_id: string }>>>(
  delegate: C,
  args: {
    store: LabStore;
    envelope: Pick<EnvelopePort, "introspect">;
    /** The worker's task id for an act's business operation: `workerTaskIdOf` of the runtime. */
    workerTaskIdOf: (operation_id: string) => string;
  },
): C {
  const inner = delegate.handler;
  const handler: C["handler"] = async (input, ctx) => {
    const task = ctx.agent_task;
    if (ctx.mandate === undefined || task === undefined || ctx.envelope_id === undefined || ctx.idempotency_key === undefined) return inner(input, ctx);
    const envelope = await args.envelope.introspect({ envelope_id: ctx.envelope_id, correlation_id: ctx.correlation_id });
    const entry = envelope.entries?.find((one) => one.capability === labQualified(N.start_worker_task));
    const max = entry === undefined ? 0 : (numberAt(entry.bounds, "max_workers") ?? 0);
    const worker = args.workerTaskIdOf(ctx.idempotency_key);
    const started = args.store.startedWorkers.get(task.task_id) ?? new Set<string>();
    args.store.startedWorkers.set(task.task_id, started);
    const fresh = !started.has(worker);
    if (fresh && started.size >= max) {
      throw new Forbidden("out_of_scope", `This task has started the ${String(max)} worker tasks its mandate's max_workers allows.`);
    }
    // Taken before the kernel is asked, so two starts in one round cannot both pass the count.
    started.add(worker);
    try {
      return await inner(input, ctx);
    } catch (err) {
      if (fresh) started.delete(worker);
      throw err;
    }
  };
  return { ...delegate, handler };
}

/** A slot name the store holds on every paper. */
export function isPaperSlot(slot: string): slot is PaperSlot {
  return slot === "title" || slot === "doi" || slot === "licence";
}
