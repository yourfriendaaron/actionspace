/**
 * A PDF attached to an invoice (`DATA-23`, `SEC-23`, `SEC-29`): the invoice
 * file kind and the capabilities that reserve a file, confirm it, record its
 * scan verdict, issue a download link to it, list an invoice's files, and
 * remove one (a soft delete, `DATA-20`).
 *
 * A file is seen by whoever sees its invoice: every capability here names
 * the invoice's visibility (`CAP-19`), and the files table's row-level
 * security is the second check (`DATA-21`). The two capabilities that issue a
 * presigned link are on `rest` and `ui` alone (`CAP-15`(a)); no link reaches
 * an audit row, a log line, a table or `mcp` (`SEC-29`). The filename and the
 * object key are record content: the row holds them, and nothing here logs
 * them (`OBS-09`, `AUD-16`).
 */
import { z } from "zod";
import {
  Conflict,
  DomainError,
  InternalError,
  NotFound,
  SNIFF_BYTES,
  compoundDirectoryInHead,
  compoundDirectoryRange,
  defineFileKind,
  judgeContentType,
  listInput,
  listOutput,
  newObjectKey,
  pageResult,
  pageWindow,
} from "../../index.js";
import type {
  FileKind,
  InvocationContext,
  LogEventCatalog,
  Logger,
  ObjectStore,
  RegisteredCapability,
  Registry,
  StorableContentType,
} from "../../index.js";
import { INVOICE_VISIBILITY, RESOURCE_TYPES, SCOPES, Ulid } from "./capability.js";
import type { FileRow, FileState, FileUnit, InvoiceFileRows } from "./persistence.js";
import { SCAN_DRAIN, SCAN_RESEND_AFTER_SECONDS, SCANNER, deleteObjectEffect, scanEffect } from "./scanning.js";

/** `DATA-23`: every object key of the domain starts `billing/`. */
export const FILES_DOMAIN = "billing";

/**
 * An invoice's file: a PDF of at most 10 MiB, held quarantined until the
 * scanner's verdict, and as confidential as the invoice.
 */
export const INVOICE_FILE: FileKind = defineFileKind({
  name: "invoice_file",
  resource_type: RESOURCE_TYPES.invoice,
  max_bytes: 10 * 1024 * 1024,
  content_types: ["application/pdf"],
  scan: { scanner: SCANNER },
  data_class: "confidential",
});

/** The app's own log events (`OBS-02`): the file's id alone, never its key or filename (`OBS-09`). */
export const INVOICE_LOG_EVENTS = {
  // The scanner found malware in a colleague's upload: the object is deleted and the row kept blocked.
  invoice_file_blocked: { level: "warn", fields: ["file_id"] },
  // The scanner did not take a file after its confirm committed; the drain sends it again.
  invoice_file_scan_deferred: { level: "warn", fields: ["file_id", "error_class"] },
} as const satisfies LogEventCatalog;

/** The states a list shows: a file that was confirmed. A reservation still uploading, and a refused upload, are not on the invoice. */
export const LISTED_STATES: readonly FileState[] = ["quarantined", "ready", "blocked", "missing"];

export interface InvoiceFilePorts {
  /** The app's one bucket (`DATA-23`). */
  store: ObjectStore;
  /** The billing domain's files table. */
  files: InvoiceFileRows;
  /** Where a blocked file is reported. */
  logger: Logger;
}

const FileId = z.string().length(40).regex(/^fil_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
/** `SEC-23`: bounded, and holding no character a table or a header refuses. */
const Filename = z
  .string()
  .min(1)
  .max(255)
  .refine((name) => !/[\u0000-\u001f\u007f]/.test(name), "A filename holds no control character.");

/** A file as every capability here returns it: what the invoice's people see, never its key. */
const File = z.object({
  id: z.string(),
  invoice_id: z.string(),
  name: z.string(),
  content_type: z.string(),
  byte_size: z.number().int().positive(),
  state: z.enum(["reserved", "quarantined", "ready", "rejected", "blocked", "missing"]),
});

function shown(row: FileRow): z.infer<typeof File> {
  return {
    id: row.id,
    invoice_id: row.governing_resource_id,
    name: row.filename,
    content_type: row.sniffed_content_type ?? row.declared_content_type,
    byte_size: row.byte_size,
    state: row.state,
  };
}

const InvoiceFile = z.strictObject({ invoice_id: Ulid, file_id: FileId });
const FileOutput = z.object({ file: File });

/** The audit row's entry naming the file a capability acted on. */
export const FILE_ID_KEY = "billing.file_id";

const NOT_FOUND_WHEN = "no file with that id is on that invoice, or the caller is not one of the invoice's members";
const NOT_UPLOADED = {
  code: "billing.file_not_uploaded",
  status: 409,
  when: "nothing has been uploaded to the file's upload link yet",
} as const;

const RESERVED_ELSEWHERE = { none: true, reason: "a stored file moves through its states once each; a repeat finds it moved and changes nothing" } as const;

/** What a scanning service reads: no relationship to any invoice, and the bypass for the files table (`AUTHZ-13`). */
const SERVICE_VISIBILITY = {
  none: true,
  reason: "a service identity holding the visibility bypass runs it for files under every invoice; it returns only a file's id, name, type, size and state",
  reattest_by: "2027-10-01",
} as const;

export interface InvoiceFileCapabilities {
  reserveFile: RegisteredCapability;
  confirmFile: RegisteredCapability;
  rejectFile: RegisteredCapability;
  issueFileLink: RegisteredCapability;
  listFiles: RegisteredCapability;
  deleteFile: RegisteredCapability;
  /** Absent where the kind declares no scan. */
  recordScan?: RegisteredCapability;
  /** Absent where the kind declares no scan. */
  resendScans?: RegisteredCapability;
}

/** The outcome of reading an uploaded object against its row (`SEC-23`). */
type Inspection =
  | { readonly kind: "missing" }
  | { readonly kind: "size" }
  | { readonly kind: "type"; readonly sniffed: string | null }
  | { readonly kind: "admitted"; readonly type: StorableContentType };

export function defineInvoiceFileCapabilities(
  registry: Registry,
  ports: InvoiceFilePorts,
  kind: FileKind = INVOICE_FILE,
): InvoiceFileCapabilities {
  const scans = "scanner" in kind.scan;
  const types = kind.content_types as readonly [StorableContentType, ...StorableContentType[]];
  const unit = (ctx: InvocationContext): FileUnit => ({ handle: ctx.db });

  /** The file, on the invoice named. One on another invoice is not found, as one the caller cannot see is. */
  const owned = async (ctx: InvocationContext, input: { invoice_id: string; file_id: string }): Promise<FileRow> => {
    noteFile(ctx, input.file_id);
    const row = await ports.files.get(unit(ctx), input.file_id);
    if (row === undefined || row.governing_resource_type !== kind.resource_type || row.governing_resource_id !== input.invoice_id) {
      throw new NotFound(RESOURCE_TYPES.file, input.file_id);
    }
    return row;
  };

  /**
   * `AUD-06e`: a row's subject is the invoice (`CAP-26a` holds it to the
   * visibility's id), so the file it acted on rides beside it, as an id.
   */
  const noteFile = (ctx: InvocationContext, fileId: string): void => ctx.auditExtra(FILE_ID_KEY, fileId);

  /** The object's size against the declared one, then its first bytes against the allowlist and the declared type. */
  const inspect = async (row: FileRow): Promise<Inspection> => {
    const head = await ports.store.head(row.object_key);
    if (head === null) return { kind: "missing" };
    if (head.size !== row.byte_size) return { kind: "size" };
    const bytes = await ports.store.readRange(row.object_key, { offset: 0, length: SNIFF_BYTES });
    if (bytes === null) return { kind: "missing" };
    // A legacy Office file names its type in its directory, which may lie past the head.
    const range = compoundDirectoryRange(bytes);
    const directory = range === undefined || compoundDirectoryInHead(bytes, range) ? null : await ports.store.readRange(row.object_key, range);
    const verdict = judgeContentType(bytes, row.declared_content_type, kind.content_types, directory === null ? {} : { directory });
    return verdict.admitted ? { kind: "admitted", type: verdict.type } : { kind: "type", sniffed: verdict.sniffed ?? null };
  };

  const notUploaded = (): DomainError =>
    new DomainError({
      code: NOT_UPLOADED.code,
      status: NOT_UPLOADED.status,
      detail: "Nothing has been uploaded for this file yet. Send it to its upload link, then confirm it.",
    });

  const ReserveInput = z.strictObject({
    invoice_id: Ulid,
    filename: Filename,
    content_type: z.enum(types),
    byte_size: z.number().int().min(1).max(kind.max_bytes),
  });
  const ReserveOutput = z.object({
    file: File,
    /** `SEC-29`: one `PUT` of exactly this length and type, until `expires_at`. */
    upload: z.object({
      method: z.literal("PUT"),
      url: z.string(),
      expires_at: z.string().datetime(),
      headers: z.record(z.string(), z.string()),
    }),
  });

  /**
   * No idempotency key: a stored response would hold the upload link in a
   * table (`SEC-29`). A repeated reserve leaves a second reservation, which
   * the prune removes once its window passes.
   */
  const reserveFile = registry.define({
    name: "reserve_invoice_file",
    title: "Reserve a file on an invoice",
    summary:
      "Reserve a PDF on an invoice and get the link to upload it to. Send the file to the link with the headers given, then confirm it.",
    required_scope: SCOPES.FILE_ATTACH,
    visibility: INVOICE_VISIBILITY,
    side_effects: ["write"],
    data_class: kind.data_class,
    resource_type: RESOURCE_TYPES.invoice,
    resource_id_path: "invoice_id",
    concurrency: { none: true, reason: "a reserve adds a new file to the invoice; it changes neither the invoice nor another file" },
    file_kind: kind,
    presigned_link: "upload",
    // CAP-15(a): an upload link is a bearer credential; it is never offered to a job, the CLI or an agent.
    surfaces: ["rest", "ui"],
    rest: { method: "POST", path: "/v1/invoices/{invoice_id}/files", success: 201 },
    failure_states: [{ code: "not_found", status: 404, when: "no invoice carries that id, or the caller is not one of its members" }],
    input: ReserveInput,
    output: ReserveOutput,
    handler: async (input, ctx) => {
      const row = await ports.files.reserve(unit(ctx), {
        id: `fil_${globalThis.crypto.randomUUID()}`,
        governing: { type: kind.resource_type, id: input.invoice_id },
        object_key: newObjectKey(FILES_DOMAIN),
        declared_content_type: input.content_type,
        byte_size: input.byte_size,
        filename: input.filename,
        data_class: kind.data_class,
      });
      noteFile(ctx, row.id);
      const link = await ports.store.presignPut({
        key: row.object_key,
        content_length: row.byte_size,
        content_type: row.declared_content_type,
      });
      return {
        file: shown(row),
        upload: { method: "PUT" as const, url: link.url, expires_at: link.expires_at.toISOString(), headers: { ...link.headers } },
      };
    },
  });

  /**
   * Checks an upload that does not match its reservation and refuses it on a
   * unit of its own, so the refusal stays when the confirm that found it
   * fails. It refuses nothing that matches, so a caller can only reject an
   * upload confirm would reject.
   */
  const rejectFile = registry.define({
    name: "reject_invoice_file",
    title: "Reject a mismatched upload",
    summary:
      "Reject an uploaded file whose size or content does not match what was reserved, and delete what was uploaded. A file that matches is confirmed instead.",
    required_scope: SCOPES.FILE_ATTACH,
    visibility: INVOICE_VISIBILITY,
    side_effects: ["write", "external"],
    data_class: kind.data_class,
    resource_type: RESOURCE_TYPES.invoice,
    resource_id_path: "invoice_id",
    file_kind: kind,
    concurrency: RESERVED_ELSEWHERE,
    failure_states: [
      { code: "not_found", status: 404, when: NOT_FOUND_WHEN },
      NOT_UPLOADED,
      { code: "billing.file_matches", status: 409, when: "the upload matches its reservation, so it is confirmed, not rejected" },
      { code: "conflict", status: 409, when: "the file is past its reservation" },
    ],
    input: InvoiceFile,
    output: FileOutput,
    handler: async (input, ctx) => {
      const row = await owned(ctx, input);
      if (row.state === "rejected") return { file: shown(row) };
      if (row.state !== "reserved") throw new Conflict("file_not_reserved", "The file is past its reservation, so there is nothing to reject.");
      const found = await inspect(row);
      if (found.kind === "missing") throw notUploaded();
      if (found.kind === "admitted") {
        throw new DomainError({ code: "billing.file_matches", status: 409, detail: "The upload matches its reservation. Confirm it instead." });
      }
      const rejected = await ports.files.confirm(unit(ctx), row.id, {
        state: "rejected",
        sniffed_content_type: found.kind === "type" ? found.sniffed : null,
      });
      if (rejected === undefined) throw new Conflict("file_changed", "The file changed while it was being checked. Try again.");
      // DATA-14: the object goes after this unit commits.
      await ctx.dispatch(deleteObjectEffect(row.id, row.object_key));
      return { file: shown(rejected) };
    },
  });

  const confirmFile = registry.define({
    name: "confirm_invoice_file",
    title: "Confirm an uploaded file",
    summary: scans
      ? "Confirm a file once it is uploaded: its size and content are checked against what was reserved, and it is scanned before anyone can download it."
      : "Confirm a file once it is uploaded: its size and content are checked against what was reserved, and it is ready to download.",
    required_scope: SCOPES.FILE_ATTACH,
    visibility: INVOICE_VISIBILITY,
    // `external`: it sets the scanner's call in motion (`CAP-08`).
    side_effects: scans ? ["write", "external"] : ["write"],
    data_class: kind.data_class,
    resource_type: RESOURCE_TYPES.invoice,
    resource_id_path: "invoice_id",
    file_kind: kind,
    concurrency: RESERVED_ELSEWHERE,
    rest: { method: "POST", path: "/v1/files/{file_id}/confirmation" },
    failure_states: [
      { code: "not_found", status: 404, when: NOT_FOUND_WHEN },
      NOT_UPLOADED,
      { code: "payload_too_large", status: 413, when: "the upload is not the size that was reserved; the file is rejected and the upload deleted" },
      {
        code: "unsupported_media_type",
        status: 415,
        when: `the upload's content is not ${kind.content_types.join(" or ")}, or not the type that was reserved; the file is rejected and the upload deleted`,
      },
      { code: "conflict", status: 409, when: "the file changed while it was being confirmed, or moved past its reservation while it was being rejected" },
    ],
    input: InvoiceFile,
    output: FileOutput,
    handler: async (input, ctx) => {
      const row = await owned(ctx, input);
      // A repeat, or a confirm that lost to another, finds the file moved on.
      if (row.state !== "reserved") return { file: shown(row) };
      const found = await inspect(row);
      if (found.kind === "missing") throw notUploaded();
      if (found.kind !== "admitted") {
        await ctx.invoke(rejectFile, input);
        throw found.kind === "size"
          ? new DomainError({
              code: "payload_too_large",
              detail: "The upload is not the size that was reserved, so it was refused and deleted. Reserve the file again with its real size.",
            })
          : new DomainError({
              code: "unsupported_media_type",
              detail: `The upload is not a ${kind.content_types.join(" or ")} file, or not the type that was reserved, so it was refused and deleted.`,
            });
      }
      const confirmed = await ports.files.confirm(unit(ctx), row.id, { state: scans ? "quarantined" : "ready", sniffed_content_type: found.type });
      if (confirmed === undefined) throw new Conflict("file_changed", "The file changed while it was being confirmed. Confirm it again.");
      // DATA-14: the scan is sent after this unit commits; the drain sends it again if that send fails.
      if (scans) await ctx.dispatch(scanEffect(row.id));
      return { file: shown(confirmed) };
    },
  });

  const LinkOutput = z.object({
    /** `SEC-29`: one `GET` of this file, as an attachment of its sniffed type, until `expires_at`. */
    link: z.object({ method: z.literal("GET"), url: z.string(), expires_at: z.string().datetime() }),
  });

  /** The link is never stored: no idempotency key, and the issue alone is audited. The download itself is invisible to the app. */
  const issueFileLink = registry.define({
    name: "issue_invoice_file_link",
    title: "Get a download link to a file",
    summary: "Get a link that downloads one ready file on an invoice, under its own name. The link works for five minutes.",
    required_scope: SCOPES.FILE_READ,
    visibility: INVOICE_VISIBILITY,
    side_effects: ["read"],
    data_class: kind.data_class,
    resource_type: RESOURCE_TYPES.invoice,
    resource_id_path: "invoice_id",
    file_kind: kind,
    presigned_link: "download",
    // CAP-15(a): a download link is a bearer credential; it is never offered to a job, the CLI or an agent.
    surfaces: ["rest", "ui"],
    rest: { method: "POST", path: "/v1/files/{file_id}/link" },
    failure_states: [
      { code: "not_found", status: 404, when: NOT_FOUND_WHEN },
      {
        code: "billing.file_not_ready",
        status: 409,
        when: "the file is not ready to download: still uploading, being scanned, refused, blocked as malware, or missing from the store",
      },
    ],
    input: InvoiceFile,
    output: LinkOutput,
    handler: async (input, ctx) => {
      const ready = await ports.files.forLink(unit(ctx), input.file_id);
      if (
        ready === undefined ||
        ready.governing_resource_type !== kind.resource_type ||
        ready.governing_resource_id !== input.invoice_id
      ) {
        const row = await owned(ctx, input);
        throw new DomainError({
          code: "billing.file_not_ready",
          status: 409,
          detail: `The file is not ready to download: it is ${row.state}.`,
        });
      }
      noteFile(ctx, input.file_id);
      if (ready.sniffed_content_type === null) throw new InternalError("A ready file carries no sniffed type.");
      const link = await ports.store.presignGet({
        key: ready.object_key,
        filename: ready.filename,
        content_type: ready.sniffed_content_type,
      });
      return { link: { method: "GET" as const, url: link.url, expires_at: link.expires_at.toISOString() } };
    },
  });

  const ListInput = listInput({ filters: { invoice_id: Ulid } });
  const ListOutput = listOutput(File);

  /** On every surface: a list carries no link (`SEC-29`), so an agent sees the files and points a person to the invoice. */
  const listFiles = registry.define({
    name: "list_invoice_files",
    title: "List an invoice's files",
    summary: "List the files on an invoice with their names, types, sizes and states. A file is downloadable once its state is ready.",
    required_scope: SCOPES.FILE_READ,
    visibility: INVOICE_VISIBILITY,
    side_effects: ["read"],
    data_class: kind.data_class,
    resource_type: RESOURCE_TYPES.invoice,
    resource_id_path: "invoice_id",
    file_kind: kind,
    rest: { method: "GET", path: "/v1/invoices/{invoice_id}/files" },
    failure_states: [{ code: "not_found", status: 404, when: "no invoice carries that id, or the caller is not one of its members" }],
    input: ListInput,
    output: ListOutput,
    handler: async (input, ctx) => {
      const found = await ports.files.list(
        unit(ctx),
        { type: kind.resource_type, id: input.invoice_id },
        { states: LISTED_STATES, ...pageWindow(input) },
      );
      return pageResult(input, found.rows.map(shown), found.total);
    },
  });

  const DeleteOutput = z.object({ removed: z.object({ file_id: z.string() }) });

  /**
   * The soft delete (`DATA-20`): the row's `deleted_at` stops every link
   * issue and drops the file from the list at once. The object stays until
   * the prune removes it with the row, `SOFT_DELETED_FILE_RETENTION_SECONDS`
   * later. Erasing the invoice removes both at once instead.
   */
  const deleteFile = registry.define({
    name: "delete_invoice_file",
    title: "Remove a file from an invoice",
    summary:
      "Remove a file from an invoice. From then on nobody can list it or get a download link to it, and its stored copy is deleted for good after 30 days.",
    required_scope: SCOPES.FILE_DELETE,
    visibility: INVOICE_VISIBILITY,
    side_effects: ["write"],
    data_class: kind.data_class,
    resource_type: RESOURCE_TYPES.invoice,
    resource_id_path: "invoice_id",
    file_kind: kind,
    concurrency: { none: true, reason: "a removal takes the file whatever state it holds; a repeat finds it gone" },
    rest: { method: "DELETE", path: "/v1/files/{file_id}" },
    failure_states: [{ code: "not_found", status: 404, when: NOT_FOUND_WHEN }],
    input: InvoiceFile,
    output: DeleteOutput,
    handler: async (input, ctx) => {
      const row = await owned(ctx, input);
      // Zero only where a concurrent removal won: the file is gone either way.
      await ports.files.softDelete(unit(ctx), { id: row.id });
      return { removed: { file_id: row.id } };
    },
  });

  const defined: InvoiceFileCapabilities = {
    reserveFile: reserveFile as unknown as RegisteredCapability,
    confirmFile: confirmFile as unknown as RegisteredCapability,
    rejectFile: rejectFile as unknown as RegisteredCapability,
    issueFileLink: issueFileLink as unknown as RegisteredCapability,
    listFiles: listFiles as unknown as RegisteredCapability,
    deleteFile: deleteFile as unknown as RegisteredCapability,
  };
  if (!scans) return defined;

  const ScanInput = z.strictObject({ file_id: FileId, verdict: z.enum(["clean", "infected"]) });

  /**
   * The scanner's verdict, as its service identity records it. A real
   * scanner's verdict arrives through an ingest surface (`SEC-26`) that
   * invokes this. Off `mcp` (`CAP-15`(a)): a verdict is what admits a file.
   */
  const recordScan = registry.define({
    name: "record_invoice_file_scan",
    title: "Record a file's scan verdict",
    summary: "Record the scanner's verdict on a file being scanned: a clean file becomes ready, an infected one is blocked and its upload deleted.",
    required_scope: SCOPES.FILE_SCAN,
    visibility: SERVICE_VISIBILITY,
    side_effects: ["write", "external"],
    data_class: kind.data_class,
    resource_type: RESOURCE_TYPES.file,
    resource_id_path: "file_id",
    file_kind: kind,
    concurrency: RESERVED_ELSEWHERE,
    surfaces: ["job", "cli"],
    // One scanner identity records every file's verdict, so its bucket is sized to the drain's batch, not one person's pace (CAP-17).
    rate_limit: { per_principal: "600/minute" },
    failure_states: [
      { code: "not_found", status: 404, when: "no file carries that id" },
      { code: "conflict", status: 409, when: "the file is not being scanned, or already carries the other verdict" },
    ],
    input: ScanInput,
    output: FileOutput,
    handler: async (input, ctx) => {
      const tx = unit(ctx);
      const row = await ports.files.get(tx, input.file_id);
      if (row === undefined || row.governing_resource_type !== kind.resource_type) throw new NotFound(RESOURCE_TYPES.file, input.file_id);
      const outcome = input.verdict === "clean" ? "ready" : "blocked";
      ctx.auditExtra("billing.scan_verdict", input.verdict);
      if (row.state === outcome) return { file: shown(row) };
      if (row.state !== "quarantined") throw new Conflict("file_not_quarantined", `The file is not being scanned: it is ${row.state}.`);
      const marked = await ports.files.mark(tx, row.id, outcome);
      if (marked === undefined) throw new Conflict("file_changed", "The file changed while its verdict was recorded. Record it again.");
      if (outcome === "blocked") {
        // DATA-14: the object goes after this unit commits; the row stays, blocked, so no link is ever issued.
        await ctx.dispatch(deleteObjectEffect(row.id, row.object_key));
        // Logged with the unit still open: a commit that then fails leaves a line for a block that did not
        // hold, which the next verdict for the file, still quarantined, records again.
        ports.logger.internal("invoice_file_blocked", { file_id: row.id });
      }
      return { file: shown(marked) };
    },
  });

  const ResendOutput = z.object({ resent: z.number().int().min(0) });

  /** The drain's one capability (`ARCH-23`): the scans of files left quarantined past the hold, sent again. */
  const resendScans = registry.define({
    name: SCAN_DRAIN.capability,
    title: "Send unfinished scans again",
    summary: "Send every file that has waited too long for its scan to the scanner again, under the key its first send used.",
    required_scope: SCOPES.SCAN_RESEND,
    visibility: SERVICE_VISIBILITY,
    side_effects: ["write", "external"],
    data_class: kind.data_class,
    resource_type: RESOURCE_TYPES.file,
    file_kind: kind,
    concurrency: { none: true, reason: "it changes no file: it stages each waiting file's scan again under that scan's own key" },
    // CAP-15 (b): the drain's own send runs as a scheduled job or an operator's command only.
    surfaces: ["job", "cli"],
    input: z.strictObject({}),
    output: ResendOutput,
    handler: async (_input, ctx) => {
      const waiting = await ports.files.quarantined(unit(ctx), {
        older_than_seconds: SCAN_RESEND_AFTER_SECONDS,
        limit: SCAN_DRAIN.batch,
      });
      for (const row of waiting) await ctx.dispatch(scanEffect(row.id));
      return { resent: waiting.length };
    },
  });

  return {
    ...defined,
    recordScan: recordScan as unknown as RegisteredCapability,
    resendScans: resendScans as unknown as RegisteredCapability,
  };
}
