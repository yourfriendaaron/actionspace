/**
 * Executable example on the real registry and pipeline; kept out of the index
 * so importing the library registers nothing. Not a production adapter.
 * `app.ts` registers these beside the invoice's stored files.
 */
import { z } from "zod";
import { NotFound, resourceTypes, visibilityBypassScope } from "../../index.js";
import type { RegisteredCapability, Registry } from "../../index.js";
import { approveSubmittedInvoice, requestInvoiceSummary, submitDraftInvoice } from "./domain.js";
import { invoiceAwaitsApproval } from "./notifications.js";
import {
  invoiceNotificationStaging,
  invoiceTransaction,
  notificationStatusReader,
} from "./persistence.js";

export const APP = "billing";

export const SCOPES = {
  INVOICE_APPROVE: "billing:invoice.approve",
  INVOICE_SUMMARIZE: "billing:invoice.summarize",
  INVOICE_SUBMIT: "billing:invoice.submit",
  INVOICE_READ: "billing:invoice.read",
  NOTIFICATION_STATUS_READ: "notifications:notification.read",
  /** Reserve and confirm a file on an invoice. */
  FILE_ATTACH: "billing:file.attach",
  /** List an invoice's files and take a download link to one. */
  FILE_READ: "billing:file.read",
  /** Remove a file from an invoice: a soft delete. */
  FILE_DELETE: "billing:file.delete",
  /** Erase an invoice and its files for good: the declared erasure path (`DATA-20`). */
  INVOICE_ERASE: "billing:invoice.erase",
  /** The files prune's service identity. No user's token carries it. */
  FILE_PRUNE: "billing:file.prune",
  /** The scanner's service identity: records a verdict. No user's token carries it. */
  FILE_SCAN: "billing:file.scan",
  /** The scan drain's service identity: sends unfinished scans again. No user's token carries it. */
  SCAN_RESEND: "billing:scan.resend",
  /** `AUTHZ-13`: the scanner, the drain and the prune read files under every invoice. */
  VISIBILITY_BYPASS: visibilityBypassScope(APP),
} as const;

export const RESOURCE_TYPES = resourceTypes("billing", "invoice", "file");
const NOTIFICATION_TYPES = resourceTypes("notifications", "notification");

/**
 * `AUTHZ-10`, `CAP-19`. An invoice is seen by its members, the people who
 * work on it: every capability on an invoice, or on a file it governs, names
 * the relation.
 */
export const INVOICE_VISIBILITY = { resource: RESOURCE_TYPES.invoice, relation: ["member"], id: "invoice_id" } as const;

export const Ulid = z.string().length(26).regex(/^[0-9A-HJKMNP-TV-Z]{26}$/);

const Input = z.strictObject({
  invoice_id: Ulid,
  expected_version: z.number().int().nonnegative(),
});
const Output = z.object({
  invoice: z.object({
    id: Ulid,
    state: z.literal("approved"),
    version: z.number().int().positive(),
    approved_by: z.string().min(1),
    approved_at: z.string().datetime(),
    updated_at: z.string().datetime(),
  }),
});

const SummaryInput = z.strictObject({ invoice_id: Ulid });
const SummaryOutput = z.object({
  summary_request: z.object({ invoice_id: Ulid, state: z.literal("queued") }),
});

const NotificationStatus = z.enum([
  "pending", "sent", "indeterminate", "quarantined", "suppressed", "undeliverable", "expired", "failed", "held",
]);
/** The one record type this app notifies about, so the status read can check the caller sees it. */
const StatusInput = z.strictObject({
  record_type: z.literal(RESOURCE_TYPES.invoice),
  record_id: Ulid,
});
const StatusOutput = z.object({
  notifications: z.array(z.object({
    kind: z.string(),
    status: NotificationStatus,
    staged_at: z.string().datetime(),
    outcome_at: z.string().datetime().nullable(),
  })),
});

const SubmitInput = z.strictObject({
  invoice_id: Ulid,
  expected_version: z.number().int().nonnegative(),
  /** One of the app's recorded approvers; the notice goes to the `sub` that record holds. */
  approver_id: Ulid,
});
const SubmitOutput = z.object({
  invoice: z.object({
    id: Ulid,
    state: z.literal("submitted"),
    version: z.number().int().positive(),
    updated_at: z.string().datetime(),
  }),
  /** Who will be told, so the surface can name them before and after the submit. */
  approver: z.object({ id: Ulid, name: z.string() }),
});

const ReadInput = z.strictObject({ invoice_id: Ulid });
const ReadOutput = z.object({
  invoice: z.object({
    id: Ulid,
    state: z.enum(["draft", "submitted", "approved"]),
    version: z.number().int().positive(),
    updated_at: z.string().datetime(),
  }),
  /** The latest approval notice's status, so the page can say "the approver has not been reached". */
  approval_notice: z.object({
    status: NotificationStatus,
    staged_at: z.string().datetime(),
    outcome_at: z.string().datetime().nullable(),
  }).nullable(),
});

export interface ApprovalCapabilities {
  approveInvoice: RegisteredCapability<typeof Input, typeof Output>;
  requestSummary: RegisteredCapability<typeof SummaryInput, typeof SummaryOutput>;
  readNotificationStatus: RegisteredCapability<typeof StatusInput, typeof StatusOutput>;
  submitInvoice: RegisteredCapability<typeof SubmitInput, typeof SubmitOutput>;
  readInvoice: RegisteredCapability<typeof ReadInput, typeof ReadOutput>;
}

export function defineApprovalCapabilities(registry: Registry): ApprovalCapabilities {
  const approveInvoice = registry.define({
    name: "approve_invoice",
    title: "Approve an invoice",
    summary: "Approve one submitted invoice for payment.",
    required_scope: SCOPES.INVOICE_APPROVE,
    visibility: INVOICE_VISIBILITY,
    side_effects: ["write"],
    audit_action: "billing.approve_invoice",
    data_class: "confidential",
    resource_type: RESOURCE_TYPES.invoice,
    resource_id_path: "invoice_id",
    concurrency: { expected_version: "expected_version" },
    surfaces: ["rest", "mcp", "ui", "job", "cli"],
    rest: { method: "POST", path: "/v1/invoices/{invoice_id}/approval", success: 201 },
    failure_states: [
      { code: "not_found", status: 404, when: "no invoice carries that id, or the caller is not one of its members" },
      { code: "conflict", status: 409, when: "the version changed or a different approval exists" },
      { code: "billing.invoice_not_submitted", status: 422, when: "the invoice is still a draft" },
    ],
    input: Input,
    output: Output,
    // AUD-16: `before` reads inside the unit, so the handler makes no audit decision.
    audit_state: {
      fields: ["state"],
      before: async ({ input, ctx }) => {
        const prior = await invoiceTransaction(ctx.db).find(input.invoice_id);
        return prior === undefined
          ? undefined
          : { record: prior, version: String(prior.version) };
      },
      after: ({ output }) => ({
        record: output.invoice,
        version: String(output.invoice.version),
      }),
    },
    handler: async (input, ctx) => ({
      // AUTHZ-01, DATA-05.
      invoice: await approveSubmittedInvoice(input, ctx.db, ctx.acting_for.sub),
    }),
  });

  /**
   * `CAP-08`, `CAP-15`: the queued work calls the app's model, so the capability
   * declares `inference` and the derivation keeps it off `mcp`. No `surfaces`
   * list: the facts give `rest`, `job` and `cli`.
   */
  const requestSummary = registry.define({
    name: "request_invoice_summary",
    title: "Request an invoice summary",
    summary: "Queue a model-written summary of one invoice.",
    required_scope: SCOPES.INVOICE_SUMMARIZE,
    visibility: INVOICE_VISIBILITY,
    side_effects: ["write", "inference"],
    data_class: "confidential",
    resource_type: RESOURCE_TYPES.invoice,
    resource_id_path: "invoice_id",
    concurrency: { none: true, reason: "the worker summarizes the version it reads; nothing here overwrites the invoice" },
    rest: { method: "POST", path: "/v1/invoices/{invoice_id}/summary-requests" },
    failure_states: [{ code: "not_found", status: 404, when: "no invoice carries that id, or the caller is not one of its members" }],
    input: SummaryInput,
    output: SummaryOutput,
    handler: async (input, ctx) => ({
      summary_request: await requestInvoiceSummary(input, ctx.db, ctx.acting_for.sub),
    }),
  });

  /**
   * `NTF-08a`. The notifications domain's read of one record's notifications:
   * kind, status and times, never the recipient's address, the parameters or
   * the origin. A staging domain reads its notice's status through this
   * capability, never the table.
   */
  const readNotificationStatus = registry.define({
    name: "read_notification_status",
    title: "Read a record's notification status",
    summary: "Read whether the notifications about one record have reached their recipients.",
    required_scope: SCOPES.NOTIFICATION_STATUS_READ,
    side_effects: ["read"],
    audit_action: "notifications.read_notification_status",
    data_class: "internal",
    resource_type: NOTIFICATION_TYPES.notification,
    // The record's own relation: a notification's existence and times are the invoice's to see (`AUTHZ-10`).
    visibility: { resource: RESOURCE_TYPES.invoice, relation: ["member"], id: "record_id" },
    failure_states: [{ code: "not_found", status: 404, when: "no invoice carries that id, or the caller is not one of its members" }],
    input: StatusInput,
    output: StatusOutput,
    handler: async (input, ctx) => ({
      notifications: await notificationStatusReader(ctx.db).read({ type: input.record_type, id: input.record_id }),
    }),
  });

  /**
   * `NTF-02`, `CAP-08`. Submitting tells the approver: the capability lists the
   * kind it stages in `notifies` and declares `external`, so it carries the
   * external rate limit and an agent's call reaches the host's approval. The
   * notice is staged on the submit's own unit; the drain delivers it later, so
   * a provider outage never fails this request.
   */
  const submitInvoice = registry.define({
    name: "submit_invoice",
    title: "Submit an invoice for approval",
    summary: "Submit one draft invoice to a recorded approver, who is told by email.",
    required_scope: SCOPES.INVOICE_SUBMIT,
    visibility: INVOICE_VISIBILITY,
    side_effects: ["write", "external"],
    notifies: [invoiceAwaitsApproval],
    audit_action: "billing.submit_invoice",
    data_class: "confidential",
    resource_type: RESOURCE_TYPES.invoice,
    resource_id_path: "invoice_id",
    concurrency: { expected_version: "expected_version" },
    surfaces: ["rest", "mcp", "ui", "job", "cli"],
    rest: { method: "POST", path: "/v1/invoices/{invoice_id}/submission", success: 201 },
    failure_states: [
      { code: "not_found", status: 404, when: "no invoice carries that id, or the caller is not one of its members" },
      { code: "conflict", status: 409, when: "the version changed or a different submission exists" },
      { code: "billing.invoice_not_draft", status: 422, when: "the invoice is already submitted or approved" },
      { code: "billing.approver_not_recorded", status: 422, when: "the approver is not one the app recorded" },
    ],
    input: SubmitInput,
    output: SubmitOutput,
    handler: async (input, ctx) => {
      const { invoice, approver } = await submitDraftInvoice(
        input, ctx.db, ctx.acting_for.sub, invoiceNotificationStaging,
      );
      return { invoice, approver: { id: approver.id, name: approver.name } };
    },
  });

  /** The invoice's page: the invoice, and whether its approver has been told (`NTF-08a`). */
  const readInvoice = registry.define({
    name: "read_invoice",
    title: "Read an invoice",
    summary: "Read one invoice and whether its approver has been told.",
    // The notice's status is a nested call, which checks its own scope: a caller holds both.
    required_scope: SCOPES.INVOICE_READ,
    visibility: INVOICE_VISIBILITY,
    side_effects: ["read"],
    audit_action: "billing.read_invoice",
    data_class: "confidential",
    resource_type: RESOURCE_TYPES.invoice,
    resource_id_path: "invoice_id",
    surfaces: ["rest", "mcp", "ui", "job", "cli"],
    rest: { method: "GET", path: "/v1/invoices/{invoice_id}", success: 200 },
    failure_states: [{ code: "not_found", status: 404, when: "no invoice carries that id, or the caller is not one of its members" }],
    input: ReadInput,
    output: ReadOutput,
    handler: async (input, ctx) => {
      const invoice = await invoiceTransaction(ctx.db).find(input.invoice_id);
      if (invoice === undefined) throw new NotFound("billing.invoice", input.invoice_id);
      // Through the notifications domain's capability, never its table (`NTF-08a`).
      const { notifications } = await ctx.invoke(readNotificationStatus, {
        record_type: RESOURCE_TYPES.invoice,
        record_id: invoice.id,
      });
      const notice = notifications.filter((row) => row.kind === invoiceAwaitsApproval.name).at(-1);
      return {
        invoice,
        approval_notice: notice === undefined
          ? null
          : { status: notice.status, staged_at: notice.staged_at, outcome_at: notice.outcome_at },
      };
    },
  });

  return { approveInvoice, requestSummary, readNotificationStatus, submitInvoice, readInvoice };
}

