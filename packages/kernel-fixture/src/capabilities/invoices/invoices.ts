/**
 * The fixture app's capabilities: the one list and the two writes a screen
 * shows, and the change read every adopter registers (`CAP-29`). The handlers
 * are the app's own SQL on the PostgreSQL app's `billing.invoices` and the
 * fixture's `billing.invoice_audit`.
 */

import { defineListChanges, listInput, listOutput, NotFound, pageResult, pageWindow, Registry } from "@yourfriendaaron/capability";
import type { ChangeMarkReader } from "@yourfriendaaron/capability";
import type { Queryable } from "@yourfriendaaron/runtime-pg";
import { z } from "zod";

/** The resource type the invoices list and the change read share (`CAP-27`). */
export const INVOICE_RESOURCE_TYPE = "billing.invoice";
/** The audit marks' own resource type, watched beside the invoices. */
export const INVOICE_AUDIT_RESOURCE_TYPE = "billing.invoice_audit";
export const INVOICES_READ_SCOPE = "invoices:read";
export const INVOICES_WRITE_SCOPE = "invoices:write";
export const INVOICES_AUDIT_SCOPE = "invoices:audit";

const invoice = z.strictObject({
  id: z.string(),
  // The invoice's human-readable reference; its purchase-order identifier stays in the payload.
  reference: z.string(),
  purchase_order_id: z.string(),
  state: z.string(),
  amount_minor: z.number(),
  currency: z.string(),
  created_at: z.string(),
});

const invoiceAudit = z.strictObject({
  id: z.string(),
  invoice_id: z.string(),
  note: z.string(),
  created_at: z.string(),
});

interface InvoiceRow {
  id: string;
  purchase_order_id: string;
  state: string;
  amount_minor: number;
  currency: string;
  created_at: Date | string;
}

function view(row: Record<string, unknown>): z.infer<typeof invoice> {
  const typed = row as unknown as InvoiceRow;
  return {
    id: typed.id,
    reference: typed.purchase_order_id,
    purchase_order_id: typed.purchase_order_id,
    state: typed.state,
    amount_minor: Number(typed.amount_minor),
    currency: typed.currency,
    created_at: typed.created_at instanceof Date ? typed.created_at.toISOString() : String(typed.created_at),
  };
}

const ListInvoicesInput = listInput({ sort: ["created_at"] });
const ListInvoicesOutput = listOutput(invoice);
const ListAuditInput = listInput({ sort: ["id"] });
const ListAuditOutput = listOutput(z.strictObject({ id: z.string() }));

/** The registry the fixture app serves: its lists, its write and the change read. */
export function createInvoicesRegistry(changes: ChangeMarkReader): Registry {
  const registry = new Registry();

  registry.define({
    name: "list_invoices",
    title: "List invoices",
    summary: "The invoices on the billing schema, newest first.",
    required_scope: INVOICES_READ_SCOPE,
    // A poll of a visible list is non-sensitive, high-frequency read (`AUD-05`, `CAP-09`).
    audit: "none",
    audit_action: "billing.list_invoices",
    side_effects: ["read"],
    confirmed_by: "none",
    data_class: "internal",
    resource_type: INVOICE_RESOURCE_TYPE,
    surfaces: ["rest"],
    rest: { method: "GET", path: "/v1/invoices" },
    input: ListInvoicesInput,
    output: ListInvoicesOutput,
    handler: async (input, ctx) => {
      const db = ctx.db as Queryable;
      const { limit, offset } = pageWindow(input);
      const ascending = input.order === "asc";
      const total = await db.query("SELECT count(*)::int AS n FROM billing.invoices");
      const page = await db.query(
        ascending
          ? `SELECT id, purchase_order_id, state, amount_minor, currency, created_at
               FROM billing.invoices
              ORDER BY created_at ASC, id ASC
              LIMIT $1 OFFSET $2`
          : `SELECT id, purchase_order_id, state, amount_minor, currency, created_at
               FROM billing.invoices
              ORDER BY created_at DESC, id DESC
              LIMIT $1 OFFSET $2`,
        [limit, offset],
      );
      return pageResult(input, page.rows.map(view), Number(total.rows[0]?.["n"] ?? 0));
    },
  });

  registry.define({
    name: "list_invoice_audit",
    title: "List invoice audit marks",
    summary: "The invoice audit marks the fixture's own writes leave.",
    required_scope: INVOICES_AUDIT_SCOPE,
    // The audit marks are still read without an audit row of their own (`AUD-05`).
    audit: "none",
    audit_action: "billing.list_invoice_audit",
    side_effects: ["read"],
    confirmed_by: "none",
    data_class: "internal",
    resource_type: INVOICE_AUDIT_RESOURCE_TYPE,
    surfaces: ["rest"],
    rest: { method: "GET", path: "/v1/invoice-audit" },
    input: ListAuditInput,
    output: ListAuditOutput,
    handler: async (input, ctx) => {
      const db = ctx.db as Queryable;
      const { limit, offset } = pageWindow(input);
      const total = await db.query("SELECT count(*)::int AS n FROM billing.invoice_audit");
      const page = await db.query(
        `SELECT id
           FROM billing.invoice_audit
          ORDER BY id ASC
          LIMIT $1 OFFSET $2`,
        [limit, offset],
      );
      return pageResult(input, page.rows.map((row) => ({ id: String(row["id"]) })), Number(total.rows[0]?.["n"] ?? 0));
    },
  });

  registry.define({
    name: "create_invoice",
    title: "Create an invoice",
    summary: "Write one invoice in the draft state.",
    required_scope: INVOICES_WRITE_SCOPE,
    audit_action: "billing.create_invoice",
    side_effects: ["write"],
    // The form's second press, or a retry after no answer, is the same invoice (`CAP-23`).
    idempotency: "key",
    confirmed_by: "none",
    data_class: "internal",
    resource_type: INVOICE_RESOURCE_TYPE,
    resource_id: ({ output }) => output.id,
    surfaces: ["rest"],
    rest: { method: "POST", path: "/v1/invoices", success: 201 },
    input: z.strictObject({
      purchase_order_id: z.string().min(1).max(64),
      amount_minor: z.number().int().min(0).max(2_000_000_000),
      currency: z.string().max(3).regex(/^[A-Z]{3}$/, "a currency is three upper-case letters"),
    }),
    output: invoice,
    handler: async (input, ctx) => {
      const db = ctx.db as Queryable;
      const id = `inv_${crypto.randomUUID()}`;
      const result = await db.query(
        `INSERT INTO billing.invoices (id, purchase_order_id, state, amount_minor, currency)
         VALUES ($1, $2, 'draft', $3, $4)
         RETURNING id, purchase_order_id, state, amount_minor, currency, created_at`,
        [id, input.purchase_order_id, input.amount_minor, input.currency],
      );
      const row = result.rows[0];
      if (row === undefined) throw new Error("the invoice insert answered no row");
      return view(row);
    },
  });

  registry.define({
    name: "record_invoice_audit",
    title: "Record an invoice audit mark",
    summary: "Write one audit mark against an invoice.",
    required_scope: INVOICES_WRITE_SCOPE,
    audit_action: "billing.record_invoice_audit",
    side_effects: ["write"],
    confirmed_by: "none",
    data_class: "internal",
    resource_type: INVOICE_AUDIT_RESOURCE_TYPE,
    resource_id: ({ output }) => output.id,
    surfaces: ["rest"],
    rest: { method: "POST", path: "/v1/invoice-audit", success: 201 },
    failure_states: [{ code: "not_found", status: 404, when: "The invoice is not recorded." }],
    input: z.strictObject({
      invoice_id: z.string().min(1).max(200),
      note: z.string().min(1).max(500),
    }),
    output: invoiceAudit,
    handler: async (input, ctx) => {
      const db = ctx.db as Queryable;
      const id = `aud_${crypto.randomUUID()}`;
      const result = await db.query(
        `INSERT INTO billing.invoice_audit (id, invoice_id, note)
         SELECT $1, invoices.id, $3 FROM billing.invoices WHERE invoices.id = $2
         RETURNING id, invoice_id, note, created_at`,
        [id, input.invoice_id, input.note],
      );
      const row = result.rows[0];
      if (row === undefined) throw new NotFound(INVOICE_RESOURCE_TYPE, input.invoice_id);
      return {
        id: String(row["id"]),
        invoice_id: String(row["invoice_id"]),
        note: String(row["note"]),
        created_at: row["created_at"] instanceof Date ? row["created_at"].toISOString() : String(row["created_at"]),
      };
    },
  });

  defineListChanges({
    watch: [
      { resource_type: INVOICE_RESOURCE_TYPE, read_scope: INVOICES_READ_SCOPE },
      { resource_type: INVOICE_AUDIT_RESOURCE_TYPE, read_scope: INVOICES_AUDIT_SCOPE },
    ],
    changes,
    registry,
  });
  return registry;
}
