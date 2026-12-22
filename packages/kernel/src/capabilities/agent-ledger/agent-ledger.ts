/**
 * The agent ledger's routes (as-fsy.5, as-8wp.4, `CAP-18b`): reserve, settle
 * and release a cloud agent's model round, agent sandbox run or mandated act
 * over `kernel.agent_ledger_*`, and set the grantor and organisation budgets
 * it books against (`kernel.agent_budget`).
 *
 * - An app's service principal is the only caller of reserve, settle and
 *   release, under a kernel-minted service token holding the ledger scope
 *   (`SEC-13`); a person's or a delegated token is refused before any row is
 *   read.
 * - The reserve's envelope must stand for its agent and reach the bound app
 *   (`IDN-14`), so no app books under another agent's envelope; an act's
 *   mandate must be active and cover the agent.
 * - The reserve's app is the service's binding (`callerApp`); a
 *   settle or release of another app's reservation is not found (`AUTHZ-04`).
 * - A budget refusal is an answer, not an error: `{ ok: false, reason:
 *   "budget_exhausted", retry_after_seconds }`, so the app's pipeline answers
 *   its own caller `429 spend_cap_reached` and audits it `rate_limited`, and
 *   an agent task hands off. A business operation reused with another payload
 *   is `409 conflict` (`CAP-31a`).
 * - `set_agent_budget` is a kernel admin's: a person holding
 *   `kernel:agent_budgets.manage`, never a service principal or a cloud agent.
 * - `read_agent_spend` answers settled spend per cloud agent and per agent
 *   task over a window, under `kernel:agent_registry.read`, which
 *   `kernel.admin` holds; a cloud agent, or a service principal acting for
 *   no person, never reads it.
 * - Each runs on the invocation's unit, so the ledger's rows and the audit
 *   row commit together (`AUD-10`). Identifiers and amounts only (`SEC-05`).
 */

import { z } from "zod";
import {
  AGENT_BUDGET_KINDS,
  AGENT_BUDGET_WINDOWS,
  AGENT_LEDGER_COUNT_CURRENCY,
  DomainError,
  Forbidden,
  InvalidInput,
  MICRO_PER_MINOR,
  isDelegated,
  paymentFeeCeilingMinor,
  reachedByAgent,
  resourceTypes,
} from "@yourfriendaaron/capability";
import type { AgentReserveInput, Logger, MoneyReserve, Registry } from "@yourfriendaaron/capability";
import { callerApp, createServiceBindings } from "../../domain/caller-app.js";
import {
  MAX_LEDGER_MICRO,
  readAgentSpend,
  releaseAgentModelSpend,
  reserveAgentModelSpend,
  setAgentBudget,
  settleAgentModelSpend,
} from "../../domain/agent-ledger.js";
import { KERNEL_SCOPES } from "../../identity/scopes.js";
import { createKernelLogger } from "../../log-events.js";
import { createAgentStore } from "../../db/agents/store.js";
import { createMandateStore } from "../../db/agents/mandates.js";
import { createGrantStore } from "../../db/identity/grants.js";
import { createServicePrincipalStore } from "../../db/identity/protocol.js";
import { envelopeStandsFor } from "../../domain/envelopes.js";
import { unitOf } from "../unit.js";

// Approved names, each a string constant so the source-reach walk reads the define blocks (`CAP-08`).
const RESERVE = "reserve_agent_model_spend";
const SETTLE = "settle_agent_model_spend";
const RELEASE = "release_agent_model_spend";
const SET_BUDGET = "set_agent_budget";
const READ_SPEND = "read_agent_spend";

/** The ledger's names, here and nowhere else in the kernel. */
export const AGENT_LEDGER_NAMES = {
  /** Held by an app's service principal; the capability package's `AGENT_NAMES.scope_model_spend`. */
  scope: KERNEL_SCOPES.AGENT_MODEL_SPEND,
  reserve: RESERVE,
  settle: SETTLE,
  release: RELEASE,
  /** A kernel admin's: the grantor and organisation budgets. */
  budget_scope: KERNEL_SCOPES.AGENT_BUDGET_MANAGE,
  set_budget: SET_BUDGET,
  /** A kernel admin's: settled spend per cloud agent and per agent task. */
  read_scope: KERNEL_SCOPES.AGENT_REGISTRY_READ,
  read_spend: READ_SPEND,
} as const;

const ledgerResources = resourceTypes("kernel", "agent_ledger_reservation", "agent_budget", "agent_spend");

/** The furthest a reservation's deadline may sit ahead: past it, recovery could never free the hold in time. */
export const MAX_ROUND_DEADLINE_SECONDS = 24 * 60 * 60;

const MICRO = z.number().int().min(0).max(MAX_LEDGER_MICRO);
const COUNT = z.number().int().min(0).max(1_000_000);
const CURRENCY = z.string().max(3).regex(/^[A-Z]{3}$/, "currency is ISO 4217");
const MONEY_CURRENCY = CURRENCY.refine((c) => c !== AGENT_LEDGER_COUNT_CURRENCY, "XXX is the ledger's count, not a currency of money");
const DEADLINE = z.iso.datetime({ offset: true }).max(40);
const RESERVATION_ID = z.string().max(30).regex(/^rsv_[0-7][0-9A-HJKMNP-TV-Z]{25}$/, "a reservation id is `rsv_` + a canonical ULID");
const AMOUNTS = z.array(z.strictObject({ currency: MONEY_CURRENCY, amount_micro: MICRO })).max(8);
const QUALIFIED = z.string().max(128).regex(/^[a-z][a-z0-9-]*\.[a-z][a-z0-9_]*$/, "an <app>.<name>");
/** The most minor units the ledger counts once times `MICRO_PER_MINOR`. */
const MINOR = z.number().int().min(0).max(Math.floor(MAX_LEDGER_MICRO / MICRO_PER_MINOR));
/** A money act's movement (`CAP-18c`): its direction, currency and amount, an out's fee ceiling, a refund's remainder. */
const MONEY = z
  .strictObject({
    direction: z.enum(["out", "in", "refund"]),
    currency: MONEY_CURRENCY,
    amount_minor: MINOR.min(1),
    fee_ceiling: z.strictObject({ fixed_minor: MINOR, basis_points: z.number().int().min(0).max(10_000) }).optional(),
    refundable_minor: MINOR.optional(),
    mitigation: z.boolean().optional(),
    confirmed: z.literal(true).optional(),
  })
  .superRefine((money, issue) => {
    if ((money.direction === "out") !== (money.fee_ceiling !== undefined)) {
      issue.addIssue({ code: "custom", path: ["fee_ceiling"], message: "An out reserves its adapter's fee ceiling, and only an out carries one." });
    }
    if ((money.direction === "refund") !== (money.refundable_minor !== undefined)) {
      issue.addIssue({ code: "custom", path: ["refundable_minor"], message: "A refund names its payment's refundable remainder, and only a refund does." });
    }
    if (money.mitigation !== undefined && money.direction !== "refund") {
      issue.addIssue({ code: "custom", path: ["mitigation"], message: "Only a refund reserves as mitigation." });
    }
    const minor = money.amount_minor + (money.fee_ceiling === undefined ? 0 : paymentFeeCeilingMinor(money.amount_minor, money.fee_ceiling));
    if (minor * MICRO_PER_MINOR > MAX_LEDGER_MICRO) {
      issue.addIssue({ code: "custom", path: ["amount_minor"], message: "The movement with its fee ceiling is past what the ledger counts." });
    }
  });

/** The app's service drain is the only caller; anything else is told nothing exists. */
/** What a caller that is not a service on its own account is answered `404` for (`callerApp`). */
const LEDGER = "kernel.agent_ledger";

/** The fields each kind requires, and the ones it may carry beside them. */
const KIND_FIELDS = {
  model_round: { required: ["amount_micro", "currency", "round_deadline"], optional: [] },
  sandbox: { required: ["ceiling_count", "wall_clock_deadline"], optional: ["ceiling_micro", "currency"] },
  act: { required: ["mandate_id", "capability", "payload_hash", "amounts", "count", "exposure_micro", "effect_deadline"], optional: ["mitigation", "money"] },
} as const;
const KIND_KEYS = new Set(Object.values(KIND_FIELDS).flatMap((f) => [...f.required, ...f.optional]));

/**
 * One body for every kind, discriminated on the optional `kind` (default
 * `model_round`, so slice 1's body is unchanged): a sandbox run's ceiling, or
 * a mandated act's amounts, count, exposure and payload hash.
 */
const reserveInput = z
  .strictObject({
    kind: z.enum(["model_round", "sandbox", "act"]).optional(),
    /** The business operation: an act's `bop:<task_id>:<step>:<occurrence>`, a round's CAP-23 key, else `<correlation_id>:<capability>`. */
    operation_id: z.string().min(1).max(320).regex(/^[\x21-\x7e]+$/, "an operation id is printable ASCII with no whitespace"),
    agent_sub: z.string().min(1).max(128),
    envelope_id: z.string().min(1).max(128),
    app: z.string().min(1).max(64),
    /** A worker's orchestrator task: its bucket is booked too. */
    parent_task_id: z.string().min(1).max(128).optional(),
    /** The agent task the reservation spends for: `read_agent_spend` sums per task. */
    task_id: z.string().min(1).max(128).optional(),
    amount_micro: MICRO.optional(),
    currency: CURRENCY.optional(),
    round_deadline: DEADLINE.optional(),
    ceiling_count: z.number().int().min(1).max(1_000_000).optional(),
    ceiling_micro: MICRO.optional(),
    wall_clock_deadline: DEADLINE.optional(),
    mandate_id: z.string().max(30).regex(/^mdt_[0-9A-HJKMNP-TV-Z]{26}$/, "a mandate id").optional(),
    /** An act's capability, `<app>.<capability>`: the mandate entry it books under. */
    capability: QUALIFIED.optional(),
    payload_hash: z.string().length(64).regex(/^[0-9a-f]{64}$/, "a lowercase hex SHA-256").optional(),
    amounts: AMOUNTS.optional(),
    count: COUNT.optional(),
    exposure_micro: MICRO.optional(),
    effect_deadline: DEADLINE.optional(),
    mitigation: z
      .strictObject({
        capabilities: z.array(QUALIFIED).max(16),
        target: z.strictObject({ resource_type: QUALIFIED, id: z.string().min(1).max(256) }).optional(),
      })
      .optional(),
    money: MONEY.optional(),
  })
  .superRefine((input, issue) => {
    const fields = KIND_FIELDS[input.kind ?? "model_round"];
    const given = input as Record<string, unknown>;
    for (const key of fields.required) {
      if (given[key] === undefined) issue.addIssue({ code: "custom", path: [key], message: `A ${input.kind ?? "model_round"} reservation carries ${key}.` });
    }
    const allowed = new Set<string>([...fields.required, ...fields.optional]);
    for (const key of KIND_KEYS) {
      if (!allowed.has(key) && given[key] !== undefined) {
        issue.addIssue({ code: "custom", path: [key], message: `A ${input.kind ?? "model_round"} reservation carries no ${key}.` });
      }
    }
    if (input.kind === "sandbox") {
      if ((input.ceiling_micro === undefined) !== (input.currency === undefined)) {
        issue.addIssue({ code: "custom", path: ["currency"], message: "A sandbox run's micro-unit ceiling names its currency, and only then." });
      }
      if (input.currency === AGENT_LEDGER_COUNT_CURRENCY) {
        issue.addIssue({ code: "custom", path: ["currency"], message: "XXX is the ledger's count, not a currency of money." });
      }
    }
    if (input.capability !== undefined && !input.capability.startsWith(`${input.app}.`)) {
      issue.addIssue({ code: "custom", path: ["capability"], message: "An act is one of the reserving app's own capabilities." });
    }
    if (input.amounts !== undefined && new Set(input.amounts.map((a) => a.currency)).size !== input.amounts.length) {
      issue.addIssue({ code: "custom", path: ["amounts"], message: "An act names each currency once." });
    }
    if (input.money !== undefined && (input.amounts?.length ?? 0) > 0) {
      issue.addIssue({ code: "custom", path: ["amounts"], message: "A money act's amount is its movement's: its amounts are empty." });
    }
  });

type ReserveBody = z.infer<typeof reserveInput>;

function moneyOf(money: z.infer<typeof MONEY>): MoneyReserve {
  return {
    direction: money.direction,
    currency: money.currency,
    amount_minor: money.amount_minor,
    ...(money.fee_ceiling === undefined ? {} : { fee_ceiling: money.fee_ceiling }),
    ...(money.refundable_minor === undefined ? {} : { refundable_minor: money.refundable_minor }),
    ...(money.mitigation === undefined ? {} : { mitigation: money.mitigation }),
    ...(money.confirmed === undefined ? {} : { confirmed: money.confirmed }),
  };
}

/** The parsed body as the ledger's input; the refinement above guarantees each kind's fields. */
function reserveOf(input: ReserveBody, correlation_id: string): AgentReserveInput {
  const common = {
    operation_id: input.operation_id,
    agent_sub: input.agent_sub,
    envelope_id: input.envelope_id,
    app: input.app,
    correlation_id,
    ...(input.parent_task_id === undefined ? {} : { parent_task_id: input.parent_task_id }),
    ...(input.task_id === undefined ? {} : { task_id: input.task_id }),
  };
  if (input.kind === "sandbox") {
    return {
      ...common,
      kind: "sandbox",
      ceiling_count: input.ceiling_count as number,
      ...(input.ceiling_micro === undefined ? {} : { ceiling_micro: input.ceiling_micro }),
      ...(input.currency === undefined ? {} : { currency: input.currency }),
      wall_clock_deadline: new Date(input.wall_clock_deadline as string),
    };
  }
  if (input.kind === "act") {
    return {
      ...common,
      kind: "act",
      mandate_id: input.mandate_id as string,
      capability: input.capability as string,
      payload_hash: input.payload_hash as string,
      amounts: input.amounts ?? [],
      count: input.count as number,
      exposure_micro: input.exposure_micro as number,
      effect_deadline: new Date(input.effect_deadline as string),
      ...(input.mitigation === undefined
        ? {}
        : {
            mitigation: {
              capabilities: input.mitigation.capabilities,
              ...(input.mitigation.target === undefined ? {} : { target: input.mitigation.target }),
            },
          }),
      ...(input.money === undefined ? {} : { money: moneyOf(input.money) }),
    };
  }
  return {
    ...common,
    ...(input.kind === undefined ? {} : { kind: input.kind }),
    amount_micro: input.amount_micro as number,
    currency: input.currency as string,
    round_deadline: new Date(input.round_deadline as string),
  };
}

function deadlineOf(input: AgentReserveInput): { path: string; at: Date } {
  if (input.kind === "sandbox") return { path: "wall_clock_deadline", at: input.wall_clock_deadline };
  if (input.kind === "act") return { path: "effect_deadline", at: input.effect_deadline };
  return { path: "round_deadline", at: input.round_deadline };
}

const reserveOutput = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    reservation_id: z.string().describe("The reservation the round, run or act settles or releases."),
  }),
  z.strictObject({
    ok: z.literal(false),
    reason: z.literal("budget_exhausted").describe("A bucket the reservation books has no room for it, or has no limit set."),
    retry_after_seconds: z.number().int().min(1).describe("Seconds until the refusing buckets' windows reset."),
  }),
]);

/** Spend reports land once per round, so throttling would leave rounds unbooked behind their models. */
const LEDGER_RATE_LIMIT = {
  none: true,
  reason:
    "service-principal-only ledger of agent model rounds, sandbox runs and mandated acts, one reserve and one settle or release each; " +
    "the ledger's own buckets bound the spend, and a per-principal cap would refuse an app's agents together",
  reattest_by: "2027-09-01",
} as const;

const SERVICE_ONLY = {
  code: "not_found",
  status: 404,
  when: "The caller is a delegated token or not a service principal (kernel.agent_ledger).",
} as const;

const budgetInput = z
  .strictObject({
    kind: z.enum(AGENT_BUDGET_KINDS as ["grantor", "organisation"]),
    /** A grantor's subject, or an organisation (an envelope's tenant). */
    subject: z.string().min(1).max(256),
    window_kind: z.enum(AGENT_BUDGET_WINDOWS as ["utc_day", "iso_week", "utc_month"]),
    /** ISO 4217, or `XXX` for a count of acts and runs. */
    currency: CURRENCY,
    limit_micro: MICRO.optional(),
    limit_count: COUNT.optional(),
  })
  .superRefine((input, issue) => {
    const counting = input.currency === AGENT_LEDGER_COUNT_CURRENCY;
    if (counting ? input.limit_count === undefined || input.limit_micro !== undefined : input.limit_micro === undefined || input.limit_count !== undefined) {
      issue.addIssue({
        code: "custom",
        path: [counting ? "limit_count" : "limit_micro"],
        message: "A count budget (currency XXX) sets limit_count alone; a money budget sets limit_micro alone.",
      });
    }
  });

const budgetOutput = z.strictObject({
  kind: z.enum(["grantor", "organisation"]),
  subject: z.string(),
  window_kind: z.enum(["utc_day", "iso_week", "utc_month"]),
  currency: z.string(),
  limit_micro: z.number().nullable(),
  limit_count: z.number().nullable(),
});

/** The longest window one spend read sums over: a year and a day, so a leap year's whole year fits. */
export const AGENT_SPEND_MAX_WINDOW_DAYS = 367;

const INSTANT = z.iso.datetime({ offset: true }).max(40);
const SPEND_TOTALS = z
  .array(
    z.strictObject({
      currency: z.string().describe("ISO 4217."),
      settled_micro: z.number().int().min(0).describe("Settled micro-units in the window (DATA-12)."),
    }),
  )
  .describe("Settled spend per currency, ordered by currency.");

const spendInput = z
  .strictObject({
    /** Inclusive lower bound on settlement time. */
    from: INSTANT,
    /** Exclusive upper bound on settlement time. */
    to: INSTANT,
    agent_id: z.string().min(1).max(128).optional(),
    task_id: z.string().min(1).max(128).optional(),
  })
  .superRefine((input, issue) => {
    const span = Date.parse(input.to) - Date.parse(input.from);
    if (!(span > 0)) issue.addIssue({ code: "custom", path: ["to"], message: "A window ends after it starts." });
    if (span > AGENT_SPEND_MAX_WINDOW_DAYS * 86_400_000) {
      issue.addIssue({ code: "custom", path: ["to"], message: `A window spans at most ${String(AGENT_SPEND_MAX_WINDOW_DAYS)} days.` });
    }
  });

export const agentSpendOutput = z.strictObject({
  agents: z
    .array(
      z.strictObject({
        agent_id: z.string().describe("The cloud agent."),
        totals: SPEND_TOTALS,
        tasks: z
          .array(z.strictObject({ task_id: z.string().describe("The app's agent task."), totals: SPEND_TOTALS }))
          .describe("Each agent task the agent spent for; spend outside any task counts in the agent's totals alone."),
      }),
    )
    .describe("Each cloud agent with settled spend in the window, ordered by id."),
});

/** `logger` takes `money_fee_over_ceiling` (`CAP-18c`); absent, the kernel's own catalogued logger. */
export function declareAgentLedgerCapabilities(deps: { now?: () => Date; logger?: Pick<Logger, "internal"> }, registry: Registry): void {
  const logger = deps.logger ?? createKernelLogger();
  const now = () => (deps.now ?? (() => new Date()))();

  registry.define({
    name: RESERVE,
    title: "Reserve a cloud agent's spend",
    summary:
      "Book a model round's ceiling, an agent sandbox run's or a mandated act's amounts and count against every budget bucket it touches at once, or refuse; idempotent on the business operation id.",
    required_scope: AGENT_LEDGER_NAMES.scope,
    audit_action: `kernel.${AGENT_LEDGER_NAMES.reserve}`,
    side_effects: ["write", "idempotent"],
    confirmed_by: "none",
    // An agent's spend is financial data about its sponsor's work (`CAP-16`).
    data_class: "confidential",
    resource_type: ledgerResources.agent_ledger_reservation,
    concurrency: {
      none: true,
      reason: "the operation id is the reservation's identity, and its advisory lock serializes a repeat",
    },
    surfaces: ["rest", "cli"],
    rate_limit: LEDGER_RATE_LIMIT,
    rest: { method: "POST", path: "/v1/agent-ledger/reservations", success: 200 },
    failure_states: [
      SERVICE_ONLY,
      {
        code: "forbidden",
        status: 403,
        when: "The calling service is not bound to an app, the reservation's app is not the one it is bound to, the envelope does not stand for the agent and reach that app, or an act's mandate is not active, does not cover the agent, is outside the envelope's chain, has no entry for its capability, grants less mitigation than it records, or caps one act below its amounts; a refund above its payment's refundable remainder, or a mitigation refund outside a mitigation envelope whose act grants it (CAP-18c).",
      },
      {
        code: "conflict",
        status: 409,
        when: "The business operation id was reserved with another payload: an act's payload hash, or another kind's agent, app, currency, amount or count (CAP-31a); or it already settled.",
      },
      {
        code: "invalid_input",
        status: 422,
        when: "The body does not fit its kind, or its deadline is in the past or more than a day ahead.",
      },
    ],
    input: reserveInput,
    output: reserveOutput,
    handler: async (input, ctx) => {
      const unit = unitOf(ctx, AGENT_LEDGER_NAMES.reserve);
      await callerApp(createServiceBindings(unit), ctx, { resource: LEDGER, app: input.app });
      const at = now();
      // `IDN-14`: a reservation is booked only under an envelope that stands for this agent and reaches this app.
      const stands = await envelopeStandsFor(
        { agents: createAgentStore(unit), principals: createServicePrincipalStore(unit), grants: createGrantStore(unit), mandates: createMandateStore(unit) },
        { envelopeId: input.envelope_id, agentSub: input.agent_sub, app: input.app, now: at },
      );
      if (!stands) {
        throw new DomainError({
          code: "forbidden",
          detail: "The envelope does not stand for this cloud agent, or does not reach the calling app.",
        });
      }
      const reserve = reserveOf(input, ctx.correlation_id);
      const deadline = deadlineOf(reserve);
      if (deadline.at.getTime() < at.getTime() || deadline.at.getTime() > at.getTime() + MAX_ROUND_DEADLINE_SECONDS * 1000) {
        throw new InvalidInput([{ path: deadline.path, code: "out_of_range", message: "A reservation's deadline is between now and a day ahead." }]);
      }
      return reserveAgentModelSpend(unit, { ...reserve, now: at });
    },
  });

  registry.define({
    name: SETTLE,
    title: "Settle a cloud agent's spend",
    summary:
      "Replace a reservation's hold with its outcome: the usage a round reported, or what a run or act moved per currency and its count, else what was reserved; idempotent on the reservation.",
    required_scope: AGENT_LEDGER_NAMES.scope,
    audit_action: `kernel.${AGENT_LEDGER_NAMES.settle}`,
    side_effects: ["write", "idempotent"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: ledgerResources.agent_ledger_reservation,
    resource_id_path: "reservation_id",
    concurrency: { none: true, reason: "the reservation's row lock orders a settle against a release or the drain" },
    surfaces: ["rest", "cli"],
    rate_limit: LEDGER_RATE_LIMIT,
    rest: { method: "POST", path: "/v1/agent-ledger/reservations/{reservation_id}/settle" },
    failure_states: [
      { ...SERVICE_ONLY, when: "The caller is not a nondelegated service principal, or the reservation is not its app's." },
      { code: "forbidden", status: 403, when: "The calling service is not bound to an app." },
      { code: "conflict", status: 409, when: "A money act's vendor total is in another currency than its reservation (CAP-18c), or an amount is in a currency the reservation never booked." },
    ],
    input: z
      .strictObject({
        reservation_id: RESERVATION_ID,
        amount_micro: MICRO.optional(),
        amounts: AMOUNTS.optional(),
        count: COUNT.optional(),
        /** A money act's final total as the vendor reports it, in minor units (`CAP-18c`). */
        vendor_total: z.strictObject({ currency: MONEY_CURRENCY, amount_minor: MINOR }).optional(),
      })
      .refine((input) => [input.amount_micro, input.amounts, input.vendor_total].filter((given) => given !== undefined).length <= 1, {
        path: ["amounts"],
        message: "A settle reports amount_micro in the reservation's currency, amounts per currency, or a vendor_total, at most one.",
      }),
    output: z.strictObject({ outcome: z.enum(["settled", "unchanged"]) }),
    handler: async (input, ctx) => {
      const unit = unitOf(ctx, AGENT_LEDGER_NAMES.settle);
      const app = await callerApp(createServiceBindings(unit), ctx, { resource: LEDGER });
      const outcome = await settleAgentModelSpend(unit, {
        reservation_id: input.reservation_id,
        app,
        ...(input.amount_micro === undefined ? {} : { amount_micro: input.amount_micro }),
        ...(input.amounts === undefined ? {} : { amounts: input.amounts }),
        ...(input.count === undefined ? {} : { count: input.count }),
        ...(input.vendor_total === undefined ? {} : { vendor_total: input.vendor_total }),
        logger,
        correlation_id: ctx.correlation_id,
        now: now(),
      });
      return { outcome };
    },
  });

  registry.define({
    name: RELEASE,
    title: "Release a cloud agent's spend",
    summary:
      "Free a reservation's hold when its invocation failed or its effect failed; marked indeterminate, keep the hold until a reconcile outcome instead. Idempotent on the reservation.",
    required_scope: AGENT_LEDGER_NAMES.scope,
    audit_action: `kernel.${AGENT_LEDGER_NAMES.release}`,
    side_effects: ["write", "idempotent"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: ledgerResources.agent_ledger_reservation,
    resource_id_path: "reservation_id",
    concurrency: { none: true, reason: "the reservation's row lock orders a release against a settle or the drain" },
    surfaces: ["rest", "cli"],
    rate_limit: LEDGER_RATE_LIMIT,
    rest: { method: "POST", path: "/v1/agent-ledger/reservations/{reservation_id}/release" },
    failure_states: [
      { ...SERVICE_ONLY, when: "The caller is not a nondelegated service principal, or the reservation is not its app's." },
      { code: "forbidden", status: 403, when: "The calling service is not bound to an app." },
    ],
    input: z.strictObject({
      reservation_id: RESERVATION_ID,
      /** The effect's outcome is unknown (`DATA-14`): keep the hold, which recovery never frees. */
      indeterminate: z.boolean().optional(),
    }),
    output: z.strictObject({ outcome: z.enum(["released", "held", "unchanged"]) }),
    handler: async (input, ctx) => {
      const unit = unitOf(ctx, AGENT_LEDGER_NAMES.release);
      const app = await callerApp(createServiceBindings(unit), ctx, { resource: LEDGER });
      const outcome = await releaseAgentModelSpend(unit, {
        reservation_id: input.reservation_id,
        app,
        reason: "failed",
        ...(input.indeterminate === undefined ? {} : { indeterminate: input.indeterminate }),
        now: now(),
      });
      return { outcome };
    },
  });

  registry.define({
    name: SET_BUDGET,
    title: "Set an agent budget",
    summary:
      "Set a grantor's or an organisation's budget for cloud agents over a UTC day, ISO week or UTC month: micro-units in a currency, or a count of acts and runs under XXX. A reservation needing a budget never set is refused.",
    required_scope: AGENT_LEDGER_NAMES.budget_scope,
    agent_reachable: false,
    audit_action: `kernel.${AGENT_LEDGER_NAMES.set_budget}`,
    side_effects: ["write", "idempotent"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: ledgerResources.agent_budget,
    resource_id_path: "subject",
    concurrency: { none: true, reason: "the write is an upsert on the budget's key; the last limit set holds, and the next reservation reads it" },
    surfaces: ["rest", "cli"],
    rest: { method: "POST", path: "/v1/agent-budgets" },
    failure_states: [
      {
        code: "forbidden",
        status: 403,
        when: "The caller is a cloud agent, acts inside an agent's task, or is a service principal: a budget is a kernel admin's alone.",
      },
      { code: "invalid_input", status: 422, when: "A count budget (XXX) sets no limit_count, or a money budget no limit_micro." },
    ],
    input: budgetInput,
    output: budgetOutput,
    handler: async (input, ctx) => {
      if (reachedByAgent(ctx) || (!isDelegated(ctx) && ctx.principal.type === "service")) {
        throw new Forbidden("business_rule", "A grantor or organisation budget is set by a kernel admin, never by a program or a cloud agent.");
      }
      return setAgentBudget(unitOf(ctx, AGENT_LEDGER_NAMES.set_budget), {
        kind: input.kind,
        subject: input.subject,
        window_kind: input.window_kind,
        currency: input.currency,
        ...(input.limit_micro === undefined ? {} : { limit_micro: input.limit_micro }),
        ...(input.limit_count === undefined ? {} : { limit_count: input.limit_count }),
        updated_by: ctx.principal.sub,
        now: now(),
      });
    },
  });

  registry.define({
    name: READ_SPEND,
    title: "Read cloud agents' spend",
    summary:
      "Read what each cloud agent and each of its agent tasks spent over a window of settlement time: the settled amounts of model rounds and agent sandbox runs, per currency.",
    required_scope: AGENT_LEDGER_NAMES.read_scope,
    agent_reachable: false,
    audit_action: `kernel.${AGENT_LEDGER_NAMES.read_spend}`,
    side_effects: ["read"],
    confirmed_by: "none",
    // An agent's spend is financial data about its sponsor's work (`CAP-16`); audited (`AUD-04`).
    data_class: "confidential",
    resource_type: ledgerResources.agent_spend,
    surfaces: ["rest", "ui", "cli"],
    rest: { method: "GET", path: "/v1/agent-spend" },
    failure_states: [
      { code: "forbidden", status: 403, when: "The caller is a cloud agent, acts inside an agent's task, or is a service principal: an agent's spend is a kernel admin's read." },
      { code: "invalid_input", status: 422, when: "The window ends before it starts, or spans more than 367 days." },
    ],
    input: spendInput,
    output: agentSpendOutput,
    handler: async (input, ctx) => {
      if (reachedByAgent(ctx) || (!isDelegated(ctx) && ctx.principal.type === "service")) {
        throw new Forbidden("business_rule", "An agent's spend is read by a kernel admin, never by a program or a cloud agent.");
      }
      const agents = await readAgentSpend(unitOf(ctx, AGENT_LEDGER_NAMES.read_spend), {
        from: new Date(input.from),
        to: new Date(input.to),
        ...(input.agent_id === undefined ? {} : { agent_id: input.agent_id }),
        ...(input.task_id === undefined ? {} : { task_id: input.task_id }),
      });
      return { agents };
    },
  });
}
