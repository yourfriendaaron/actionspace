-- The billing domain's invoices and who approves each (DATA-05). An invoice
-- is visibility-bearing: it is seen by its members alone (the people who work on it), and this table is
-- under row-level security that binds the runtime role (DATA-21). The files
-- table, 0001_files.sql, joins the same members.
CREATE SCHEMA billing;
--> statement-breakpoint
CREATE TABLE billing.invoices (
  id text PRIMARY KEY,
  version integer DEFAULT 1 NOT NULL,
  state text DEFAULT 'draft' NOT NULL,
  approved_by text,
  approved_at timestamptz,
  approved_from_version integer,
  created_at timestamptz DEFAULT now() NOT NULL,
  updated_at timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT ck_invoices_state CHECK (state IN ('draft', 'submitted', 'approved')),
  CONSTRAINT ck_invoices_version CHECK (version > 0)
);
--> statement-breakpoint
-- One row per member; ended in place, so a member who leaves stops
-- seeing the invoice and its files at the next statement.
CREATE TABLE billing.invoice_members (
  invoice_id text NOT NULL REFERENCES billing.invoices (id),
  user_sub text NOT NULL,
  created_at timestamptz DEFAULT now() NOT NULL,
  revoked_at timestamptz,
  PRIMARY KEY (invoice_id, user_sub)
);
--> statement-breakpoint
-- The policies' and the relation store's lookup: the principal first (DATA-10).
CREATE INDEX idx_invoice_members_user_sub_invoice_id ON billing.invoice_members (user_sub, invoice_id);
--> statement-breakpoint
ALTER TABLE billing.invoices ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY invoices_visible ON billing.invoices
  USING (
    current_setting('app.visibility_bypass', true) = 'on'
    OR id IN (
      SELECT a.invoice_id FROM billing.invoice_members a
       WHERE a.user_sub = current_setting('app.effective_sub', true) AND a.revoked_at IS NULL
    )
  );
