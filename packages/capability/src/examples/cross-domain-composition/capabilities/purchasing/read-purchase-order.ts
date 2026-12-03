/**
 * Billing may import this registered capability, never purchasing's domain or
 * persistence: invocation is the permitted cross-domain arrow.
 */
import { z } from "zod";
import { NotFound, Registry, resourceTypes } from "../../../../index.js";
import type { RegisteredCapability } from "../../../../index.js";
import { purchaseOrderReader } from "../../db/purchasing/persistence.js";

export const PURCHASING_SCOPE = "purchasing:purchase_order.read";
const RESOURCE_TYPES = resourceTypes("purchasing", "purchase_order");

const Input = z.strictObject({ purchase_order_id: z.string().min(1).max(200) });
const Output = z.object({
  purchase_order: z.object({
    id: z.string(),
    state: z.enum(["draft", "approved", "closed"]),
    total_minor: z.number().int().nonnegative(),
  }),
});

export function registerReadPurchaseOrder(
  registry: Registry,
): RegisteredCapability<typeof Input, typeof Output> {
  return registry.define({
    name: "read_purchase_order",
    title: "Read a purchase order",
    summary: "Read one purchase order for an authorized operation.",
    required_scope: PURCHASING_SCOPE,
    side_effects: ["read"],
    audit_action: "purchasing.read_purchase_order",
    data_class: "confidential",
    resource_type: RESOURCE_TYPES.purchase_order,
    resource_id_path: "purchase_order_id",
    surfaces: ["rest", "mcp", "ui", "job", "cli"],
    rest: { method: "GET", path: "/v1/purchase-orders/{purchase_order_id}", success: 200 },
    failure_states: [
      { code: "not_found", status: 404, when: "no purchase order carries that id" },
    ],
    input: Input,
    output: Output,
    handler: async (input, ctx) => {
      const row = await purchaseOrderReader(ctx.db).find(input.purchase_order_id);
      if (row === undefined) {
        throw new NotFound("purchasing.purchase_order", input.purchase_order_id);
      }
      return { purchase_order: row };
    },
  });
}
