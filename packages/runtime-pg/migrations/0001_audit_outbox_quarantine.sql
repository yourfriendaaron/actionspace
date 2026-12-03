-- The audit outbox's quarantine (AUD-10): a row the kernel refused for its
-- content is set aside in place, kept and never edited, out of the drain's
-- queue until an operator re-drive releases it. `quarantine_count` counts
-- every quarantine the row took, so it stays the record that the row left
-- out of order; `redriven_at` is the last release.
ALTER TABLE runtime.audit_outbox
  ADD COLUMN quarantined_at timestamptz,
  ADD COLUMN quarantine_status integer,
  ADD COLUMN quarantine_count integer DEFAULT 0 NOT NULL CHECK (quarantine_count >= 0),
  ADD COLUMN redriven_at timestamptz;
--> statement-breakpoint
DROP INDEX runtime.idx_audit_outbox_pending;
--> statement-breakpoint
CREATE INDEX idx_audit_outbox_pending
  ON runtime.audit_outbox (staged_at, id) WHERE delivered_at IS NULL AND quarantined_at IS NULL;
--> statement-breakpoint
CREATE INDEX idx_audit_outbox_quarantined
  ON runtime.audit_outbox (staged_at, id) WHERE delivered_at IS NULL AND quarantined_at IS NOT NULL;
