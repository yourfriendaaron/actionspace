/**
 * Executable example on the real registry and pipeline: two metrics over the
 * invoice-approval example's invoices and their files.
 * `count_overdue_invoices` answers "how many invoices are past their due date
 * and not approved", as a value for a period, the previous period's value and
 * a series by time bucket and, where asked, by region.
 * `count_attached_files` answers "how many files were attached to invoices",
 * by time bucket. One declaration is the REST route, the tool an assistant
 * sees and the job and command line; the number each asker gets is a count of
 * the records that asker sees (`CAP-19`).
 */
import { metricInput, metricOutput, metricResult } from "../../index.js";
import type { MetricNumbers, MetricPeriod, RegisteredCapability, Registry, VisibilityPredicate } from "../../index.js";
import { RESOURCE_TYPES, SCOPES } from "../invoice-approval/capability.js";

/** The metric's one declaration, written once for the input and the output (`CAP-06`). */
export const OVERDUE = {
  cap: 400,
  label: "Overdue invoices",
  definition:
    "Invoices not yet approved whose due date has passed, counted in the period their due date falls in. " +
    "Drafts and submitted invoices count; approved invoices never do, whatever their date.",
  owner: "Finance operations",
  version: 1,
  unit: "invoices",
  better: "down",
  dimensions: ["region"],
} as const;

/** The files an invoice's list shows, counted by the week they were attached (`CAP-06`). */
export const ATTACHED_FILES = {
  cap: 400,
  label: "Attached files",
  definition:
    "Files attached to invoices, counted in the period their upload began. " +
    "A file still uploading, refused at upload or removed from its invoice does not count; " +
    "one blocked as malware or missing from storage still does, as the invoice's file list shows it.",
  owner: "Finance operations",
  version: 1,
  unit: "files",
  better: "none",
} as const;

/** Who may read the example's dashboards: `describe_dashboard`'s scope (`JWT-13`). */
export const DASHBOARD_READ_SCOPE = "billing:dashboard.read";

/**
 * The example's own scope: the five metric subscription capabilities share it
 * (`JWT-13`). Reading the metric stays `billing:invoice.read`.
 */
export const METRIC_SUBSCRIPTION_SCOPE = "billing:metric_subscription.manage";

/** The erasure path's own scope (`DATA-20`): held with the visibility bypass by whoever erases a person. */
export const METRIC_SUBJECT_ERASE_SCOPE = "billing:metric_subject.erase";

const Input = metricInput(OVERDUE);
const Output = metricOutput(OVERDUE);
const FilesInput = metricInput(ATTACHED_FILES);
const FilesOutput = metricOutput(ATTACHED_FILES);

/**
 * The count, answered where the data is (`DATA-01`): the handler's unit, the
 * period the input parsed and the asker's `ctx.visible(invoice)`. The
 * composition root binds `queryMetric` of `@yourfriendaaron/runtime-pg` over
 * `overdueQuery(visible)`; this module names no database client.
 */
export type CountOverdue = (
  db: unknown,
  period: MetricPeriod,
  visible: VisibilityPredicate | undefined,
) => Promise<MetricNumbers>;

/**
 * The attached-files count: as `CountOverdue`, over the files whose invoice
 * the asker sees. The composition root binds `queryMetric` over
 * `attachedFilesQuery(visible)`.
 */
export type CountAttachedFiles = CountOverdue;

export interface MetricsCapabilities {
  countOverdueInvoices: RegisteredCapability<typeof Input, typeof Output>;
}

export interface AttachedFilesCapabilities {
  countAttachedFiles: RegisteredCapability<typeof FilesInput, typeof FilesOutput>;
}

export function defineMetricsCapabilities(registry: Registry, count: CountOverdue): MetricsCapabilities {
  const countOverdueInvoices = registry.define({
    name: "count_overdue_invoices",
    title: "Count overdue invoices",
    summary: "Count the invoices you can see that are past their due date and not yet approved, for a period, by region.",
    required_scope: SCOPES.INVOICE_READ,
    // A metric aggregates many invoices: the list form, applied inside the aggregate (`CAP-19`).
    visibility: { resource: RESOURCE_TYPES.invoice, relation: ["member"], list: true },
    side_effects: ["read"],
    audit_action: "billing.count_overdue_invoices",
    data_class: "confidential",
    resource_type: RESOURCE_TYPES.invoice,
    surfaces: ["rest", "mcp", "job", "cli"],
    rest: { method: "GET", path: "/v1/metrics/overdue-invoices", success: 200 },
    failure_states: [],
    input: Input,
    output: Output,
    handler: async (input, ctx) =>
      metricResult(Output, await count(ctx.db, input, ctx.visible(RESOURCE_TYPES.invoice)), ctx),
  });
  return { countOverdueInvoices };
}

/**
 * `count_attached_files`: a file takes its invoice's permission (`DATA-23`),
 * so the count reads the invoice's member relation, under the files' read
 * scope and their data class.
 */
export function defineAttachedFilesCapability(registry: Registry, count: CountAttachedFiles): AttachedFilesCapabilities {
  const countAttachedFiles = registry.define({
    name: "count_attached_files",
    title: "Count attached files",
    summary: "Count the files attached to invoices you can see, for a period, by week or another grain.",
    required_scope: SCOPES.FILE_READ,
    // A file is seen through its invoice: the list form over the invoice, applied inside the aggregate (`CAP-19`).
    visibility: { resource: RESOURCE_TYPES.invoice, relation: ["member"], list: true },
    side_effects: ["read"],
    audit_action: "billing.count_attached_files",
    data_class: "confidential",
    resource_type: RESOURCE_TYPES.file,
    surfaces: ["rest", "mcp", "job", "cli"],
    rest: { method: "GET", path: "/v1/metrics/attached-files", success: 200 },
    failure_states: [],
    input: FilesInput,
    output: FilesOutput,
    handler: async (input, ctx) =>
      metricResult(FilesOutput, await count(ctx.db, input, ctx.visible(RESOURCE_TYPES.invoice)), ctx),
  });
  return { countAttachedFiles };
}
