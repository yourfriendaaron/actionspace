/** No cross-schema relationship; other domains read these facts through a capability. */
import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  pgSchema,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

export const purchasing = pgSchema("purchasing");

export const purchaseOrders = purchasing.table(
  "purchase_orders",
  {
    id: text("id").primaryKey(),
    state: text("state").notNull(),
    supplierRef: text("supplier_ref").notNull(),
    totalMinor: integer("total_minor").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check("ck_purchase_orders_state", sql`${table.state} in ('draft', 'approved', 'closed')`),
    check("ck_purchase_orders_total_minor", sql`${table.totalMinor} >= 0`),
    index("idx_purchase_orders_state_created_at").on(table.state, table.createdAt),
  ],
);
