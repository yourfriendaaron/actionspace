/**
 * No transport, scope, audit, clock or global connection here. A retry's
 * identity is (invoice, version, approver), valid while approval is terminal.
 */
import { Conflict, DomainError, NotFound, fitNotificationLabel, resourceTypes } from "../../index.js";
import type { NotificationStagingPort } from "../../index.js";
import { SUBMITTER_NAME_MAX, invoiceAwaitsApproval } from "./notifications.js";
import { invoiceTransaction, submissionTransaction } from "./persistence.js";
import type { ApprovedInvoice, RecordedApprover, SubmittedInvoice } from "./persistence.js";

export interface ApprovalInput {
  invoice_id: string;
  expected_version: number;
}

export async function approveSubmittedInvoice(
  input: ApprovalInput,
  db: unknown,
  effectiveSub: string,
): Promise<ApprovedInvoice> {
  const invoices = invoiceTransaction(db);
  const current = await invoices.find(input.invoice_id);
  if (current === undefined) throw new NotFound("billing.invoice", input.invoice_id);

  // Before the version check, or an honest retry always conflicts (CAP-23).
  if (current.state === "approved") {
    if (
      current.approved_by === effectiveSub &&
      current.approved_from_version === input.expected_version
    ) return current;
    throw new Conflict("already_approved", "This invoice has a different approval.");
  }
  if (current.version !== input.expected_version) {
    throw new Conflict("version_mismatch", "The invoice changed; reload before approving.");
  }
  if (current.state !== "submitted") {
    throw new DomainError({
      code: "billing.invoice_not_submitted",
      status: 422,
      detail: "Submit the invoice before approving it.",
    });
  }

  const approved = await invoices.approveIfVersion({
    id: input.invoice_id,
    expected_version: input.expected_version,
    approver_sub: effectiveSub,
  });
  // The earlier read is not a lock; the conditional write refuses rather than overwrites.
  if (approved === undefined) {
    throw new Conflict("version_mismatch", "The invoice changed; reload before approving.");
  }
  return approved;
}

/** Queues the summary; the worker that drains the queue runs the app's model. */
export async function requestInvoiceSummary(
  input: { invoice_id: string },
  db: unknown,
  effectiveSub: string,
): Promise<{ invoice_id: string; state: "queued" }> {
  const invoices = invoiceTransaction(db);
  const current = await invoices.find(input.invoice_id);
  if (current === undefined) throw new NotFound("billing.invoice", input.invoice_id);
  await invoices.queueSummary({ invoice_id: current.id, requested_by: effectiveSub });
  return { invoice_id: current.id, state: "queued" };
}

export interface SubmissionInput {
  invoice_id: string;
  expected_version: number;
  approver_id: string;
}

/** The name the notice carries when the app's user record holds none. */
const UNNAMED_SUBMITTER = "a colleague";

/**
 * Submits a draft to one recorded approver and stages the notice that tells
 * them, on the same unit, so both commit or neither does (`NTF-03`). The
 * recipient is the recorded approver's `sub`; the input only picks which
 * recorded approver (`NTF-01`, `SEC-21a`). A retry's identity is (invoice,
 * version submitted from, submitter, approver); it stages nothing new.
 */
export async function submitDraftInvoice(
  input: SubmissionInput,
  db: unknown,
  effectiveSub: string,
  notifications: NotificationStagingPort,
): Promise<{ invoice: SubmittedInvoice; approver: RecordedApprover }> {
  const invoices = submissionTransaction(db);
  const current = await invoices.find(input.invoice_id);
  if (current === undefined) throw new NotFound("billing.invoice", input.invoice_id);

  // Before the version check, or an honest retry always conflicts (CAP-23).
  const prior = current.state === "submitted" ? current.submission : undefined;
  if (
    current.state === "submitted" && prior !== undefined &&
    prior.submitted_by === effectiveSub &&
    prior.approver_id === input.approver_id &&
    prior.submitted_from_version === input.expected_version
  ) {
    const approver = await invoices.findApprover(prior.approver_id);
    if (approver !== undefined) return { invoice: current, approver };
  }
  if (current.version !== input.expected_version) {
    throw new Conflict("version_mismatch", "The invoice changed; reload before submitting.");
  }
  if (current.state !== "draft") {
    throw new DomainError({
      code: "billing.invoice_not_draft",
      status: 422,
      detail: "Only a draft invoice can be submitted.",
    });
  }
  const approver = await invoices.findApprover(input.approver_id);
  if (approver === undefined) {
    throw new DomainError({
      code: "billing.approver_not_recorded",
      status: 422,
      detail: "Name one of the app's recorded approvers.",
    });
  }

  const submitted = await invoices.submitIfVersion({
    id: input.invoice_id,
    expected_version: input.expected_version,
    submitted_by: effectiveSub,
    approver_id: approver.id,
  });
  if (submitted === undefined) {
    throw new Conflict("version_mismatch", "The invoice changed; reload before submitting.");
  }
  await notifications.stage({ handle: db }, {
    kind: invoiceAwaitsApproval,
    recipient_sub: approver.sub,
    record: { type: resourceTypes("billing", "invoice").invoice, id: submitted.id },
    parameters: { submitter_name: fitNotificationLabel(await invoices.personName(effectiveSub), SUBMITTER_NAME_MAX, UNNAMED_SUBMITTER) },
    idempotency_key: `${submitted.id}:${String(input.expected_version)}`,
  });
  return { invoice: submitted, approver };
}
