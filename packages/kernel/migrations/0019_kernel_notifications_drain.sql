-- The kernel's notifications domain takes the columns and status of
-- runtime-pg's template, so the template's drain store
-- (`createPgNotificationDrainStore`) runs over it on the kernel's tick
-- (`drain_kernel_notifications`, `NTF-08`). The kernel stages no row under an
-- agent's envelope, so `envelope_id` and `agent_sub` stay null and no kernel
-- row is ever `held`; the store reads both. Additions only (`DATA-07`): the
-- release before this one writes neither column.
ALTER TABLE kernel.notifications ADD COLUMN envelope_id text;
--> statement-breakpoint
ALTER TABLE kernel.notifications ADD COLUMN agent_sub text;
--> statement-breakpoint
ALTER TABLE kernel.notifications ADD CONSTRAINT ck_notifications_agent_sub CHECK (agent_sub IS NULL OR envelope_id IS NOT NULL);
--> statement-breakpoint
ALTER TABLE kernel.notifications DROP CONSTRAINT ck_notifications_status;
--> statement-breakpoint
ALTER TABLE kernel.notifications ADD CONSTRAINT ck_notifications_status CHECK (
  status IN ('pending', 'sent', 'indeterminate', 'quarantined', 'suppressed', 'undeliverable', 'expired', 'failed', 'held')
);
--> statement-breakpoint
-- The drain's read of the rows it owes, soonest first.
DROP INDEX kernel.idx_notifications_owed;
--> statement-breakpoint
CREATE INDEX idx_notifications_owed
  ON kernel.notifications (next_attempt_at, id) WHERE status IN ('pending', 'indeterminate', 'held');
