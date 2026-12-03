/** Purchasing's persistence boundary; no other domain imports this module. */
import { InternalError } from "../../../../index.js";

export interface PurchaseOrder {
  id: string;
  state: "draft" | "approved" | "closed";
  total_minor: number;
}

export interface PurchaseOrderReader {
  find(id: string): Promise<PurchaseOrder | undefined>;
}

export function purchaseOrderReader(handle: unknown): PurchaseOrderReader {
  if (
    typeof handle !== "object" || handle === null ||
    !("find" in handle) || typeof handle.find !== "function"
  ) throw new InternalError("The purchasing read adapter is not configured.");
  return handle as PurchaseOrderReader;
}
