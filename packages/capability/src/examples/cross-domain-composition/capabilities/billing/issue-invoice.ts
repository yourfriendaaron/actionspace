/**
 * Billing composes a purchasing read through `ctx.invoke()`, which gets its own
 * scope check, role, validation and audit row; no cross-schema join.
 */
import { z } from "zod";
import { Registry, resourceTypes } from "../../../../index.js";
import type { RegisteredCapability } from "../../../../index.js";
import { issueForApprovedPurchaseOrder } from "../../domain/billing/invoice.js";
import { registerReadPurchaseOrder } from "../purchasing/read-purchase-order.js";

export const BILLING_SCOPE = "billing:invoice.issue";
export { PURCHASING_SCOPE } from "../purchasing/read-purchase-order.js";
const RESOURCE_TYPES = resourceTypes("billing", "invoice");

const Input = z.strictObject({
  invoice_id: z.string().min(1).max(200),
  purchase_order_id: z.string().min(1).max(200),
});
const Output = z.object({
  invoice: z.object({
    id: z.string(),
    purchase_order_id: z.string(),
    amount_minor: z.number().int().nonnegative(),
    state: z.literal("issued"),
  }),
});

export const compositionRegistry = new Registry();
export const readPurchaseOrder = registerReadPurchaseOrder(compositionRegistry);

export const issueInvoice: RegisteredCapability<typeof Input, typeof Output> =
  compositionRegistry.define({
    name: "issue_invoice",
    title: "Issue an invoice",
    summary: "Issue an invoice from one approved purchase order.",
    required_scope: BILLING_SCOPE,
    side_effects: ["write"],
    audit_action: "billing.issue_invoice",
    data_class: "confidential",
    resource_type: RESOURCE_TYPES.invoice,
    resource_id_path: "invoice_id",
    concurrency: { none: true, reason: "creation has no prior invoice version to overwrite" },
    surfaces: ["rest", "mcp", "ui", "job", "cli"],
    rest: { method: "POST", path: "/v1/invoices", success: 201 },
    failure_states: [
      { code: "not_found", status: 404, when: "the purchase order does not exist" },
      { code: "conflict", status: 409, when: "the invoice id already names a different invoice" },
      {
        code: "billing.purchase_order_not_approved",
        status: 422,
        when: "the purchase order is not approved",
      },
    ],
    input: Input,
    output: Output,
    handler: async (input, ctx) => {
      const { purchase_order } = await ctx.invoke(readPurchaseOrder, {
        purchase_order_id: input.purchase_order_id,
      });
      return {
        invoice: await issueForApprovedPurchaseOrder(
          input.invoice_id,
          purchase_order,
          ctx.db,
        ),
      };
    },
  });
