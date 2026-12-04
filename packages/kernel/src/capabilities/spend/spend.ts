/**
 * `report_budget_spend` (the feed) and `read_budget_spend` (the operator view)
 * over `kernel.budget_spend_report`.
 *
 * - Push only, like `AUD-10`'s outbox: each app's audit drain reports its own
 *   ledger's day totals (runtime-pg's `forwardSpendToKernel`) with a
 *   kernel-minted service token (`SEC-13`) holding `kernel:spend.write`. The
 *   report's app is the one the calling service is bound to; a report naming
 *   another is refused.
 * - Idempotent on the natural key (`CAP-18`). The record is visibility, not
 *   enforcement: each app's own ledger is what the pipeline caps on.
 * - `read_budget_spend` is the one query path over these rows (as `AUD-12`),
 *   reporting provider totals, never estimates, grouped by currency.
 * - A report may name the budget owner and workload bucket the app's ledger
 *   charged; the read then breaks each app's
 *   total down by owner and bucket with the actual acting principal beneath.
 *   A row without a verified owner or bucket stays labelled unallocated.
 * - Identifiers and amounts only (`SEC-05`); the read adds display labels for
 *   the subjects it names, for the admin page (`DSN-07`).
 */

import { z } from "zod";
import { resourceTypes } from "@yourfriendaaron/capability";
import type { Registry } from "@yourfriendaaron/capability";
import { callerApp, createServiceBindings } from "../../domain/caller-app.js";
import { createSpendReportStore, querySpendReport, recordSpendReport } from "../../domain/spend.js";
import { isPrefixedId } from "../../id/ulid.js";
import { unitOf } from "../unit.js";

const spendResources = resourceTypes("kernel", "spend_report");

/**
 * Calendar-valid, not just shaped: an impossible day like `2026-02-30` would
 * otherwise reach the `date` cast and fail as a `500` (`API-12`).
 */
const WINDOW_DAY = z.iso.date();

/**
 * Numeric text of a day's cumulative spend, end to end, so no float
 * round-trip moves a cent; the column's `CHECK (amount >= 0)` is the
 * database's copy of the rule. The column is unbounded `numeric`; 40
 * characters hold the spend policy's 14 integer digits (`numeric(20, 6)`) and
 * 25 fractional digits, past the six an app's micro-unit ledger reports.
 */
const AMOUNT = z.string().max(40).regex(/^\d+(\.\d+)?$/, "amount must be a non-negative decimal");

/** The reporting ledger's label for a row with no verified owner or bucket. */
const UNALLOCATED = "unallocated";

/**
 * The verified effective user (`usr_…`) the app charged, or its `unallocated`
 * label. Never `unreported`: that value is the kernel's own (migration 0010).
 */
const BUDGET_SUBJECT = z
  .string()
  .min(1)
  .max(128)
  .refine(
    (value) => value === UNALLOCATED || isPrefixedId(value, "usr"),
    "a budget owner is a user subject (`usr_` + a canonical ULID) or `unallocated`",
  );

/** The workload the app's ledger booked the spend under, or its `unallocated` label. */
const REPORT_BUCKET = z.enum(["chat", "background", UNALLOCATED]);

/**
 * `strictObject`: no field beyond identifiers and amounts crosses the door
 * (`SEC-05`). The owner and the bucket come together or not at all. `app` may
 * be left out: the report is then the calling service's bound app's.
 */
const reportSchema = z
  .strictObject({
    app: z.string().min(1).max(64).optional(),
    capability: z.string().min(1).max(128),
    principal_sub: z.string().min(1).max(128),
    budget_subject: BUDGET_SUBJECT.optional(),
    bucket: REPORT_BUCKET.optional(),
    window_day: WINDOW_DAY,
    currency: z.string().min(1).max(8),
    amount: AMOUNT,
  })
  .refine(
    (report) => (report.budget_subject === undefined) === (report.bucket === undefined),
    { message: "budget_subject and bucket are reported together or not at all", path: ["bucket"] },
  )
  // The ledger labels a row with no verified owner `unallocated` in both
  // columns at once, so one label never stands beside a verified other.
  .refine(
    (report) => (report.budget_subject === UNALLOCATED) === (report.bucket === UNALLOCATED),
    { message: "an unallocated owner and an unallocated bucket are reported together", path: ["bucket"] },
  );

/**
 * `strictObject` so a typo'd filter is refused (`API-12`). The capability
 * column is deliberately not filterable. No cursor: the answer is aggregates.
 */
const querySchema = z.strictObject({
  app: z.string().min(1).max(64).optional(),
  principal_sub: z.string().min(1).max(128).optional(),
  currency: z.string().min(1).max(8).optional(),
  from_day: WINDOW_DAY.describe(
    "Inclusive lower bound on the UTC day of the reported rows, YYYY-MM-DD.",
  ).optional(),
  to_day: WINDOW_DAY.describe(
    "Inclusive upper bound on the UTC day of the reported rows, YYYY-MM-DD.",
  ).optional(),
});

const TOTAL_AMOUNT = z
  .string()
  .describe(
    "The sum, over the filtered window, of the provider-reported cumulative " +
      "per-day amounts for this tuple, as numeric text (never a float, so no " +
      "cent round-trips through a JS number). Reported totals, never an " +
      "estimate (CAP-18).",
  );

/** Ordered by name then currency in SQL, so two runs render the same bytes. */
const totalsSchema = z.strictObject({
  by_app: z
    .array(
      z.strictObject({
        app: z.string().describe("The reporting app."),
        currency: z.string().describe("The currency this total is denominated in."),
        amount: TOTAL_AMOUNT,
      }),
    )
    .describe("Reported totals per app and currency, ordered by app then currency."),
  by_principal: z
    .array(
      z.strictObject({
        principal_sub: z.string().describe("The acting principal's subject."),
        currency: z.string().describe("The currency this total is denominated in."),
        amount: TOTAL_AMOUNT,
      }),
    )
    .describe(
      "Reported totals per principal and currency, ordered by principal then currency.",
    ),
  by_owner_bucket: z
    .array(
      z.strictObject({
        app: z.string().describe("The reporting app."),
        budget_subject: z
          .string()
          .describe(
            "The verified effective user the app charged; `unallocated` or `unreported` when the row has no verified owner.",
          ),
        bucket: z
          .string()
          .describe("`chat` or `background`; `unallocated` or `unreported` when the row has no verified bucket."),
        allocated: z
          .boolean()
          .describe("False for a row with no verified owner or bucket; such a row is never assigned to a user."),
        currency: z.string().describe("The currency this total is denominated in."),
        amount: TOTAL_AMOUNT,
      }),
    )
    .describe(
      "Reported totals per app, budget owner, bucket and currency. Each row is counted once, so the rows of an app sum to its by_app total.",
    ),
  by_actor: z
    .array(
      z.strictObject({
        app: z.string().describe("The reporting app."),
        budget_subject: z.string().describe("The budget owner, as in by_owner_bucket."),
        bucket: z.string().describe("The bucket, as in by_owner_bucket."),
        allocated: z.boolean().describe("As on the by_owner_bucket row this sits beneath."),
        principal_sub: z.string().describe("The actual acting principal beneath the owner."),
        currency: z.string().describe("The currency this total is denominated in."),
        amount: TOTAL_AMOUNT,
      }),
    )
    .describe("The actual-actor drilldown beneath each owner and bucket; sums to by_owner_bucket."),
  principals: z
    .array(
      z.strictObject({
        sub: z.string().describe("A subject named by by_owner_bucket or by_actor."),
        kind: z.enum(["user", "service", "unknown"]).describe("What the kernel holds for the subject."),
        label: z
          .string()
          .nullable()
          .describe("The display name or email of a user, or the name of a service; null when the kernel holds none."),
      }),
    )
    .describe("Display labels for the subjects the totals name, so an interface never renders a raw subject (DSN-07)."),
});

export function declareSpendCapability(
  registry: Registry,
): void {
  registry.define({
    name: "report_budget_spend",
    title: "Record an app's reported spend",
    summary:
      "Idempotently record one app's cumulative spend for a capability, principal, budget owner and bucket, UTC day and currency.",
    required_scope: "kernel:spend.write",
    audit_action: "kernel.report_budget_spend",
    side_effects: ["write", "idempotent"],
    confirmed_by: "none",
    // Per-principal spend is financial data about a person (`CAP-16`: take the
    // higher rung), which also puts it on `AUD-04`'s audit threshold.
    data_class: "confidential",
    resource_type: spendResources.spend_report,
    concurrency: {
      none: true,
      reason: "the natural key upserts; there is no prior version to check",
    },
    surfaces: ["rest", "job", "cli"],
    // One call per moved day total per owner and bucket on every drain run, so a
    // busy app passes the 120/minute write default; throttling would leave the
    // spend view behind the ledgers.
    rate_limit: {
      none: true,
      reason:
        "service-principal-only drain of each app's ledger day totals, one call per moved total; " +
        "a per-principal cap lets the kernel's spend view fall behind the apps' ledgers (CAP-18)",
      reattest_by: "2027-09-01",
    },
    rest: { method: "POST", path: "/v1/spend/reports" },
    failure_states: [
      {
        code: "not_found",
        status: 404,
        when: "The caller is a delegated token or not a service principal (kernel.spend_reporter).",
      },
      {
        code: "forbidden",
        status: 403,
        when: "The calling service is not bound to an app, or the report's app is not the one it is bound to.",
      },
    ],
    input: z.strictObject({ report: reportSchema }),
    output: z.strictObject({ outcome: z.literal("recorded") }),
    // An app's spend drain is the only caller: a person's or a delegated token
    // holding `kernel:spend.write` is refused before any total is written.
    handler: async (input, ctx) => {
      const unit = unitOf(ctx, "report_budget_spend");
      const { app: named, ...report } = input.report;
      const app = await callerApp(createServiceBindings(unit), ctx, {
        resource: "kernel.spend_reporter",
        ...(named === undefined ? {} : { app: named }),
      });
      await recordSpendReport(createSpendReportStore(unit), { ...report, app });
      return { outcome: "recorded" as const };
    },
  });

  registry.define({
    name: "read_budget_spend",
    title: "Query reported spend",
    summary:
      "Read the kernel's reported spend, totaled per app, per principal and per budget owner and bucket with the acting principal beneath, over an optional window.",
    required_scope: "kernel:spend.read",
    audit_action: "kernel.read_budget_spend",
    side_effects: ["read"],
    confirmed_by: "none",
    // As `report_budget_spend`; audited (`AUD-04`).
    data_class: "confidential",
    resource_type: spendResources.spend_report,
    // The operator's query path, like `read_audit_log` (`CAP-15`), and the
    // usage half of the kernel spend page.
    surfaces: ["rest", "ui", "cli"],
    rest: { method: "GET", path: "/v1/spend/reports" },
    // Only the platform's own failures (`CAP-21`); an empty window is an answer.
    failure_states: [],
    input: querySchema,
    output: totalsSchema,
    handler: async (input, ctx) =>
      querySpendReport(createSpendReportStore(unitOf(ctx, "read_budget_spend")), input),
  });
}
