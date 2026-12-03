/**
 * The cross-domain composition reference through the real pipeline, with
 * domain-keyed handle doubles (`DATA-05`; no SQL or grants proved). Pinned:
 * `ctx.invoke` is the only arrow between domains and re-runs the whole
 * pipeline for the callee; the caller cannot substitute principal or surface;
 * a nested denial rolls the composing write back.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createInvoker, Registry } from "../src/index.js";
import type { AuditEnvelope, UnitOfWork } from "../src/index.js";
import {
  BILLING_SCOPE,
  PURCHASING_SCOPE,
  compositionRegistry,
  issueInvoice,
  readPurchaseOrder,
} from "../src/examples/cross-domain-composition/capabilities/billing/issue-invoice.js";
import type { IssuedInvoice } from "../src/examples/cross-domain-composition/db/billing/persistence.js";
import { meta, testContext, testPorts } from "./helpers.js";

const PO_ID = "po_01";
const INV_ID = "inv_01";
const input = { invoice_id: INV_ID, purchase_order_id: PO_ID };
const bothScopes = () =>
  testContext({ scopes: [BILLING_SCOPE, PURCHASING_SCOPE] });

interface PurchaseOrderRow {
  id: string;
  state: "draft" | "approved" | "closed";
  total_minor: number;
}

function harness(options: {
  purchaseOrder?: PurchaseOrderRow;
  existing?: IssuedInvoice;
  miswireBillingHandle?: boolean;
  duplicateOnCreate?: boolean;
} = {}) {
  const state = {
    purchaseOrder: options.purchaseOrder ?? {
      id: PO_ID,
      state: "approved" as const,
      total_minor: 125_000,
    },
    invoice: options.existing ?? undefined,
    audit: [] as AuditEnvelope[],
    order: [] as string[],
    ends: [] as string[],
    creates: 0,
  };
  const { ports, rec } = testPorts({ app: "billing" });
  const staged = new Map<UnitOfWork, AuditEnvelope[]>();

  const purchasingUnit = (): UnitOfWork => {
    const transaction = {
      find: async (id: string) =>
        id === state.purchaseOrder.id ? { ...state.purchaseOrder } : undefined,
    };
    const unit: UnitOfWork = {
      domain: "purchasing",
      read_only: true,
      handle: transaction,
      commit: async () => {
        state.order.push("commit:purchasing");
        state.ends.push("purchasing:commit");
      },
      rollback: async () => {
        state.ends.push("purchasing:rollback");
      },
    };
    staged.set(unit, []);
    return unit;
  };

  const billingUnit = (): UnitOfWork => {
    let pending: IssuedInvoice | undefined = state.invoice === undefined
      ? undefined
      : { ...state.invoice };
    // Miswire: the purchasing handle reaches the billing write and must be refused.
    const transaction = options.miswireBillingHandle
      ? {
          find: async (id: string) =>
            pending !== undefined && pending.id === id ? { ...pending } : undefined,
        }
      : {
          find: async (id: string) =>
            pending !== undefined && pending.id === id ? { ...pending } : undefined,
          create: async (args: { id: string; purchase_order_id: string; amount_minor: number }) => {
            state.order.push("create:invoice");
            state.creates += 1;
            // A duplicate id, as a store reports it after another request's insert landed: no row, no throw.
            if (options.duplicateOnCreate) return undefined;
            pending = { ...args, state: "issued" };
            return { ...pending };
          },
        };
    const unit: UnitOfWork = {
      domain: "billing",
      read_only: false,
      handle: transaction,
      commit: async () => {
        state.order.push("commit:billing");
        state.invoice = pending;
        state.ends.push("billing:commit");
        state.audit.push(...(staged.get(unit) ?? []));
        staged.delete(unit);
      },
      rollback: async () => {
        state.order.push("rollback:billing");
        state.ends.push("billing:rollback");
        staged.delete(unit);
      },
    };
    staged.set(unit, []);
    return unit;
  };

  ports.handles = {
    begin: async ({ domain, read_only }) => {
      // Nested read: purchasing read-only; composing write: billing read-write.
      if (domain === "purchasing") {
        expect(read_only).toBe(true);
        state.order.push("begin:purchasing");
        return purchasingUnit();
      }
      expect(domain).toBe("billing");
      expect(read_only).toBe(false);
      state.order.push("begin:billing");
      return billingUnit();
    },
  };
  ports.outbox = {
    stage: async ({ envelope, unit }) => {
      if (unit === undefined) {
        state.order.push("audit_unattached");
        state.audit.push(envelope);
      } else {
        state.order.push("audit_in_unit");
        const pendingRows = staged.get(unit);
        if (pendingRows === undefined) throw new Error("audit used a different transaction");
        pendingRows.push(envelope);
      }
    },
  };
  return { state, ports, rec, invoke: createInvoker(ports) };
}

// Right shape, never passed through define().
const forged = {
  input: z.strictObject({ x: z.string().max(200) }),
  output: z.object({ y: z.string() }),
} as never;

const probeRegistry = new Registry();
const probe = probeRegistry.define({
  name: "probe_invoke",
  title: "Probe nested invocation",
  summary: "Report whether ctx.invoke refuses an unregistered capability.",
  required_scope: BILLING_SCOPE,
  side_effects: ["read"],
  audit_action: "billing.probe_invoke",
  data_class: "internal",
  resource_type: "billing.invoice",
  surfaces: ["cli"],
  failure_states: [],
  input: z.strictObject({}),
  output: z.object({ refused: z.boolean() }),
  handler: async (_input, ctx) => {
    try {
      await ctx.invoke(forged, { x: "1" });
      return { refused: false };
    } catch {
      return { refused: true };
    }
  },
});

// Self-invocation: refused at the nested call, not left to the wall-clock bound.
const loop = probeRegistry.define({
  name: "loop_invoke",
  title: "Probe self-invocation",
  summary: "Demonstrate that ctx.invoke refuses direct self-invocation.",
  required_scope: BILLING_SCOPE,
  side_effects: ["read"],
  audit_action: "billing.loop_invoke",
  data_class: "internal",
  resource_type: "billing.invoice",
  surfaces: ["cli"],
  failure_states: [],
  input: z.strictObject({}),
  output: z.object({ never: z.literal(false) }),
  handler: async (_input, ctx) => {
    await ctx.invoke(loop, {});
    return { never: false as const };
  },
});

describe("the cross-domain composition reference", () => {
  it("registers both capabilities handler-free in one private registry", () => {
    expect(compositionRegistry.get("read_purchase_order")).toBe(readPurchaseOrder);
    expect(compositionRegistry.get("issue_invoice")).toBe(issueInvoice);
    expect(issueInvoice).not.toHaveProperty("handler");
    expect(compositionRegistry.serialize()).toHaveLength(2);
    compositionRegistry.assertReferencesResolve();
  });

  it("composes purchasing into billing: two handles, two audit rows, one correlation id", async () => {
    const { state, invoke } = harness();
    const result = await invoke(issueInvoice, input, bothScopes(), meta);
    expect(result.invoice).toMatchObject({
      id: INV_ID,
      purchase_order_id: PO_ID,
      amount_minor: 125_000,
      state: "issued",
    });
    // Two domains, two units, no shared transaction.
    expect(state.order).toEqual([
      "begin:billing",
      "begin:purchasing",
      "audit_unattached",
      "commit:purchasing",
      "create:invoice",
      "audit_in_unit",
      "commit:billing",
    ]);
    expect(state.ends).toEqual(["purchasing:commit", "billing:commit"]);
    expect(state.invoice).toMatchObject({ id: INV_ID, state: "issued" });

    // Same request, correlation id and surface; each row names its own domain.
    expect(state.audit).toHaveLength(2);
    expect(state.audit[0]).toMatchObject({
      action: "purchasing.read_purchase_order",
      result: "success",
      surface: "rest",
      resource: { type: "purchasing.purchase_order", id: PO_ID },
      request: { correlation_id: meta.correlation_id },
    });
    expect(state.audit[1]).toMatchObject({
      action: "billing.issue_invoice",
      result: "success",
      surface: "rest",
      resource: { type: "billing.invoice", id: INV_ID },
      request: { correlation_id: meta.correlation_id },
    });
  });

  it("denies the nested read its missing scope and rolls the composing write back", async () => {
    const { state, invoke } = harness();
    // The callee re-runs step 2 with its own required scope.
    await expect(
      invoke(issueInvoice, input, testContext({ scopes: [BILLING_SCOPE] }), meta),
    ).rejects.toMatchObject({ code: "forbidden", status: 403 });
    expect(state.creates).toBe(0);
    expect(state.invoice).toBeUndefined();
    expect(state.order).toEqual([
      "begin:billing",
      "audit_unattached",
      "rollback:billing",
      "audit_unattached",
    ]);
    // The nested denial is audited; the composing error row still names the invoice (CAP-26).
    expect(state.audit).toHaveLength(2);
    expect(state.audit[0]).toMatchObject({
      action: "purchasing.read_purchase_order",
      result: "denied",
      denied_reason: "missing_scope",
      resource: { type: "purchasing.purchase_order", id: PO_ID },
    });
    expect(state.audit[1]).toMatchObject({
      action: "billing.issue_invoice",
      result: "error",
      error_code: "forbidden",
      resource: { type: "billing.invoice", id: INV_ID },
    });
  });

  it("composes the purchasing read, then fails locally on a draft order", async () => {
    const { state, invoke } = harness({
      purchaseOrder: { id: PO_ID, state: "draft", total_minor: 1 },
    });
    await expect(invoke(issueInvoice, input, bothScopes(), meta))
      .rejects.toMatchObject({ code: "billing.purchase_order_not_approved", status: 422 });
    expect(state.creates).toBe(0);
    expect(state.invoice).toBeUndefined();
    expect(state.ends).toEqual(["purchasing:commit", "billing:rollback"]);
    // The nested read's success row stands beside the billing failure row.
    expect(state.audit.map((row) => [row.action, row.result])).toEqual([
      ["purchasing.read_purchase_order", "success"],
      ["billing.issue_invoice", "error"],
    ]);
    expect(state.audit[1]).toMatchObject({ error_code: "billing.purchase_order_not_approved" });
  });

  it("propagates a nested not-found as the composing failure too", async () => {
    const { state, invoke } = harness({
      purchaseOrder: { id: "po_other", state: "approved", total_minor: 1 },
    });
    await expect(invoke(issueInvoice, input, bothScopes(), meta))
      .rejects.toMatchObject({ code: "not_found", status: 404 });
    expect(state.creates).toBe(0);
    expect(state.ends).toEqual(["purchasing:rollback", "billing:rollback"]);
    expect(state.audit.map((row) => [row.action, row.result])).toEqual([
      ["purchasing.read_purchase_order", "error"],
      ["billing.issue_invoice", "error"],
    ]);
    expect(state.audit[0]).toMatchObject({ error_code: "not_found" });
  });

  it("recognizes a retry for the same purchase order without a second write", async () => {
    const { state, invoke } = harness();
    const first = await invoke(issueInvoice, input, bothScopes(), meta);
    expect(await invoke(issueInvoice, input, bothScopes(), meta)).toEqual(first);
    expect(state.creates).toBe(1);
    expect(state.audit.map((row) => [row.action, row.result])).toEqual([
      ["purchasing.read_purchase_order", "success"],
      ["billing.issue_invoice", "success"],
      ["purchasing.read_purchase_order", "success"],
      ["billing.issue_invoice", "success"],
    ]);
  });

  it("refuses an invoice id that already names a different purchase order", async () => {
    const { state, invoke } = harness({
      existing: { id: INV_ID, purchase_order_id: "po_previous", amount_minor: 1, state: "issued" },
    });
    await expect(invoke(issueInvoice, input, bothScopes(), meta))
      .rejects.toMatchObject({ code: "conflict", status: 409 });
    expect(state.creates).toBe(0);
    expect(state.audit.at(-1)).toMatchObject({ result: "error", error_code: "conflict" });
  });

  it("maps a create that lost the id race to the declared conflict, not a raw duplicate-key failure", async () => {
    const { state, invoke } = harness({ duplicateOnCreate: true });
    await expect(invoke(issueInvoice, input, bothScopes(), meta))
      .rejects.toMatchObject({ code: "conflict", status: 409 });
    expect(state.creates).toBe(1);
    expect(state.invoice).toBeUndefined();
    expect(state.ends).toEqual(["purchasing:commit", "billing:rollback"]);
    expect(state.audit.at(-1)).toMatchObject({ result: "error", error_code: "conflict" });
  });

  it("refuses a wrongly wired handle instead of writing through another domain's shape", async () => {
    const { state, invoke } = harness({ miswireBillingHandle: true });
    await expect(invoke(issueInvoice, input, bothScopes(), meta))
      .rejects.toMatchObject({ code: "internal_error" });
    expect(state.creates).toBe(0);
    expect(state.ends).toContain("billing:rollback");
    expect(state.audit.at(-1)).toMatchObject({ result: "error", error_code: "internal_error" });
  });

  it("refuses a capability value that never passed through define()", async () => {
    const { ports } = testPorts();
    const invoke = createInvoker(ports);
    const result = await invoke(probe, {}, bothScopes(), { ...meta, surface: "cli" });
    expect(result).toEqual({ refused: true });
  });

  it("refuses direct self-invocation rather than recursing without bound", async () => {
    const { ports } = testPorts();
    const invoke = createInvoker(ports);
    await expect(invoke(loop, {}, bothScopes(), { ...meta, surface: "cli" }))
      .rejects.toMatchObject({ code: "internal_error" });
  });
});
