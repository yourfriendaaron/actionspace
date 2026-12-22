/**
 * The worked approval through the real pipeline and CLI projection. The
 * database is a copy-on-write test double that observes rollback; it proves
 * no SQL isolation or grants, and is not deployable.
 */
import { describe, expect, it } from "vitest";
import { canonicalize, createInvoker, runCli, sha256Hex } from "../src/index.js";
import type { AuditEnvelope, CapabilityRuntimePorts, UnitOfWork } from "../src/index.js";
import { createFakeObjectStore } from "../src/testing.js";
import { createInvoiceApproval } from "../src/examples/invoice-approval/app.js";
import { SCOPES } from "../src/examples/invoice-approval/capability.js";
import type { Invoice, InvoiceFileRows, InvoiceTransaction } from "../src/examples/invoice-approval/persistence.js";
import { meta, silentLogger, testContext, testPorts } from "./helpers.js";
// submit_invoice and the approval notice (`NTF-01` to `NTF-11`, `ARCH-22a`, `ARCH-22d`).
import { existsSync, readFileSync } from "node:fs";
import { Hono } from "hono";
import { NOTIFICATION_DRAIN, Registry } from "../src/index.js";
import { mountRest } from "../src/surfaces/rest.js";
import {
  APPROVAL_WINDOW,
  approvalNoticeLagSeconds,
  approvalWindowHolds,
  invoiceAwaitsApproval,
} from "../src/examples/invoice-approval/notifications.js";
import type {
  NotificationInsert,
  NotificationStatusReader,
  RecordedApprover,
  SubmissionTransaction,
  SubmittedInvoice,
} from "../src/examples/invoice-approval/persistence.js";
import { DELIVER_SCOPE, defineDeliverNotifications } from "../src/examples/invoice-approval/jobs/deliver-notifications.js";
import {
  captureLogger,
  createCaptureMessageProvider,
  createMemoryNotificationDrainStore,
  createTestAddressLookup,
} from "../src/testing.js";

/** The files table is never reached by the approval: every call refuses. */
const noFiles = new Proxy({} as InvoiceFileRows, {
  get: () => () => Promise.reject(new Error("the approval reads no file")),
});
const { registry: approvalRegistry, capabilities } = createInvoiceApproval({
  store: createFakeObjectStore(),
  files: noFiles,
  logger: silentLogger,
});
const { approveInvoice, requestSummary, readInvoice, readNotificationStatus, submitInvoice } = capabilities;

/** `AUTHZ-10`: alice and bob are members of every invoice here; anyone else is no member. */
function members(ports: CapabilityRuntimePorts, subs: readonly string[] = ["usr_alice", "usr_bob"]): void {
  ports.relations = { isRelated: async ({ subjectSub }) => subs.includes(subjectSub) };
  ports.visibilitySession = { begin: async () => undefined };
}


const ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const NOW = "2026-09-11T12:00:00.000Z";
const input = { invoice_id: ID, expected_version: 4 };
const submitted: Invoice = {
  id: ID,
  version: 4,
  state: "submitted",
  created_at: "2026-09-10T12:00:00.000Z",
  updated_at: "2026-09-10T12:00:00.000Z",
};
const caller = () => testContext({ scopes: [SCOPES.INVOICE_APPROVE] });

function harness(options: {
  row?: Invoice;
  loseRace?: boolean;
  failAudit?: boolean;
  badOutput?: boolean;
} = {}) {
  const state = {
    invoice: { ...(options.row ?? submitted) } as Invoice,
    audit: [] as AuditEnvelope[],
    order: [] as string[],
    writes: 0,
    begins: 0,
    summaries: [] as { invoice_id: string; requested_by: string }[],
  };
  const { ports, rec } = testPorts({ app: "billing" });
  members(ports);
  const staged = new Map<UnitOfWork, AuditEnvelope[]>();
  ports.handles = {
    begin: async ({ domain, read_only }) => {
      // A provider ignoring these could run every capability under an all-domain role.
      expect({ domain, read_only }).toEqual({ domain: "billing", read_only: false });
      state.begins += 1;
      state.order.push("begin");
      let draft = { ...state.invoice } as Invoice;
      let writes = 0;
      const queued: { invoice_id: string; requested_by: string }[] = [];
      const transaction: InvoiceTransaction = {
        find: async (id) => id === draft.id ? { ...draft } : undefined,
        approveIfVersion: async (args) => {
          state.order.push("conditional_write");
          if (
            options.loseRace || args.id !== draft.id ||
            args.expected_version !== draft.version || draft.state !== "submitted"
          ) return undefined;
          draft = {
            ...draft,
            state: "approved",
            version: draft.version + 1,
            approved_from_version: draft.version,
            approved_by: args.approver_sub,
            approved_at: options.badOutput ? "invalid-date" : NOW,
            updated_at: NOW,
          };
          writes += 1;
          return { ...draft };
        },
        queueSummary: async (args) => {
          queued.push(args);
        },
      };
      const unit: UnitOfWork = {
        domain,
        read_only,
        handle: transaction,
        commit: async () => {
          state.order.push("commit");
          state.invoice = draft;
          state.writes += writes;
          state.summaries.push(...queued);
          state.audit.push(...(staged.get(unit) ?? []));
          staged.delete(unit);
        },
        rollback: async () => {
          state.order.push("rollback");
          staged.delete(unit);
        },
      };
      staged.set(unit, []);
      return unit;
    },
  };
  ports.outbox = {
    stage: async ({ envelope, unit }) => {
      if (unit === undefined) {
        state.order.push("audit_unattached");
        state.audit.push(envelope);
      } else {
        state.order.push("audit_in_unit");
        if (options.failAudit) throw new Error("outbox unavailable");
        const pending = staged.get(unit);
        if (pending === undefined) throw new Error("audit used a different transaction");
        pending.push(envelope);
      }
    },
  };
  return { state, ports, rec, invoke: createInvoker(ports) };
}

describe("the executable invoice-approval reference", () => {
  it("registers a handler-free descriptor in its own serializable registry", () => {
    expect(approvalRegistry.get("approve_invoice")).toBe(approveInvoice);
    expect(approveInvoice).not.toHaveProperty("handler");
    expect(approvalRegistry.serialize().map((entry) => entry.name)).toEqual([
      "approve_invoice",
      "confirm_invoice_file",
      "delete_invoice_file",
      "erase_invoice",
      "issue_invoice_file_link",
      "list_invoice_files",
      "prune_invoice_files",
      "read_invoice",
      "read_notification_status",
      "record_invoice_file_scan",
      "reject_invoice_file",
      "request_invoice_summary",
      "resend_invoice_file_scans",
      "reserve_invoice_file",
      "submit_invoice",
    ]);
    approvalRegistry.assertReferencesResolve();
  });

  it("hides an invoice from a caller who is not one of its members: 404, and nothing opened", async () => {
    const { state, invoke } = harness();
    const carol = testContext({
      scopes: [SCOPES.INVOICE_APPROVE],
      principal: { sub: "usr_carol", type: "user" },
      acting_for: { sub: "usr_carol", type: "user" },
    });
    await expect(invoke(approveInvoice, input, carol, meta)).rejects.toMatchObject({ code: "not_found", status: 404 });
    expect(state.begins).toBe(0);
    expect(state.audit[0]).toMatchObject({ result: "denied", denied_reason: "out_of_scope" });
  });

  it("queues a summary for the app's model and stays off the host surface", async () => {
    // CAP-15: `inference` withholds `mcp`; the binding gives `rest`, the default `job` and `cli`.
    expect(requestSummary.surfaces).toEqual(["rest", "job", "cli"]);
    const { state, invoke } = harness();
    const summarizer = testContext({ scopes: [SCOPES.INVOICE_SUMMARIZE] });
    expect(await invoke(requestSummary, { invoice_id: ID }, summarizer, meta)).toEqual({
      summary_request: { invoice_id: ID, state: "queued" },
    });
    expect(state.summaries).toEqual([{ invoice_id: ID, requested_by: "usr_alice" }]);
    expect(state.audit[0]).toMatchObject({
      action: "billing.request_invoice_summary", resource: { type: "billing.invoice", id: ID },
    });
    await expect(
      invoke(requestSummary, { invoice_id: "01ARZ3NDEKTSV4RRFFQ69G5FAW" }, summarizer, meta),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(state.summaries).toHaveLength(1);
  });

  it("commits the approval and its audit row together, then projects only public fields", async () => {
    const { state, invoke } = harness();
    const result = await invoke(approveInvoice, input, caller(), meta);
    expect(result).toEqual({ invoice: {
      id: ID, state: "approved", version: 5, approved_by: "usr_alice",
      approved_at: NOW, updated_at: NOW,
    } });
    expect(state.invoice).toMatchObject({ state: "approved", approved_from_version: 4 });
    expect(state.order).toEqual(["begin", "conditional_write", "audit_in_unit", "commit"]);
    expect(state.writes).toBe(1);
    expect(state.audit).toHaveLength(1);
    expect(state.audit[0]).toMatchObject({
      action: "billing.approve_invoice", result: "success",
      resource: { type: "billing.invoice", id: ID },
      request: { correlation_id: meta.correlation_id },
    });
    // AUD-16: content-free digests; the prior state is read inside the unit before the write.
    expect(state.audit[0]?.before).toEqual({
      fields: { state: await sha256Hex(canonicalize("submitted")) },
      version: "4",
    });
    expect(state.audit[0]?.after).toEqual({
      fields: { state: await sha256Hex(canonicalize("approved")) },
      version: "5",
    });
    const serialized = JSON.stringify(state.audit[0]);
    expect(serialized).not.toContain("submitted");
    expect(serialized).not.toContain("approved");
  });

  it("records the effective user as approver without losing the acting service in audit", async () => {
    const { state, invoke } = harness();
    await invoke(approveInvoice, input, testContext({
      scopes: [SCOPES.INVOICE_APPROVE],
      principal: { sub: "svc_agent", type: "service" },
    }), meta);
    expect(state.invoice).toMatchObject({ approved_by: "usr_alice" });
    expect(state.audit[0]).toMatchObject({
      principal: { sub: "svc_agent", type: "service", jti: "tok_real_01" },
      acting_for: { sub: "usr_alice", type: "user" },
    });
  });

  it("denies a missing scope before opening a transaction or revealing an invoice", async () => {
    const { state, invoke } = harness();
    await expect(invoke(approveInvoice, input, testContext({ scopes: [] }), meta))
      .rejects.toMatchObject({ code: "forbidden", status: 403 });
    expect(state.begins).toBe(0);
    expect(state.invoice).toEqual(submitted);
    expect(state.audit[0]).toMatchObject({ result: "denied", denied_reason: "missing_scope" });
  });

  it.each([
    { ...input, unexpected: "reject, do not strip" },
    { ...input, expected_version: -1 },
    { ...input, expected_version: 1.5 },
    { ...input, invoice_id: "not-an-id" },
  ])("rejects invalid input before persistence: %j", async (raw) => {
    const { state, invoke } = harness();
    await expect(invoke(approveInvoice, raw, caller(), meta))
      .rejects.toMatchObject({ code: "invalid_input" });
    expect(state.begins).toBe(0);
    expect(state.audit[0]).toMatchObject({ result: "error", error_code: "invalid_input" });
  });

  it.each([
    { row: { ...submitted, id: "01ARZ3NDEKTSV4RRFFQ69G5FAW" }, code: "not_found", status: 404 },
    { row: { ...submitted, state: "draft" as const }, code: "billing.invoice_not_submitted", status: 422 },
    { row: { ...submitted, version: 5 }, code: "conflict", status: 409 },
  ])("rolls back and audits a domain failure: $code", async ({ row, code, status }) => {
    const { state, invoke } = harness({ row });
    await expect(invoke(approveInvoice, input, caller(), meta))
      .rejects.toMatchObject({ code, status });
    expect(state.invoice).toEqual(row);
    expect(state.writes).toBe(0);
    expect(state.order).toEqual(["begin", "rollback", "audit_unattached"]);
    expect(state.audit[0]).toMatchObject({ result: "error", error_code: code });
  });

  it("does not trust the earlier read when the conditional write loses a race", async () => {
    const { state, invoke } = harness({ loseRace: true });
    await expect(invoke(approveInvoice, input, caller(), meta))
      .rejects.toMatchObject({ code: "conflict" });
    expect(state.writes).toBe(0);
    expect(state.order).toContain("conditional_write");
    expect(state.order).not.toContain("commit");
    expect(state.audit[0]).toMatchObject({ result: "error", error_code: "conflict" });
  });

  it("recognizes a retry with the original version without another business write", async () => {
    const { state, invoke } = harness();
    const first = await invoke(approveInvoice, input, caller(), meta);
    expect(await invoke(approveInvoice, input, caller(), meta)).toEqual(first);
    expect(state.writes).toBe(1);
    expect(state.begins).toBe(2);
    // Natural deduplication does not make a second invocation unaudited.
    expect(state.audit.map((row) => row.result)).toEqual(["success", "success"]);

    await expect(invoke(approveInvoice, input, testContext({ scopes: [] }), meta))
      .rejects.toMatchObject({ code: "forbidden" });
    expect(state.begins).toBe(2);
  });

  it("does not mistake a different version or effective approver for that retry", async () => {
    const { state, invoke } = harness();
    await invoke(approveInvoice, input, caller(), meta);
    await expect(invoke(approveInvoice, { ...input, expected_version: 5 }, caller(), meta))
      .rejects.toMatchObject({ code: "conflict" });
    await expect(invoke(approveInvoice, input, testContext({
      scopes: [SCOPES.INVOICE_APPROVE],
      principal: { sub: "usr_bob", type: "user" },
      acting_for: { sub: "usr_bob", type: "user" },
    }), meta)).rejects.toMatchObject({ code: "conflict" });
    expect(state.writes).toBe(1);
    expect(state.audit.map((row) => row.result)).toEqual(["success", "error", "error"]);
  });

  it.each([
    { failAudit: true, badOutput: false },
    { failAudit: false, badOutput: true },
  ])("does not keep a business write when output or audit fails: %j", async (options) => {
    const { state, invoke } = harness(options);
    await expect(invoke(approveInvoice, input, caller(), meta)).rejects.toThrow();
    expect(state.invoice).toEqual(submitted);
    expect(state.writes).toBe(0);
    expect(state.order).toContain("rollback");
    expect(state.order).not.toContain("commit");
    expect(state.audit).toHaveLength(1);
    expect(state.audit[0]).toMatchObject({ result: "error", error_code: "internal_error" });
  });

  it("refuses a wrongly wired handle instead of reaching for a global database", async () => {
    const { ports, rec } = testPorts();
    members(ports);
    // helpers.ts supplies an opaque dummy handle, not InvoiceTransaction.
    await expect(createInvoker(ports)(approveInvoice, input, caller(), meta))
      .rejects.toMatchObject({ code: "internal_error" });
    expect(rec.units[0]?.ended).toBe("rollback");
  });

  it("projects the same operation through the existing CLI without a new surface handler", async () => {
    const { state, invoke } = harness();
    const output: string[] = [];
    const errors: string[] = [];
    const deps = {
      registry: approvalRegistry, invoke, authenticate: async () => caller(),
      typeBaseUri: "https://billing.example/problems/",
      newCorrelationId: () => "cor_cli", newRequestId: () => "req_cli",
      write: (line: string) => { output.push(line); },
      writeError: (line: string) => { errors.push(line); },
      logger: silentLogger,
    };
    expect(await runCli(["approve_invoice", "--invoice_id", ID, "--expected_version", "4"], deps))
      .toEqual({ exitCode: 0 });
    expect(JSON.parse(output[0]!)).toMatchObject({ invoice: { state: "approved", version: 5 } });
    expect(errors).toEqual([]);
    expect(state.audit[0]).toMatchObject({ surface: "cli", request: { correlation_id: "cor_cli" } });

    expect(await runCli(["approve_invoice", "--invoice_id", ID, "--expected_version", "5"], deps))
      .toEqual({ exitCode: 1 });
    expect(JSON.parse(errors[0]!)).toMatchObject({ code: "conflict", status: 409 });
    expect(state.writes).toBe(1);
  });
});

const APPROVER: RecordedApprover = { id: "01ARZ3NDEKTSV4RRFFQ69G5FB0", sub: "usr_bob", name: "Bob Okafor" };
const APPROVER_ADDRESS = "bob.approver@example.test";
const ORIGIN = "https://billing.example.test";
const SUBMITTED_AT = new Date("2026-09-11T12:00:00.000Z");
const ULID_OR_UUID = /[0-9A-HJKMNP-TV-Z]{26}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const draft: Invoice = { ...submitted, state: "draft" };
const submitInput = { invoice_id: ID, expected_version: 4, approver_id: APPROVER.id };
const submitter = () => testContext({ scopes: [SCOPES.INVOICE_SUBMIT] });
const pageReader = () => testContext({ scopes: [SCOPES.INVOICE_READ, SCOPES.NOTIFICATION_STATUS_READ] });
const drainPrincipal = () => testContext({
  scopes: [DELIVER_SCOPE],
  principal: { sub: "svc_billing", type: "service" },
  acting_for: { sub: "svc_billing", type: "service" },
});

/**
 * The billing unit, the notifications domain's status read, and the
 * notifications table as the drain sees it. A notification row reaches the
 * table only when the billing unit commits; the drain runs with the capture
 * provider and the seeded kernel lookup, so no real address is reached.
 */
function submissionHarness(options: { failAudit?: boolean; loseRace?: boolean; approverHasAddress?: boolean; submitterName?: string } = {}) {
  let now = SUBMITTED_AT;
  const state = {
    invoice: { ...draft } as Invoice,
    audit: [] as AuditEnvelope[],
    order: [] as string[],
    writes: 0,
  };
  const approvers = new Map([[APPROVER.id, APPROVER]]);
  const names = new Map([["usr_alice", options.submitterName ?? "Ada Lovelace"]]);
  const store = createMemoryNotificationDrainStore();
  const recordTypes = new Map<string, string>();
  const provider = createCaptureMessageProvider();
  const addresses = createTestAddressLookup(options.approverHasAddress === false ? {} : { [APPROVER.sub]: APPROVER_ADDRESS });
  const logger = captureLogger();
  const { ports, rec } = testPorts({ app: "billing", logger });
  members(ports, ["usr_alice", "usr_bob", "svc_billing"]);
  const staged = new Map<UnitOfWork, AuditEnvelope[]>();
  ports.handles = {
    begin: async ({ domain, read_only }) => {
      state.order.push(`begin:${domain}`);
      let current = { ...state.invoice } as Invoice;
      let writes = 0;
      const inserts: NotificationInsert[] = [];
      const status: NotificationStatusReader = {
        read: async (record) => store.rows
          .filter((row) => recordTypes.get(row.id) === record.type && row.record_id === record.id)
          .map((row) => ({
            kind: row.kind,
            status: row.status,
            staged_at: row.staged_at.toISOString(),
            outcome_at: row.outcome_at?.toISOString() ?? null,
          })),
      };
      const billing: SubmissionTransaction & InvoiceTransaction = {
        find: async (id) => id === current.id ? { ...current } : undefined,
        approveIfVersion: async () => undefined,
        queueSummary: async () => undefined,
        findApprover: async (id) => approvers.get(id),
        personName: async (sub) => names.get(sub),
        submitIfVersion: async (args) => {
          state.order.push("conditional_write");
          if (
            options.loseRace || read_only || args.id !== current.id ||
            args.expected_version !== current.version || current.state !== "draft"
          ) return undefined;
          const next: SubmittedInvoice = {
            ...current,
            state: "submitted",
            version: current.version + 1,
            updated_at: now.toISOString(),
            submission: {
              submitted_by: args.submitted_by,
              approver_id: args.approver_id,
              submitted_from_version: current.version,
            },
          };
          current = next;
          writes += 1;
          return { ...next };
        },
        insertNotification: async (row) => {
          state.order.push("notification_staged");
          inserts.push(row);
        },
      };
      const unit: UnitOfWork = {
        domain,
        read_only,
        // The notifications domain's unit reads status alone (`NTF-08a`).
        handle: domain === "notifications" ? status : billing,
        commit: async () => {
          state.order.push("commit");
          state.invoice = current;
          state.writes += writes;
          for (const row of inserts) {
            const id = store.stage({
              kind: { name: row.kind, ttl_seconds: row.ttl_seconds },
              recipient_sub: row.recipient_sub,
              record_id: row.record.id,
              parameters: row.parameters,
              idempotency_key: row.idempotency_key,
              staged_at: now,
              correlation_id: row.origin.correlation_id,
            });
            recordTypes.set(id, row.record.type);
          }
          state.audit.push(...(staged.get(unit) ?? []));
          staged.delete(unit);
        },
        rollback: async () => {
          state.order.push("rollback");
          staged.delete(unit);
        },
      };
      staged.set(unit, []);
      return unit;
    },
  };
  ports.outbox = {
    stage: async ({ envelope, unit }) => {
      if (unit === undefined) {
        state.audit.push(envelope);
        return;
      }
      if (options.failAudit) throw new Error("outbox unavailable");
      staged.get(unit)?.push(envelope);
    },
  };
  const invoke = createInvoker(ports);
  const jobs = new Registry();
  const deliver = defineDeliverNotifications(jobs, {
    store, provider, addresses, origin: ORIGIN, logger, now: () => now,
  });
  return {
    state, store, provider, addresses, logger, rec, ports, invoke,
    /** One drain run, as the host's schedule calls it under the app's service principal. */
    drain: () => invoke(deliver, {}, drainPrincipal(), { ...meta, correlation_id: "cor_drain", surface: "job" }),
    advance: (seconds: number) => { now = new Date(now.getTime() + seconds * 1000); },
  };
}

describe("submit_invoice tells the approver (NTF-01 to NTF-11)", () => {
  it("declares the kind it stages, and external, so the snapshot and the host see both", () => {
    expect(submitInvoice.notifies?.map((kind) => kind.name)).toEqual(["billing.invoice_awaits_approval"]);
    expect(submitInvoice.side_effects).toEqual(["write", "external"]);
    expect(approvalRegistry.serialize().find((entry) => entry.name === "submit_invoice"))
      .toMatchObject({ notifies: ["billing.invoice_awaits_approval"] });
    expect(invoiceAwaitsApproval).toMatchObject({ channel: "email", data_class: "internal", required: false });
  });

  it.each([
    ["longer than the notice's bound", `${"a".repeat(199)}\u{1F4C4} Lovelace`, "a".repeat(199)],
    ["blank", "", "a colleague"],
  ])("submits an invoice for a person whose recorded name is %s", async (_what, recorded, named) => {
    const h = submissionHarness({ submitterName: recorded });
    await expect(h.invoke(submitInvoice, submitInput, submitter(), meta)).resolves.toMatchObject({ invoice: { state: "submitted" } });
    expect(h.store.rows[0]?.parameters).toEqual({ submitter_name: named });
  });

  it("commits the submission and its notification together, sending nothing on the request", async () => {
    const h = submissionHarness();
    const result = await h.invoke(submitInvoice, submitInput, submitter(), meta);
    expect(result).toEqual({
      invoice: { id: ID, state: "submitted", version: 5, updated_at: SUBMITTED_AT.toISOString() },
      approver: { id: APPROVER.id, name: APPROVER.name },
    });
    expect(h.state.order).toEqual(["begin:billing", "conditional_write", "notification_staged", "commit"]);
    expect(h.store.rows).toHaveLength(1);
    expect(h.store.rows[0]).toMatchObject({
      kind: "billing.invoice_awaits_approval",
      // The recorded approver's sub, never input (`NTF-01`, `SEC-21a`).
      recipient_sub: APPROVER.sub,
      record_id: ID,
      parameters: { submitter_name: "Ada Lovelace" },
      status: "pending",
      correlation_id: meta.correlation_id,
      expires_at: new Date(SUBMITTED_AT.getTime() + APPROVAL_WINDOW.window_seconds * 1000),
    });
    expect(h.provider.calls).toEqual([]);
    // `AUD-06e`: the kinds and the count, never a recipient or a body.
    expect(h.state.audit[0]).toMatchObject({
      action: "billing.submit_invoice",
      result: "success",
      extra: { "billing.notification_kinds": "billing.invoice_awaits_approval", "billing.notifications_staged": 1 },
    });
    expect(JSON.stringify(h.state.audit)).not.toContain(APPROVER.sub);
    expect(JSON.stringify(h.state.audit)).not.toContain("Ada Lovelace");
  });

  it.each([
    { failAudit: true, loseRace: false, cause: "the outbox refused the audit row" },
    { failAudit: false, loseRace: true, cause: "the conditional write lost a race" },
  ])("keeps neither the submission nor its notification after a rollback: $cause", async (options) => {
    const h = submissionHarness(options);
    await expect(h.invoke(submitInvoice, submitInput, submitter(), meta)).rejects.toThrow();
    if (options.failAudit) expect(h.state.order).toContain("notification_staged");
    expect(h.state.order).toContain("rollback");
    expect(h.state.order).not.toContain("commit");
    expect(h.state.invoice).toEqual(draft);
    expect(h.store.rows).toEqual([]);
  });

  it("refuses an approver the app has not recorded, and stages nothing", async () => {
    const h = submissionHarness();
    await expect(h.invoke(submitInvoice, { ...submitInput, approver_id: "01ARZ3NDEKTSV4RRFFQ69G5FB1" }, submitter(), meta))
      .rejects.toMatchObject({ code: "billing.approver_not_recorded", status: 422 });
    expect(h.state.invoice).toEqual(draft);
    expect(h.store.rows).toEqual([]);
  });

  it("refuses a submission of an invoice that is no longer a draft", async () => {
    const h = submissionHarness();
    h.state.invoice = { ...submitted };
    await expect(h.invoke(submitInvoice, submitInput, submitter(), meta))
      .rejects.toMatchObject({ code: "billing.invoice_not_draft", status: 422 });
    expect(h.store.rows).toEqual([]);
  });

  it("recognizes a retry and stages nothing new", async () => {
    const h = submissionHarness();
    const first = await h.invoke(submitInvoice, submitInput, submitter(), meta);
    expect(await h.invoke(submitInvoice, submitInput, submitter(), meta)).toEqual(first);
    expect(h.state.writes).toBe(1);
    expect(h.store.rows).toHaveLength(1);
  });

  it("answers 201 while the provider fails every send, and the drain then delivers once to the approver", async () => {
    const h = submissionHarness();
    h.provider.respond({ outcome: "unavailable", status: 503 }, { outcome: "unavailable", status: 503 });
    const hono = new Hono();
    mountRest(hono, {
      logger: silentLogger,
      registry: approvalRegistry,
      invoke: h.invoke,
      authenticate: async () => submitter(),
      typeBaseUri: "https://billing.example.test/problems/",
      newCorrelationId: () => "cor_rest",
      newRequestId: () => "req_rest",
      build: { stamp: "test_build" },
    });
    const response = await hono.request(`/v1/invoices/${ID}/submission`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ expected_version: 4, approver_id: APPROVER.id }),
    });
    expect(response.status).toBe(201);
    expect(h.provider.calls).toEqual([]);

    // Two runs meet the outage; each leaves the row owed under backoff (`NTF-08a`).
    expect(await h.drain()).toMatchObject({ sent: 0 });
    h.advance(NOTIFICATION_DRAIN.backoff_base_seconds);
    expect(await h.drain()).toMatchObject({ sent: 0 });
    h.advance(2 * NOTIFICATION_DRAIN.backoff_base_seconds);
    expect(await h.drain()).toMatchObject({ sent: 1 });
    expect(await h.drain()).toMatchObject({ sent: 0 });

    expect(h.provider.delivered).toHaveLength(1);
    const [delivered] = h.provider.delivered;
    expect(delivered?.message.to).toBe(APPROVER_ADDRESS);
    expect(delivered?.message.subject).toBe("An invoice from Ada Lovelace waits for your approval");
    expect(delivered?.message.text.endsWith(`\n\n${ORIGIN}/invoices/${ID}`)).toBe(true);
    // Every attempt carried one key (`ERR-12`); the body names no machine identifier (`DSN-07`).
    expect(new Set(h.provider.calls.map((call) => call.idempotency_key)).size).toBe(1);
    expect(delivered?.message.subject).not.toMatch(ULID_OR_UUID);
    expect(delivered?.message.text.replace(`${ORIGIN}/invoices/${ID}`, "")).not.toMatch(ULID_OR_UUID);
    expect(h.store.rows[0]).toMatchObject({ status: "sent", correlation_id: "cor_rest" });
    // `NTF-10`: neither the address nor the body reaches an audit row or a log line.
    const recorded = JSON.stringify(h.state.audit) + JSON.stringify(h.logger.lines);
    expect(recorded).not.toContain(APPROVER_ADDRESS);
    expect(recorded).not.toContain("waits for your approval");
    expect(h.state.audit.filter((row) => row.action === "notifications.deliver_notifications").at(-1))
      .toMatchObject({ result: "success", extra: { "notifications.sent": 0 } });
  });

  it("lets the invoice's page read whether the approver has been told", async () => {
    const h = submissionHarness();
    await h.invoke(submitInvoice, submitInput, submitter(), meta);
    expect(await h.invoke(readInvoice, { invoice_id: ID }, pageReader(), meta)).toMatchObject({
      invoice: { id: ID, state: "submitted", version: 5 },
      approval_notice: { status: "pending", outcome_at: null },
    });
    // The notifications domain's capability reads the status on its own unit (`NTF-08a`).
    expect(h.state.order).toContain("begin:notifications");

    await h.drain();
    expect(await h.invoke(readInvoice, { invoice_id: ID }, pageReader(), meta)).toMatchObject({
      approval_notice: { status: "sent", outcome_at: SUBMITTED_AT.toISOString() },
    });

    // Past the window an undelivered notice expires, never sent late, and the page says so.
    const late = submissionHarness();
    await late.invoke(submitInvoice, submitInput, submitter(), meta);
    late.advance(APPROVAL_WINDOW.window_seconds + 1);
    await late.drain();
    expect(late.provider.calls).toEqual([]);
    expect(await late.invoke(readInvoice, { invoice_id: ID }, pageReader(), meta)).toMatchObject({
      approval_notice: { status: "expired" },
    });
  });

  it("hides an invoice's notification status from a caller who is not one of its members", async () => {
    const h = submissionHarness();
    await h.invoke(submitInvoice, submitInput, submitter(), meta);
    const carol = testContext({
      scopes: [SCOPES.NOTIFICATION_STATUS_READ],
      principal: { sub: "usr_carol", type: "user" },
      acting_for: { sub: "usr_carol", type: "user" },
    });
    await expect(
      h.invoke(readNotificationStatus, { record_type: "billing.invoice", record_id: ID }, carol, meta),
    ).rejects.toMatchObject({ code: "not_found", status: 404 });
  });

  it("answers a page with no notice when the invoice was never submitted", async () => {
    const h = submissionHarness();
    expect(await h.invoke(readInvoice, { invoice_id: ID }, pageReader(), meta)).toMatchObject({
      invoice: { state: "draft" },
      approval_notice: null,
    });
    await expect(h.invoke(readInvoice, { invoice_id: ID }, testContext({ scopes: [SCOPES.INVOICE_READ] }), meta))
      .rejects.toMatchObject({ code: "forbidden" });
  });
});

describe("the approval notice's outcomes through the example's drain (NTF-07, NTF-08)", () => {
  const noticeStatus = async (h: ReturnType<typeof submissionHarness>) =>
    (await h.invoke(readInvoice, { invoice_id: ID }, pageReader(), meta) as { approval_notice: unknown }).approval_notice;

  it("quarantines the notice the provider refuses with a 422, and never sends it again", async () => {
    const h = submissionHarness();
    await h.invoke(submitInvoice, submitInput, submitter(), meta);
    h.provider.respond({ outcome: "refused", status: 422 });
    await h.drain();
    expect(h.store.rows[0]).toMatchObject({ status: "quarantined", refusal_status: 422, outcome_at: null });
    h.advance(2 * 60 * 60);
    await h.drain();
    expect(h.provider.calls).toHaveLength(1);
    expect(await noticeStatus(h)).toMatchObject({ status: "quarantined" });
  });

  it("suppresses the notice to an approver who opted out of the kind, sending nothing", async () => {
    const h = submissionHarness();
    h.store.optOut(APPROVER.sub, invoiceAwaitsApproval.name);
    await h.invoke(submitInvoice, submitInput, submitter(), meta);
    await h.drain();
    expect(h.provider.calls).toEqual([]);
    expect(await noticeStatus(h)).toMatchObject({ status: "suppressed", outcome_at: SUBMITTED_AT.toISOString() });
  });

  it("defers the notice past the approver's hourly limit for the kind, and sends it in the next clear window", async () => {
    const h = submissionHarness();
    // Ten earlier approval notices to the same approver this hour fill the per-kind bucket.
    for (let n = 0; n < 10; n += 1) {
      h.store.stage({
        kind: invoiceAwaitsApproval,
        recipient_sub: APPROVER.sub,
        record_id: `01ARZ3NDEKTSV4RRFFQ69G5FC${n}`,
        parameters: { submitter_name: "Ada Lovelace" },
        idempotency_key: `earlier_${n}`,
        staged_at: SUBMITTED_AT,
      });
    }
    expect(await h.drain()).toMatchObject({ sent: 10 });
    await h.invoke(submitInvoice, submitInput, submitter(), meta);
    expect(await h.drain()).toMatchObject({ sent: 0 });
    expect(await noticeStatus(h)).toMatchObject({ status: "pending" });
    h.advance(60 * 60);
    expect(await h.drain()).toMatchObject({ sent: 1 });
    expect(await noticeStatus(h)).toMatchObject({ status: "sent" });
    expect(h.provider.delivered).toHaveLength(11);
  });

  it("marks the notice undeliverable when the kernel holds no address for the approver", async () => {
    const h = submissionHarness({ approverHasAddress: false });
    await h.invoke(submitInvoice, submitInput, submitter(), meta);
    await h.drain();
    expect(h.provider.calls).toEqual([]);
    expect(await noticeStatus(h)).toMatchObject({ status: "undeliverable" });
  });
});

describe("the approval window's timing relation (ARCH-22a, ARCH-22d)", () => {
  it("names the kind that tells the approver, which lives exactly as long as the window", () => {
    expect(APPROVAL_WINDOW.notifies).toBe(invoiceAwaitsApproval.name);
    expect(invoiceAwaitsApproval.ttl_seconds).toBe(APPROVAL_WINDOW.window_seconds);
    expect(APPROVAL_WINDOW.drain_period_seconds).toBe(NOTIFICATION_DRAIN.period_seconds);
    expect(APPROVAL_WINDOW.drain_jitter_seconds).toBe(NOTIFICATION_DRAIN.jitter_seconds);
  });

  it("covers the drain period, its jitter, one missed run and the approver's reaction time", () => {
    expect(approvalNoticeLagSeconds()).toBe(
      NOTIFICATION_DRAIN.period_seconds + NOTIFICATION_DRAIN.jitter_seconds + NOTIFICATION_DRAIN.period_seconds,
    );
    expect(APPROVAL_WINDOW.window_seconds).toBeGreaterThanOrEqual(
      approvalNoticeLagSeconds() + APPROVAL_WINDOW.reaction_seconds,
    );
    expect(approvalWindowHolds()).toBe(true);
  });

  it("fails the relation when any term moves past it, so the assertion above is not vacuous", () => {
    const tight = approvalNoticeLagSeconds() + APPROVAL_WINDOW.reaction_seconds;
    expect(approvalWindowHolds({ ...APPROVAL_WINDOW, window_seconds: tight })).toBe(true);
    expect(approvalWindowHolds({ ...APPROVAL_WINDOW, window_seconds: tight - 1 })).toBe(false);
    expect(approvalWindowHolds({ ...APPROVAL_WINDOW, reaction_seconds: APPROVAL_WINDOW.window_seconds })).toBe(false);
    expect(approvalWindowHolds({ ...APPROVAL_WINDOW, window_seconds: tight, drain_jitter_seconds: APPROVAL_WINDOW.drain_jitter_seconds + 1 })).toBe(false);
  });
});

describe("the example's README", () => {
  it("links only to files that exist, so its path from submit to delivered row stays readable", () => {
    const readme = new URL("../src/examples/invoice-approval/README.md", import.meta.url);
    const targets = [...readFileSync(readme, "utf8").matchAll(/\]\((\.{1,2}\/[^)#\s]+)(?:#[^)]*)?\)/g)].map((m) => m[1]!);
    expect(targets).toContain("./jobs/deliver-notifications.ts");
    expect(targets.filter((target) => !existsSync(new URL(target, readme)))).toEqual([]);
  });
});
