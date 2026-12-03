CREATE SCHEMA "billing";
--> statement-breakpoint
CREATE SCHEMA "purchasing";
--> statement-breakpoint
CREATE TABLE "billing"."invoices" (
	"id" text PRIMARY KEY NOT NULL,
	"purchase_order_id" text NOT NULL,
	"state" text NOT NULL,
	"amount_minor" integer NOT NULL,
	"currency" char(3) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ck_invoices_state" CHECK ("billing"."invoices"."state" in ('draft', 'issued', 'void')),
	CONSTRAINT "ck_invoices_amount_minor" CHECK ("billing"."invoices"."amount_minor" >= 0)
);
--> statement-breakpoint
CREATE TABLE "purchasing"."purchase_orders" (
	"id" text PRIMARY KEY NOT NULL,
	"state" text NOT NULL,
	"supplier_ref" text NOT NULL,
	"total_minor" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ck_purchase_orders_state" CHECK ("purchasing"."purchase_orders"."state" in ('draft', 'approved', 'closed')),
	CONSTRAINT "ck_purchase_orders_total_minor" CHECK ("purchasing"."purchase_orders"."total_minor" >= 0)
);
--> statement-breakpoint
CREATE INDEX "idx_invoices_purchase_order_id" ON "billing"."invoices" USING btree ("purchase_order_id");--> statement-breakpoint
CREATE INDEX "idx_invoices_state_created_at" ON "billing"."invoices" USING btree ("state","created_at");--> statement-breakpoint
CREATE INDEX "idx_purchase_orders_state_created_at" ON "purchasing"."purchase_orders" USING btree ("state","created_at");