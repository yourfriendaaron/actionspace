/**
 * The invoice's declared erasure path (`DATA-20`, `DATA-23`): `erase_invoice`
 * hard-deletes the invoice, its members, its files' rows and their search
 * entries in one unit, and stages each file's object deletion, which step 7b
 * sends once the unit commits (`DATA-14`). A deletion that fails there leaves
 * an object no row holds, which the next files prune deletes
 * (`jobs/prune-invoice-files.ts`); the store's noncurrent versions expire
 * after that, within `ERASED_FILE_WINDOW_SECONDS` of the erasure.
 *
 * Off `mcp` (`CAP-15`(b)): a hard delete keeps nothing to restore from.
 */
import { z } from "zod";
import { NotFound } from "../../index.js";
import type { RegisteredCapability, Registry } from "../../index.js";
import { INVOICE_VISIBILITY, RESOURCE_TYPES, SCOPES, Ulid } from "./capability.js";
import type { InvoiceFilePorts } from "./files.js";
import type { InvoiceRecords } from "./persistence.js";
import { objectDeletionEffect } from "./scanning.js";

/** The audit row's entry counting the erased invoice's files. */
export const FILES_ERASED_KEY = "billing.files_erased";

const EraseInput = z.strictObject({ invoice_id: Ulid });
const EraseOutput = z.object({
  erased: z.object({ invoice_id: z.string(), files: z.number().int().min(0) }),
});

export function defineInvoiceErasure(
  registry: Registry,
  ports: InvoiceFilePorts & { invoices: InvoiceRecords },
): RegisteredCapability {
  const eraseInvoice = registry.define({
    name: "erase_invoice",
    title: "Erase an invoice",
    summary:
      "Erase an invoice for good: the invoice, who works on it, and every file attached to it, stored copies included. " +
      "A download link already handed out stops working at once.",
    required_scope: SCOPES.INVOICE_ERASE,
    visibility: INVOICE_VISIBILITY,
    side_effects: ["write", "destructive", "external"],
    data_class: "confidential",
    resource_type: RESOURCE_TYPES.invoice,
    resource_id_path: "invoice_id",
    concurrency: { none: true, reason: "an erasure removes the invoice whatever version it holds" },
    reversal: { none: true, reason: "an erasure keeps nothing to restore from" },
    surfaces: ["rest", "ui", "cli"],
    rest: { method: "POST", path: "/v1/invoices/{invoice_id}/erasure" },
    failure_states: [{ code: "not_found", status: 404, when: "no invoice carries that id, or the caller is not one of its members" }],
    input: EraseInput,
    output: EraseOutput,
    handler: async (input, ctx) => {
      const tx = { handle: ctx.db };
      // The files first: their row-level security reads the members the invoice's erasure removes.
      const files = await ports.files.erase(tx, { governing: { type: RESOURCE_TYPES.invoice, id: input.invoice_id } });
      if (!(await ports.invoices.erase(tx, input.invoice_id))) throw new NotFound(RESOURCE_TYPES.invoice, input.invoice_id);
      // DATA-14: each object goes after this unit commits.
      for (const key of files.object_keys) await ctx.dispatch(await objectDeletionEffect(key));
      ctx.auditExtra(FILES_ERASED_KEY, files.erased);
      return { erased: { invoice_id: input.invoice_id, files: files.erased } };
    },
  });
  return eraseInvoice as unknown as RegisteredCapability;
}
