-- The metrics example's addition to the billing domain (DATA-05). It applies
-- after invoice-approval's 0000_invoices.sql, which creates billing.invoices
-- and its members: an invoice gains the region it is billed in and the date it
-- falls due. Both columns sit on a table under row-level security that binds
-- the runtime role (DATA-21), so a new column is seen by members alone.
ALTER TABLE billing.invoices
  ADD COLUMN region text DEFAULT 'unassigned' NOT NULL,
  ADD COLUMN due_at timestamptz;
--> statement-breakpoint
-- The metric's period and buckets read due_at (DATA-10); the partial index is
-- the overdue invoices alone, with the dimension beside the time so the group
-- is read from the index.
CREATE INDEX idx_invoices_due_at_region ON billing.invoices (due_at) INCLUDE (region) WHERE state <> 'approved';
