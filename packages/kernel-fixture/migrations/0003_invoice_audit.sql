-- The fixture's audit marks (`invoices.audit`): one row per write the
-- fixture's own audit capability leaves, so both watched types have a mark a
-- change read can answer. The fixture keeps its app migrations beside the
-- PostgreSQL app's, which the stack applies after them.
CREATE TABLE "billing"."invoice_audit" (
	"id" text PRIMARY KEY NOT NULL,
	"invoice_id" text NOT NULL,
	"note" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
