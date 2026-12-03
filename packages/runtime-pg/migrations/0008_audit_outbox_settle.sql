-- The audit outbox's settle step (AUD-10): a quarantined row the kernel can
-- never accept is settled by an operator once the kernel has recorded the
-- settlement in its own log. The row stays, quarantined and never edited or
-- marked delivered; `settled_at` takes it out of the quarantine backlog and
-- the re-drive, `settle_reason` is the operator's reference and
-- `settle_correlation_id` the kernel's record of the settlement.
ALTER TABLE runtime.audit_outbox
  ADD COLUMN settled_at timestamptz,
  ADD COLUMN settle_reason text,
  ADD COLUMN settle_correlation_id text,
  ADD CONSTRAINT audit_outbox_settled_shape CHECK (
    settled_at IS NULL
    OR (quarantined_at IS NOT NULL AND delivered_at IS NULL AND settle_reason IS NOT NULL AND settle_correlation_id IS NOT NULL)
  );
--> statement-breakpoint
DROP INDEX runtime.idx_audit_outbox_quarantined;
--> statement-breakpoint
CREATE INDEX idx_audit_outbox_quarantined
  ON runtime.audit_outbox (staged_at, id) WHERE delivered_at IS NULL AND quarantined_at IS NOT NULL AND settled_at IS NULL;
