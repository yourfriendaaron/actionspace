/**
 * Every method uses the pipeline's one transaction (DATA-14); approveIfVersion
 * compares, increments and records in one statement (CAP-22), and queueSummary
 * keeps one pending request per invoice, so a repeat queues nothing new.
 */
import { InternalError, recordNotificationStaged } from "../../index.js";
import type {
  Logger,
  NotificationOrigin,
  NotificationStagingPort,
  ObjectStore,
  QualifiedResourceType,
} from "../../index.js";

interface InvoiceBase {
  id: string;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface ApprovedInvoice extends InvoiceBase {
  state: "approved";
  approved_by: string;
  approved_at: string;
  approved_from_version: number;
}

/** Who submitted, to which recorded approver, from which version: the retry identity of a submission. */
export interface Submission {
  submitted_by: string;
  approver_id: string;
  submitted_from_version: number;
}

export interface SubmittedInvoice extends InvoiceBase {
  state: "submitted";
  submission?: Submission;
}

export type Invoice =
  | (InvoiceBase & { state: "draft" })
  | SubmittedInvoice
  | ApprovedInvoice;

export interface InvoiceTransaction {
  find(id: string): Promise<Invoice | undefined>;
  approveIfVersion(args: {
    id: string;
    expected_version: number;
    approver_sub: string;
  }): Promise<ApprovedInvoice | undefined>;
  /** Stages the request the summary worker reads; the worker calls the model, not this unit. */
  queueSummary(args: { invoice_id: string; requested_by: string }): Promise<void>;
}

/** Narrow once at persistence, not by casting ctx.db in every capability. */
export function invoiceTransaction(handle: unknown): InvoiceTransaction {
  if (
    typeof handle !== "object" || handle === null ||
    !("find" in handle) || typeof handle.find !== "function" ||
    !("approveIfVersion" in handle) || typeof handle.approveIfVersion !== "function" ||
    !("queueSummary" in handle) || typeof handle.queueSummary !== "function"
  ) {
    throw new InternalError("The invoice transaction adapter is not configured.");
  }
  return handle as InvoiceTransaction;
}

/** A stored file's states (`DATA-23`), as the files table holds them. */
export type FileState = "reserved" | "quarantined" | "ready" | "rejected" | "blocked" | "missing";

/** One row of the billing domain's files table (`DATA-23`): the permission record of one object. */
export interface FileRow {
  id: string;
  governing_resource_type: string;
  governing_resource_id: string;
  object_key: string;
  declared_content_type: string;
  sniffed_content_type: string | null;
  byte_size: number;
  /** The sender's name for the file: record content, never logged or audited (`OBS-09`, `AUD-16`). */
  filename: string;
  state: FileState;
  data_class: string;
  created_at: Date;
  updated_at: Date;
}

/** What a capability hands the files table: the unit's handle, `ctx.db`. */
export interface FileUnit {
  handle: unknown;
}

/**
 * The billing domain's files table, bound at the composition root:
 * `createPgStoredFiles({ domain: "billing", ... })` of
 * `@yourfriendaaron/runtime-pg` is one. Every call runs on the capability's
 * own unit (`DATA-14`), so a row and its audit row commit together.
 */
export interface InvoiceFileRows {
  reserve(
    tx: FileUnit,
    input: {
      id: string;
      governing: { type: string; id: string };
      object_key: string;
      declared_content_type: string;
      byte_size: number;
      filename: string;
      data_class: "public" | "internal" | "confidential" | "restricted";
    },
  ): Promise<FileRow>;
  confirm(
    tx: FileUnit,
    id: string,
    input: { state: "quarantined" | "ready" | "rejected"; sniffed_content_type: string | null },
  ): Promise<FileRow | undefined>;
  mark(tx: FileUnit, id: string, verdict: "ready" | "blocked"): Promise<FileRow | undefined>;
  get(tx: FileUnit, id: string): Promise<FileRow | undefined>;
  forLink(tx: FileUnit, id: string): Promise<FileRow | undefined>;
  list(
    tx: FileUnit,
    governing: { type: string; id: string },
    options: { states: readonly FileState[]; limit: number; offset: number },
  ): Promise<{ rows: FileRow[]; total: number }>;
  quarantined(tx: FileUnit, options: { older_than_seconds: number; limit: number }): Promise<FileRow[]>;
  /** Stamps `deleted_at` (`DATA-20`), which stops every link issue at once; answers the rows newly deleted. */
  softDelete(tx: FileUnit, target: FileTarget): Promise<number>;
  /** Hard-deletes the rows and their search entries on the unit; answers the keys whose objects go after it commits (`DATA-14`). */
  erase(tx: FileUnit, target: FileTarget): Promise<{ erased: number; object_keys: string[] }>;
  /** One run of the domain's prune (`DATA-23`), under the visibility bypass; it deletes no object itself. */
  prune(tx: FileUnit, options: FilesPruneRun): Promise<FilesPruneOutcome>;
}

/** One file by its id, or every file of one governing record. */
export type FileTarget = { id: string } | { governing: { type: string; id: string } };

/** What one prune run is given. */
export interface FilesPruneRun {
  /** Listed under the domain's prefix; the prune deletes nothing itself. */
  store: ObjectStore;
  /** Where a vanished object is reported, at error level, by the file's id. */
  logger: Logger;
  /** How long a soft-deleted row is kept before the prune removes it and its object. */
  soft_deleted_retention_seconds: number;
  /** `DATA-23`'s reserve window: a reservation older than this is removed, and an object with no row older than this is an orphan. */
  reserve_window_seconds: number;
  /** Rows one run removes at most, of each kind. */
  max_rows: number;
}

/** What one prune run did: the counts, the ids of the rows it marked `missing`, and the objects to delete once its unit commits. */
export interface FilesPruneOutcome {
  expired: number;
  retention_ended: number;
  orphaned: number;
  missing: string[];
  object_keys: string[];
}

/**
 * The invoice's own table, as the declared erasure path reaches it
 * (`DATA-20`). `pgInvoiceRecords` is the PostgreSQL implementation the
 * example ships; the unit tests bind an in-memory one.
 */
export interface InvoiceRecords {
  /** Hard-deletes the invoice and its members on the unit; false where no invoice the caller sees has the id. */
  erase(tx: FileUnit, invoiceId: string): Promise<boolean>;
}

/**
 * One statement, so the members go with the invoice: its snapshot still holds
 * the members the invoices' row-level security reads, and the foreign key is
 * checked once the statement ends, when neither row is left.
 */
const ERASE_INVOICE = `WITH erased AS (DELETE FROM billing.invoices WHERE id = $1 RETURNING id),
     members AS (DELETE FROM billing.invoice_members WHERE invoice_id IN (SELECT id FROM erased) RETURNING invoice_id)
SELECT id FROM erased`;

interface Sql {
  query(text: string, values?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

/** The invoice's erasure on a unit whose handle is a PostgreSQL client, as `createPgDomainHandles` gives one. */
export const pgInvoiceRecords: InvoiceRecords = {
  async erase(tx, invoiceId) {
    const handle = tx.handle;
    if (typeof handle !== "object" || handle === null || !("query" in handle) || typeof handle.query !== "function") {
      throw new InternalError("The unit of work carries no PostgreSQL handle.");
    }
    const found = await (handle as Sql).query(ERASE_INVOICE, [invoiceId]);
    return found.rows.length > 0;
  },
};

/** An approver the app recorded: the recipient is the `sub` on this row, never input (`NTF-01`, `SEC-21a`). */
export interface RecordedApprover {
  id: string;
  sub: string;
  /** A label for the submitter's screen, never an id (`DSN-07`). */
  name: string;
}

/** One notification row as the staging port writes it on the business unit (`NTF-03`). */
export interface NotificationInsert {
  kind: string;
  /** The row's `expires_at` is the insert's time plus this. */
  ttl_seconds: number;
  recipient_sub: string;
  record: { type: QualifiedResourceType; id: string };
  parameters: unknown;
  idempotency_key: string;
  origin: NotificationOrigin;
}

/**
 * What `submit_invoice` needs of the billing unit. `insertNotification`
 * writes into the notifications domain's table as billing's runtime role,
 * which may insert there and read nothing (`DATA-05a`); a repeat
 * (kind, idempotency key) inserts nothing.
 */
export interface SubmissionTransaction {
  find(id: string): Promise<Invoice | undefined>;
  findApprover(id: string): Promise<RecordedApprover | undefined>;
  /** The name on the app's user record (`IDN-08`), if it holds one. */
  personName(sub: string): Promise<string | undefined>;
  /** Moves a draft at `expected_version` to submitted in one statement; nothing when the row moved. */
  submitIfVersion(args: {
    id: string;
    expected_version: number;
    submitted_by: string;
    approver_id: string;
  }): Promise<SubmittedInvoice | undefined>;
  insertNotification(row: NotificationInsert): Promise<void>;
}

export function submissionTransaction(handle: unknown): SubmissionTransaction {
  if (
    typeof handle !== "object" || handle === null ||
    !("find" in handle) || typeof handle.find !== "function" ||
    !("findApprover" in handle) || typeof handle.findApprover !== "function" ||
    !("personName" in handle) || typeof handle.personName !== "function" ||
    !("submitIfVersion" in handle) || typeof handle.submitIfVersion !== "function" ||
    !("insertNotification" in handle) || typeof handle.insertNotification !== "function"
  ) {
    throw new InternalError("The invoice submission adapter is not configured.");
  }
  return handle as SubmissionTransaction;
}

/**
 * `NTF-03`. The example's `NotificationStagingPort`: it reports the staging,
 * parses the parameters against the kind, and writes one row on the
 * handler's unit. An app over PostgreSQL binds `createPgNotificationStaging`
 * of `@yourfriendaaron/runtime-pg` instead. No provider is called here.
 */
export const invoiceNotificationStaging: NotificationStagingPort = {
  async stage(tx, notification) {
    const origin = recordNotificationStaged(tx, notification.kind);
    const parameters: unknown = notification.kind.parameters.parse(notification.parameters);
    await submissionTransaction(tx.handle).insertNotification({
      kind: notification.kind.name,
      ttl_seconds: notification.kind.ttl_seconds,
      recipient_sub: notification.recipient_sub,
      record: { type: notification.record.type, id: notification.record.id },
      parameters,
      idempotency_key: notification.idempotency_key,
      origin,
    });
  },
};

/** One notification of a subject record, as the staging domain may see it: no parameters, no origin. */
export interface NotificationStatusRow {
  kind: string;
  status: "pending" | "sent" | "indeterminate" | "quarantined" | "suppressed" | "undeliverable" | "expired" | "failed" | "held";
  staged_at: string;
  outcome_at: string | null;
}

/**
 * The notifications domain's read of a record's notifications, on that
 * domain's own unit (`NTF-08a`). An app over PostgreSQL binds
 * `createPgNotificationStatus` of `@yourfriendaaron/runtime-pg`.
 */
export interface NotificationStatusReader {
  /** Oldest first. */
  read(record: { type: string; id: string }): Promise<NotificationStatusRow[]>;
}

export function notificationStatusReader(handle: unknown): NotificationStatusReader {
  if (typeof handle !== "object" || handle === null || !("read" in handle) || typeof handle.read !== "function") {
    throw new InternalError("The notification status adapter is not configured.");
  }
  return handle as NotificationStatusReader;
}
