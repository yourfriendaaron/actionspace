-- An agent-staged notification (`NTF-08b`, `CAP-30b`): a row an agent
-- invocation staged carries its `envelope_id` and that envelope's cloud agent
-- (`agent_sub`), whom the drain runs the dispatch check for before sending it.
-- A failed check moves it to `held`, re-checked and sent or handed off as a
-- held effect is; a held row has no `outcome_at`, and the drain's owed read
-- includes it. Additions only (`DATA-07`).

ALTER TABLE notifications.notifications ADD COLUMN envelope_id text;
--> statement-breakpoint
ALTER TABLE notifications.notifications ADD COLUMN agent_sub text;
--> statement-breakpoint
ALTER TABLE notifications.notifications ADD CONSTRAINT ck_notifications_agent_sub CHECK (agent_sub IS NULL OR envelope_id IS NOT NULL);
--> statement-breakpoint
ALTER TABLE notifications.notifications DROP CONSTRAINT ck_notifications_status;
--> statement-breakpoint
ALTER TABLE notifications.notifications ADD CONSTRAINT ck_notifications_status CHECK (
  status IN ('pending', 'sent', 'indeterminate', 'quarantined', 'suppressed', 'undeliverable', 'expired', 'failed', 'held')
);
--> statement-breakpoint
DROP INDEX notifications.idx_notifications_owed;
--> statement-breakpoint
-- The drain's read of the rows it owes, soonest first, held ones too.
CREATE INDEX idx_notifications_owed
  ON notifications.notifications (next_attempt_at, id) WHERE status IN ('pending', 'indeterminate', 'held');
