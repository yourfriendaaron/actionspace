/** Billing's own decision and write; purchasing facts arrive as validated data. */
import { Conflict, DomainError } from "../../../../index.js";
import { invoiceWriter } from "../../db/billing/persistence.js";
import type { IssuedInvoice } from "../../db/billing/persistence.js";

interface PurchaseOrderFact {
  id: string;
  state: "draft" | "approved" | "closed";
  total_minor: number;
}

export async function issueForApprovedPurchaseOrder(
  invoiceId: string,
  purchaseOrder: PurchaseOrderFact,
  db: unknown,
): Promise<IssuedInvoice> {
  if (purchaseOrder.state !== "approved") {
    throw new DomainError({
      code: "billing.purchase_order_not_approved",
      status: 422,
      detail: "Approve the purchase order before issuing its invoice.",
    });
  }
  const invoices = invoiceWriter(db);
  const existing = await invoices.find(invoiceId);
  if (existing !== undefined) {
    if (existing.purchase_order_id === purchaseOrder.id) return existing;
    throw new Conflict("invoice_exists", "That invoice id is already in use.");
  }
  const made = await invoices.create({
    id: invoiceId,
    purchase_order_id: purchaseOrder.id,
    amount_minor: purchaseOrder.total_minor,
  });
  // Another request took the id inside the find-then-create window: the same 409 the find reports.
  if (made === undefined) throw new Conflict("invoice_exists", "That invoice id is already in use.");
  return made;
}
