/** Billing's persistence boundary; its handle has no purchasing methods. */
import { InternalError } from "../../../../index.js";

export interface IssuedInvoice {
  id: string;
  purchase_order_id: string;
  amount_minor: number;
  state: "issued";
}

export interface InvoiceWriter {
  find(id: string): Promise<IssuedInvoice | undefined>;
  /** `undefined` where the id is already taken: the duplicate key is reported, never thrown, so the find-then-create window closes in the domain. */
  create(input: Omit<IssuedInvoice, "state">): Promise<IssuedInvoice | undefined>;
}

export function invoiceWriter(handle: unknown): InvoiceWriter {
  if (
    typeof handle !== "object" || handle === null ||
    !("find" in handle) || typeof handle.find !== "function" ||
    !("create" in handle) || typeof handle.create !== "function"
  ) throw new InternalError("The billing write adapter is not configured.");
  return handle as InvoiceWriter;
}
