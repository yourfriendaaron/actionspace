-- Drizzle custom migration: PostgreSQL owns updated_at, not an application
-- clock. Keep one function per domain schema so neither runtime role needs
-- EXECUTE on an object owned by another domain.

CREATE FUNCTION "billing"."maintain_updated_at"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
BEGIN
  NEW.updated_at = statement_timestamp();
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "trg_invoices_updated_at"
BEFORE UPDATE ON "billing"."invoices"
FOR EACH ROW EXECUTE FUNCTION "billing"."maintain_updated_at"();
--> statement-breakpoint
CREATE FUNCTION "purchasing"."maintain_updated_at"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
BEGIN
  NEW.updated_at = statement_timestamp();
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "trg_purchase_orders_updated_at"
BEFORE UPDATE ON "purchasing"."purchase_orders"
FOR EACH ROW EXECUTE FUNCTION "purchasing"."maintain_updated_at"();
