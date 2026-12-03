/**
 * Billing tables only; a purchasing identifier is opaque, never a cross-schema
 * foreign key. The audit outbox is runtime-pg's, granted by `role-split.sql`.
 */
import { sql } from "drizzle-orm";
import {
  char,
  check,
  index,
  integer,
  pgSchema,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

export const billing = pgSchema("billing");

export const invoices = billing.table(
  "invoices",
  {
    id: text("id").primaryKey(),
    purchaseOrderId: text("purchase_order_id").notNull(),
    state: text("state").notNull(),
    amountMinor: integer("amount_minor").notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check("ck_invoices_state", sql`${table.state} in ('draft', 'issued', 'void')`),
    check("ck_invoices_amount_minor", sql`${table.amountMinor} >= 0`),
    index("idx_invoices_purchase_order_id").on(table.purchaseOrderId),
    index("idx_invoices_state_created_at").on(table.state, table.createdAt),
  ],
);
