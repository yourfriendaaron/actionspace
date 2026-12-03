-- The timer trigger's upgrade for an app whose committed agent-tasks migration
-- predates it: rendered by runtime-pg's `renderAgentTriggersTimerMigration`
-- into the same agents schema, and committed as the app's next numbered
-- migration. It widens ck_agent_triggers_kind to `agent-tasks.sql`'s list by
-- dropping and re-adding it, and creates agent_timer as that template does.
-- A new app renders `agent-tasks.sql` alone, which carries both.
ALTER TABLE __SCHEMA__.agent_triggers DROP CONSTRAINT ck_agent_triggers_kind;
--> statement-breakpoint
ALTER TABLE __SCHEMA__.agent_triggers ADD CONSTRAINT ck_agent_triggers_kind CHECK (kind IN ('record_change', 'schedule', 'mention', 'contact_message', 'timer'));
--> statement-breakpoint
CREATE TABLE __SCHEMA__.agent_timer (
  agent_sub text NOT NULL,
  app text NOT NULL,
  resource_type text NOT NULL,
  record_id text NOT NULL,
  field text NOT NULL,
  fire_at timestamptz NOT NULL,
  armed_at timestamptz NOT NULL,
  fired_at timestamptz,
  CONSTRAINT uq_agent_timer_record UNIQUE (agent_sub, resource_type, record_id, field),
  CONSTRAINT ck_agent_timer_field CHECK (field ~ '^[a-z][a-z0-9_]{0,63}$')
);
--> statement-breakpoint
CREATE INDEX idx_agent_timer_due ON __SCHEMA__.agent_timer (fire_at) WHERE fired_at IS NULL;
