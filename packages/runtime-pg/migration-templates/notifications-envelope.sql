-- The agent-staged notification's upgrade for an app whose committed
-- notifications migration predates it (`NTF-08b`, `CAP-30b`): rendered by
-- runtime-pg's `renderNotificationsEnvelopeMigration` into the same
-- notifications schema, and committed as the app's next numbered migration.
-- It adds `envelope_id` and that envelope's cloud agent (`agent_sub`), whom
-- the drain runs the dispatch check for before sending the row; widens
-- ck_notifications_status to `notifications.sql`'s list, `held` included, by
-- dropping and re-adding it; and re-creates idx_notifications_owed so the
-- drain's owed read includes held rows. Additions only (`DATA-07`). The
-- grants `notificationTableGrants` renders insert the two columns; the app
-- pastes them into its role-split.sql again, which the runner applies after
-- this migration. A new app renders `notifications.sql` alone, which carries
-- all of it.
ALTER TABLE __SCHEMA__.notifications ADD COLUMN envelope_id text;
--> statement-breakpoint
ALTER TABLE __SCHEMA__.notifications ADD COLUMN agent_sub text;
--> statement-breakpoint
ALTER TABLE __SCHEMA__.notifications ADD CONSTRAINT ck_notifications_agent_sub CHECK (agent_sub IS NULL OR envelope_id IS NOT NULL);
--> statement-breakpoint
ALTER TABLE __SCHEMA__.notifications DROP CONSTRAINT ck_notifications_status;
--> statement-breakpoint
ALTER TABLE __SCHEMA__.notifications ADD CONSTRAINT ck_notifications_status CHECK (
  status IN ('pending', 'sent', 'indeterminate', 'quarantined', 'suppressed', 'undeliverable', 'expired', 'failed', 'held')
);
--> statement-breakpoint
DROP INDEX __SCHEMA__.idx_notifications_owed;
--> statement-breakpoint
-- The drain's read of the rows it owes, soonest first, held ones too.
CREATE INDEX idx_notifications_owed
  ON __SCHEMA__.notifications (next_attempt_at, id) WHERE status IN ('pending', 'indeterminate', 'held');
