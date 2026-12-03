/**
 * The descriptor `contracts/capability.md` prints on its first page; the
 * BEGIN/END EXAMPLE region must match the contract verbatim (`test/example.test.ts`).
 */
import { z } from "zod";
import { resourceTypes } from "./descriptor.js";
import { Registry } from "./registry.js";

/** `AUTHZ-03`. */
const SCOPES = { BILLING_INVOICE_APPROVE: "billing:invoice.approve" } as const;

/** `CAP-27`. */
const RESOURCE_TYPES = resourceTypes("billing", "invoice");

const Ulid = z.string().length(26).regex(/^[0-9A-HJKMNP-TV-Z]{26}$/);

const InvoiceSchema = z.object({
  id: Ulid,
  state: z.enum(["draft", "approved", "paid"]),
  updated_at: z.string(),
});

const invoices = {
  approve: async (
    input: { invoice_id: string; expected_updated_at: string },
    _actor: string,
  ): Promise<z.infer<typeof InvoiceSchema>> => ({
    id: input.invoice_id,
    state: "approved",
    updated_at: "2026-01-01T00:00:00.000Z",
  }),
};

/** Private, so importing the example registers nothing app-wide. */
export const exampleRegistry = new Registry();
const define = exampleRegistry.define.bind(exampleRegistry);

// BEGIN EXAMPLE
export const approveInvoice = define({
  name: "approve_invoice",
  title: "Approve an invoice",
  summary: "Approve one invoice for payment.",
  required_scope: SCOPES.BILLING_INVOICE_APPROVE,
  side_effects: ["write"],
  data_class: "confidential",
  resource_type: RESOURCE_TYPES.invoice,
  resource_id_path: "invoice_id",
  concurrency: { expected_version: "expected_updated_at" },
  rest: { method: "POST", path: "/v1/invoices/{invoice_id}/approval" },
  input: z.strictObject({ invoice_id: Ulid, expected_updated_at: z.string().max(40) }),
  output: z.object({ invoice: InvoiceSchema }),
  handler: async (input, ctx) => ({ invoice: await invoices.approve(input, ctx.acting_for.sub) }),
});
// END EXAMPLE
