/**
 * The invoice's stored files through the real pipeline, over the fake object
 * store and an in-memory files table that keeps each row as the runtime-pg
 * queries would. It proves the capabilities' decisions and what reaches an
 * audit row; the live file proves SQL, row-level security and the real store
 * (`test/live/invoice-approval.test.ts`).
 */
import { describe, expect, it } from "vitest";
import { UPLOAD_LINK_MAX_SECONDS, createInvoker, defineFileKind } from "../src/index.js";
import type { AuditEnvelope, CapabilityRuntimePorts, ExternalEffect, FileKind, InvocationMeta, RegisteredCapability } from "../src/index.js";
import { createFakeObjectStore } from "../src/testing.js";
import { createInvoiceApproval } from "../src/examples/invoice-approval/app.js";
import { RESOURCE_TYPES, SCOPES } from "../src/examples/invoice-approval/capability.js";
import { FILE_ID_KEY, INVOICE_FILE } from "../src/examples/invoice-approval/files.js";
import type { FileRow, FileTarget, FilesPruneOutcome, InvoiceFileRows } from "../src/examples/invoice-approval/persistence.js";
import { FILES_ERASED_KEY } from "../src/examples/invoice-approval/erasure.js";
import {
  ERASED_FILE_WINDOW_SECONDS,
  FILES_PRUNE,
  FILES_RESERVE_WINDOW_SECONDS,
  NONCURRENT_VERSION_EXPIRY_SECONDS,
  ORPHAN_RECOVERY_SECONDS,
} from "../src/examples/invoice-approval/jobs/prune-invoice-files.js";
import {
  OBJECT_STORE,
  SCAN_DRAIN,
  SCAN_RECOVERY_HORIZON_SECONDS,
  SCAN_RESEND_AFTER_SECONDS,
  SCANNER,
  sendInvoiceFileEffect,
} from "../src/examples/invoice-approval/scanning.js";
import { testContext, testPorts } from "./helpers.js";

const INVOICE = "01JC0000000000000000000001";
const OTHER_INVOICE = "01JC0000000000000000000002";
const PDF = new TextEncoder().encode("%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n");
const HTML = new TextEncoder().encode("<!doctype html><script>alert(1)</script>");
const FILENAME = "Q3 invoice from Acme.pdf";
const meta: InvocationMeta = { correlation_id: "cor_files", request_id: "req_files", surface: "rest" };

/** The files table as the runtime-pg queries keep it: each method moves a row only from the state it names. */
function memoryRows(): InvoiceFileRows & { rows: Map<string, FileRow>; deleted: Set<string>; pruned: FilesPruneOutcome } {
  const rows = new Map<string, FileRow>();
  const deleted = new Set<string>();
  const live = (id: string): FileRow | undefined => (deleted.has(id) ? undefined : rows.get(id));
  const targeted = (target: FileTarget): FileRow[] =>
    [...rows.values()].filter((row) => ("id" in target ? row.id === target.id : row.governing_resource_id === target.governing.id));
  /** What the next prune answers: a test sets it, as the table and the store would leave it. */
  const pruned: FilesPruneOutcome = { expired: 0, retention_ended: 0, orphaned: 0, missing: [], object_keys: [] };
  const move = (id: string, from: FileRow["state"], patch: Partial<FileRow>): FileRow | undefined => {
    const row = live(id);
    if (row === undefined || row.state !== from) return undefined;
    const next = { ...row, ...patch, updated_at: new Date() };
    rows.set(id, next);
    return { ...next };
  };
  return {
    rows,
    deleted,
    pruned,
    reserve: async (_tx, input) => {
      const row: FileRow = {
        id: input.id,
        governing_resource_type: input.governing.type,
        governing_resource_id: input.governing.id,
        object_key: input.object_key,
        declared_content_type: input.declared_content_type,
        sniffed_content_type: null,
        byte_size: input.byte_size,
        filename: input.filename,
        state: "reserved",
        data_class: input.data_class,
        created_at: new Date(),
        updated_at: new Date(),
      };
      rows.set(row.id, row);
      return { ...row };
    },
    confirm: async (_tx, id, input) => move(id, "reserved", { state: input.state, sniffed_content_type: input.sniffed_content_type }),
    mark: async (_tx, id, verdict) => move(id, "quarantined", { state: verdict }),
    get: async (_tx, id) => live(id),
    forLink: async (_tx, id) => (live(id)?.state === "ready" ? live(id) : undefined),
    list: async (_tx, governing, options) => {
      const found = [...rows.values()].filter(
        (row) => !deleted.has(row.id) && row.governing_resource_id === governing.id && options.states.includes(row.state),
      );
      return { rows: found.slice(options.offset, options.offset + options.limit), total: found.length };
    },
    quarantined: async (_tx, options) => [...rows.values()].filter((row) => row.state === "quarantined").slice(0, options.limit),
    softDelete: async (_tx, target) => {
      const marked = targeted(target).filter((row) => !deleted.has(row.id));
      for (const row of marked) deleted.add(row.id);
      return marked.length;
    },
    erase: async (_tx, target) => {
      const gone = targeted(target);
      for (const row of gone) rows.delete(row.id);
      return { erased: gone.length, object_keys: gone.map((row) => row.object_key) };
    },
    prune: async () => ({ ...pruned, missing: [...pruned.missing], object_keys: [...pruned.object_keys] }),
  };
}

function harness(kind: FileKind = INVOICE_FILE) {
  const store = createFakeObjectStore();
  const files = memoryRows();
  const logs: { event: string; fields: Record<string, unknown> }[] = [];
  const logger = { internal: (event: string, fields: Record<string, string | number | boolean>) => void logs.push({ event, fields }) };
  const invoices = new Set([INVOICE, OTHER_INVOICE]);
  const app = createInvoiceApproval({ store, files, logger, kind, invoices: { erase: async (_tx, id) => invoices.delete(id) } });
  const scanned: string[] = [];
  const sent: ExternalEffect[] = [];
  const { ports } = testPorts({ app: "billing" });
  ports.logger = logger;
  ports.relations = { isRelated: async ({ id, subjectSub }) => subjectSub === "usr_alice" && id === INVOICE };
  ports.visibilitySession = { begin: async () => undefined };
  ports.effects = {
    stage: async () => undefined,
    send: async (effect) => {
      sent.push(effect);
      await sendInvoiceFileEffect(effect, { store, logger, scanner: { submit: async ({ file_id }) => void scanned.push(file_id) } });
    },
    record: async () => undefined,
  };
  const audit: AuditEnvelope[] = [];
  ports.outbox = { stage: async ({ envelope }) => void audit.push(envelope) };
  const invoke = createInvoker(ports as CapabilityRuntimePorts, { registry: app.registry });
  const as = (scopes: readonly string[], sub = "usr_alice") =>
    testContext({ scopes: [...scopes], principal: { sub, type: "user" }, acting_for: { sub, type: "user" } });
  // Through the first surface the capability offers, as that surface's adapter would (`CAP-15`).
  const call = (cap: RegisteredCapability | undefined, input: unknown, scopes: readonly string[], sub?: string) =>
    invoke(cap as RegisteredCapability, input, as(scopes, sub), {
      ...meta,
      surface: cap?.surfaces[0] ?? meta.surface,
    }) as Promise<Record<string, unknown>>;
  return { app, store, files, invoices, logs, scanned, sent, audit, call };
}

type Harness = ReturnType<typeof harness>;

/** Reserve, then upload `bytes` through the link as a browser would. */
async function attach(h: Harness, bytes: Uint8Array, over: Record<string, unknown> = {}): Promise<{ id: string; key: string; url: string }> {
  const reserved = await h.call(
    h.app.capabilities.reserveFile,
    { invoice_id: INVOICE, filename: FILENAME, content_type: "application/pdf", byte_size: bytes.length, ...over },
    [SCOPES.FILE_ATTACH],
  );
  const file = reserved["file"] as { id: string };
  const upload = reserved["upload"] as { url: string; headers: Record<string, string> };
  const put = await h.store.fetch(upload.url, { method: "PUT", body: bytes.slice(), headers: upload.headers });
  expect(put.status).toBe(200);
  return { id: file.id, key: h.files.rows.get(file.id)!.object_key, url: upload.url };
}

const confirm = (h: Harness, id: string) => h.call(h.app.capabilities.confirmFile, { invoice_id: INVOICE, file_id: id }, [SCOPES.FILE_ATTACH]);
const link = (h: Harness, id: string, sub?: string, scopes: readonly string[] = [SCOPES.FILE_READ]) =>
  h.call(h.app.capabilities.issueFileLink, { invoice_id: INVOICE, file_id: id }, scopes, sub);
const verdict = (h: Harness, id: string, result: "clean" | "infected") =>
  h.call(h.app.capabilities.recordScan, { file_id: id, verdict: result }, [SCOPES.FILE_SCAN]);

function seen(h: Harness): string {
  return JSON.stringify(h.audit) + JSON.stringify(h.logs);
}

describe("the invoice's stored files", () => {
  it("reserve, upload, confirm, scan clean and download: the file is the PDF that was sent, under its own name", async () => {
    const h = harness();
    const file = await attach(h, PDF);
    expect(await confirm(h, file.id)).toMatchObject({ file: { id: file.id, state: "quarantined", content_type: "application/pdf" } });
    // The scan was sent after the commit, under the file's own key.
    expect(h.sent).toEqual([{ provider: SCANNER, target: file.id, idempotency_key: `scan_${file.id}` }]);
    expect(h.scanned).toEqual([file.id]);
    await expect(link(h, file.id)).rejects.toMatchObject({ code: "billing.file_not_ready", status: 409 });
    // The refused link's row names the file it refused, as the issued one does.
    expect(h.audit.find((row) => row.action === "billing.issue_invoice_file_link" && row.result === "error"))
      .toMatchObject({ extra: { [FILE_ID_KEY]: file.id } });

    expect(await verdict(h, file.id, "clean")).toMatchObject({ file: { state: "ready" } });
    const issued = (await link(h, file.id))["link"] as { url: string; method: string };
    expect(issued.method).toBe("GET");
    const download = await h.store.fetch(issued.url);
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(PDF);
    expect(download.headers.get("content-type")).toBe("application/pdf");
    expect(download.headers.get("content-disposition")).toContain("filename*=UTF-8''Q3%20invoice%20from%20Acme.pdf");

    // The audit rows name the invoice and the file's id, and nothing of the key, the links or the name.
    const linkRow = h.audit.find((row) => row.action === "billing.issue_invoice_file_link" && row.result === "success");
    expect(linkRow).toMatchObject({ resource: { type: RESOURCE_TYPES.invoice, id: INVOICE }, extra: { [FILE_ID_KEY]: file.id } });
    for (const secret of [file.key, file.url, issued.url, FILENAME, "X-Amz-Signature", "grant="]) expect(seen(h)).not.toContain(secret);
  });

  it("refuses an HTML file declared as a PDF: 415, the row rejected on a unit of its own, the upload deleted after commit", async () => {
    const h = harness();
    const file = await attach(h, HTML);
    await expect(confirm(h, file.id)).rejects.toMatchObject({ code: "unsupported_media_type", status: 415 });
    expect(h.files.rows.get(file.id)).toMatchObject({ state: "rejected", sniffed_content_type: "text/html" });
    expect(h.store.keys()).toEqual([]);
    expect(h.sent).toEqual([{ provider: OBJECT_STORE, target: file.key, idempotency_key: `delete_${file.id}` }]);
    expect(h.audit.map((row) => [row.action, row.result])).toEqual([
      ["billing.reserve_invoice_file", "success"],
      ["billing.reject_invoice_file", "success"],
      ["billing.confirm_invoice_file", "error"],
    ]);
    // Not on the invoice, and confirm again answers the refusal it recorded.
    expect(await h.call(h.app.capabilities.listFiles, { invoice_id: INVOICE }, [SCOPES.FILE_READ])).toMatchObject({ items: [], total_items: 0 });
    expect(await confirm(h, file.id)).toMatchObject({ file: { state: "rejected" } });
    expect(seen(h)).not.toContain(file.key);
  });

  it("refuses an upload of another size: 413, and a matching upload is never rejected", async () => {
    const h = harness();
    const file = await attach(h, PDF, { byte_size: PDF.length + 10 }).catch(() => undefined);
    // The store refuses a PUT of another length: the fake, as the real one does. Seed what a lax store would keep.
    expect(file).toBeUndefined();
    const reserved = await h.call(
      h.app.capabilities.reserveFile,
      { invoice_id: INVOICE, filename: FILENAME, content_type: "application/pdf", byte_size: PDF.length + 10 },
      [SCOPES.FILE_ATTACH],
    );
    const id = (reserved["file"] as { id: string }).id;
    const key = h.files.rows.get(id)!.object_key;
    h.store.seed(key, PDF);
    await expect(confirm(h, id)).rejects.toMatchObject({ code: "payload_too_large", status: 413 });
    expect(h.files.rows.get(id)?.state).toBe("rejected");
    expect(h.store.keys()).toEqual([]);

    const good = await attach(h, PDF);
    await expect(h.call(h.app.capabilities.rejectFile, { invoice_id: INVOICE, file_id: good.id }, [SCOPES.FILE_ATTACH])).rejects.toMatchObject({
      code: "billing.file_matches",
      status: 409,
    });
    expect(h.files.rows.get(good.id)?.state).toBe("reserved");
  });

  it("blocks an infected file: the row kept blocked, the upload deleted, the verdict audited and logged by the file's id", async () => {
    const h = harness();
    const file = await attach(h, PDF);
    await confirm(h, file.id);
    expect(await verdict(h, file.id, "infected")).toMatchObject({ file: { state: "blocked" } });
    expect(h.store.keys()).toEqual([]);
    await expect(link(h, file.id)).rejects.toMatchObject({ code: "billing.file_not_ready" });
    expect(h.logs).toContainEqual({ event: "invoice_file_blocked", fields: { file_id: file.id } });
    expect(h.audit.find((row) => row.action === "billing.record_invoice_file_scan")).toMatchObject({
      result: "success",
      resource: { type: RESOURCE_TYPES.file, id: file.id },
      extra: { "billing.scan_verdict": "infected" },
    });
    // A repeat of the verdict changes nothing; the other verdict is a conflict.
    expect(await verdict(h, file.id, "infected")).toMatchObject({ file: { state: "blocked" } });
    await expect(verdict(h, file.id, "clean")).rejects.toMatchObject({ code: "conflict" });
  });

  it("keeps a file from a caller with no relationship to its invoice (404) and from one without the scope (403)", async () => {
    const h = harness();
    const file = await attach(h, PDF);
    await confirm(h, file.id);
    await verdict(h, file.id, "clean");
    await expect(link(h, file.id, "usr_bob")).rejects.toMatchObject({ code: "not_found", status: 404 });
    await expect(link(h, file.id, "usr_alice", [SCOPES.FILE_ATTACH])).rejects.toMatchObject({ code: "forbidden", status: 403 });
    const denied = h.audit.filter((row) => row.action === "billing.issue_invoice_file_link").map((row) => row.denied_reason);
    expect(denied).toEqual(["out_of_scope", "missing_scope"]);
    // A file on another invoice is not found through this one.
    await expect(h.call(h.app.capabilities.issueFileLink, { invoice_id: OTHER_INVOICE, file_id: file.id }, [SCOPES.FILE_READ])).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("lists an invoice's files with name, type, size and state, and no link", async () => {
    const h = harness();
    const file = await attach(h, PDF);
    await confirm(h, file.id);
    const listed = await h.call(h.app.capabilities.listFiles, { invoice_id: INVOICE }, [SCOPES.FILE_READ]);
    expect(listed).toEqual({
      items: [{ id: file.id, invoice_id: INVOICE, name: FILENAME, content_type: "application/pdf", byte_size: PDF.length, state: "quarantined" }],
      page: 1,
      page_size: 10,
      total_items: 1,
    });
    expect(JSON.stringify(listed)).not.toMatch(/https?:/);
  });

  it("keeps both link-issuing capabilities off mcp, the job and the CLI, and the list on every surface", () => {
    const { capabilities } = harness().app;
    expect(capabilities.reserveFile.surfaces).toEqual(["rest", "ui"]);
    expect(capabilities.issueFileLink.surfaces).toEqual(["rest", "ui"]);
    expect(capabilities.listFiles.surfaces).toContain("mcp");
    expect(capabilities.recordScan?.surfaces).toEqual(["job", "cli"]);
    // CAP-15 (b): the drain's own send runs as a scheduled job or an operator's command only.
    expect(capabilities.resendScans?.surfaces).toEqual(["job", "cli"]);
    expect(capabilities.reserveFile.rate_limit).toEqual({ per_principal: "30/minute" });
  });

  it("under a no-scan declaration, issues no link before confirm and one at once after it, and defines no verdict", async () => {
    const noScan = defineFileKind({ ...INVOICE_FILE, scan: { none: true, reason: "test-only: the scan stance a domain without a scanner declares" } });
    const h = harness(noScan);
    expect(h.app.capabilities.recordScan).toBeUndefined();
    expect(h.app.capabilities.resendScans).toBeUndefined();
    const file = await attach(h, PDF);
    await expect(link(h, file.id)).rejects.toMatchObject({ code: "billing.file_not_ready" });
    expect(await confirm(h, file.id)).toMatchObject({ file: { state: "ready" } });
    expect(h.sent).toEqual([]);
    expect((await link(h, file.id))["link"]).toMatchObject({ method: "GET" });
  });

  it("sends an unfinished scan again from the drain, under the key of its first send", async () => {
    const h = harness();
    const file = await attach(h, PDF);
    await confirm(h, file.id);
    const resent = await h.call(h.app.capabilities.resendScans, {}, [SCOPES.SCAN_RESEND], "svc_scan_drain");
    expect(resent).toEqual({ resent: 1 });
    expect(h.sent.map((effect) => effect.idempotency_key)).toEqual([`scan_${file.id}`, `scan_${file.id}`]);
  });
});

describe("removing a file, erasing its invoice, and the files prune (DATA-20, DATA-23)", () => {
  async function ready(h: Harness): Promise<{ id: string; key: string }> {
    const file = await attach(h, PDF);
    await confirm(h, file.id);
    await verdict(h, file.id, "clean");
    return file;
  }
  const remove = (h: Harness, id: string) => h.call(h.app.capabilities.deleteFile, { invoice_id: INVOICE, file_id: id }, [SCOPES.FILE_DELETE]);
  const erase = (h: Harness, sub?: string) => h.call(h.app.capabilities.eraseInvoice, { invoice_id: INVOICE }, [SCOPES.INVOICE_ERASE], sub);

  it("refuses a link to a removed file with 404 and drops it from the list, leaving its object for the prune", async () => {
    const h = harness();
    const file = await ready(h);
    expect(await remove(h, file.id)).toEqual({ removed: { file_id: file.id } });
    await expect(link(h, file.id)).rejects.toMatchObject({ code: "not_found", status: 404 });
    expect(await h.call(h.app.capabilities.listFiles, { invoice_id: INVOICE }, [SCOPES.FILE_READ])).toMatchObject({ items: [], total_items: 0 });
    expect(await h.store.head(file.key)).not.toBeNull();
    await expect(remove(h, file.id)).rejects.toMatchObject({ code: "not_found" });
  });

  it("erases an invoice's file rows and deletes each object after commit, under a key that holds none of it", async () => {
    const h = harness();
    const first = await ready(h);
    const second = await attach(h, PDF);
    await confirm(h, second.id);
    const before = h.sent.length;
    expect(await erase(h)).toEqual({ erased: { invoice_id: INVOICE, files: 2 } });
    expect(h.files.rows.size).toBe(0);
    expect(h.invoices.has(INVOICE)).toBe(false);
    expect(await h.store.head(first.key)).toBeNull();
    expect(await h.store.head(second.key)).toBeNull();
    const deletions = h.sent.slice(before);
    expect(deletions.map((effect) => effect.target).sort()).toEqual([first.key, second.key].sort());
    for (const effect of deletions) {
      expect(effect.provider).toBe(OBJECT_STORE);
      expect(effect.idempotency_key).toMatch(/^delete_object_[0-9a-f]{32}$/);
      expect(effect.idempotency_key).not.toContain(effect.target.split("/")[1]);
    }
    expect(h.audit.at(-1)).toMatchObject({ action: "billing.erase_invoice", result: "success", extra: { [FILES_ERASED_KEY]: 2 } });
    expect(seen(h)).not.toContain(first.key);
    await expect(erase(h)).rejects.toMatchObject({ code: "not_found", status: 404 });
  });

  it("refuses the erasure to a caller who is not one of the invoice's members, and erases nothing", async () => {
    const h = harness();
    const file = await ready(h);
    await expect(erase(h, "usr_mallory")).rejects.toMatchObject({ code: "not_found", status: 404 });
    expect(h.files.rows.has(file.id)).toBe(true);
    expect(await h.store.head(file.key)).not.toBeNull();
  });

  it("deletes the objects a prune run answers after its commit, and audits its counts alone", async () => {
    const h = harness();
    const orphan = await attach(h, PDF);
    h.files.rows.delete(orphan.id);
    Object.assign(h.files.pruned, { expired: 0, retention_ended: 0, orphaned: 1, missing: ["fil_vanished"], object_keys: [orphan.key] });
    const run = await h.call(h.app.capabilities.pruneFiles, {}, [SCOPES.FILE_PRUNE], "svc_files_prune");
    expect(run).toEqual({ expired: 0, retention_ended: 0, orphaned: 1, missing: 1 });
    expect(await h.store.head(orphan.key)).toBeNull();
    expect(h.audit.at(-1)).toMatchObject({
      action: "billing.prune_invoice_files",
      result: "success",
      extra: { "billing.files_expired": 0, "billing.files_retention_ended": 0, "billing.files_orphaned": 1, "billing.files_missing": 1 },
    });
    expect(JSON.stringify(h.audit)).not.toContain(orphan.key);
  });

  it("keeps the erasure and the prune off mcp, each a hard delete (CAP-15 (b))", () => {
    const { capabilities } = harness().app;
    expect(capabilities.eraseInvoice.surfaces).toEqual(["rest", "ui", "cli"]);
    expect(capabilities.eraseInvoice.side_effects).toContain("destructive");
    expect(capabilities.pruneFiles.surfaces).toEqual(["job", "cli"]);
  });
});

describe("the files prune's timing (ARCH-22a, ARCH-22b, ARCH-22d)", () => {
  it("holds a reservation for its upload link's life, then a period, the jitter and one missed run", () => {
    expect(FILES_RESERVE_WINDOW_SECONDS).toBe(UPLOAD_LINK_MAX_SECONDS + 2 * FILES_PRUNE.period_seconds + FILES_PRUNE.jitter_seconds);
  });

  it("runs one invocation a period, clear of its own rate limit by a margin of at least the jitter", () => {
    expect(FILES_PRUNE.period_seconds - FILES_PRUNE.jitter_seconds).toBeGreaterThanOrEqual(FILES_PRUNE.limit_window_seconds + FILES_PRUNE.margin_seconds);
    expect(FILES_PRUNE.margin_seconds).toBeGreaterThanOrEqual(FILES_PRUNE.jitter_seconds);
    expect(harness().app.capabilities.pruneFiles.rate_limit).toEqual({ per_principal: `${FILES_PRUNE.limit_per_minute}/minute` });
  });

  it("states the erasure's window as the orphan's reserve window and next run, then the store's 7-day noncurrent-version expiry", () => {
    // An orphan waits out the reserve window from its upload, then the next run: a period, the jitter and one missed run.
    expect(ORPHAN_RECOVERY_SECONDS).toBe(FILES_RESERVE_WINDOW_SECONDS + 2 * FILES_PRUNE.period_seconds + FILES_PRUNE.jitter_seconds);
    expect(NONCURRENT_VERSION_EXPIRY_SECONDS).toBe(7 * 24 * 60 * 60);
    expect(ERASED_FILE_WINDOW_SECONDS).toBe(ORPHAN_RECOVERY_SECONDS + NONCURRENT_VERSION_EXPIRY_SECONDS);
  });
});

describe("the scan drain's timing (ARCH-22a, ARCH-22b, ARCH-22d, ARCH-22g)", () => {
  it("holds a file back past its own send's worst case, by a margin of at least the jitter", () => {
    expect(SCAN_RESEND_AFTER_SECONDS).toBeGreaterThanOrEqual(SCAN_DRAIN.delivery_seconds + SCAN_DRAIN.jitter_seconds);
  });

  it("states the recovery horizon as the hold, then a period, the jitter and one missed run", () => {
    expect(SCAN_RECOVERY_HORIZON_SECONDS).toBe(SCAN_RESEND_AFTER_SECONDS + 2 * SCAN_DRAIN.period_seconds + SCAN_DRAIN.jitter_seconds);
  });

  it("runs one invocation a period, clear of its own rate limit by the margin", () => {
    expect(SCAN_DRAIN.period_seconds - SCAN_DRAIN.jitter_seconds).toBeGreaterThanOrEqual(SCAN_DRAIN.limit_window_seconds + SCAN_DRAIN.margin_seconds);
    expect(SCAN_DRAIN.margin_seconds).toBeGreaterThanOrEqual(SCAN_DRAIN.jitter_seconds);
    const resend = harness().app.capabilities.resendScans;
    expect(resend?.rate_limit).toEqual({ per_principal: `${SCAN_DRAIN.limit_per_minute}/minute` });
  });
});
