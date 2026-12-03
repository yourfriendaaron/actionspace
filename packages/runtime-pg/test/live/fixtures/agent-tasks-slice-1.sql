-- An app's committed agent-tasks migration as slice 1 rendered it, before the
-- contact_message and timer trigger kinds, the read set and the transcript
-- store: the database `renderAgentTriggersTimerMigration`'s upgrade applies
-- on in `agent-tasks.test.ts`.
CREATE SCHEMA IF NOT EXISTS __SCHEMA__;
--> statement-breakpoint
CREATE TABLE __SCHEMA__.agent_triggers (
  trigger_id text PRIMARY KEY,
  agent_sub text NOT NULL,
  app text NOT NULL,
  kind text NOT NULL,
  dedupe_key text NOT NULL,
  source jsonb NOT NULL,
  correlation_id text NOT NULL,
  recorded_at timestamptz NOT NULL,
  dispatched_at timestamptz,
  task_id text,
  attempts integer DEFAULT 0 NOT NULL,
  last_error text,
  failed_at timestamptz,
  CONSTRAINT uq_agent_triggers_dedupe UNIQUE (agent_sub, dedupe_key),
  CONSTRAINT ck_agent_triggers_kind CHECK (kind IN ('record_change', 'schedule', 'mention')),
  CONSTRAINT ck_agent_triggers_dedupe_key CHECK (length(dedupe_key) <= 1000),
  CONSTRAINT ck_agent_triggers_attempts CHECK (attempts >= 0)
);
--> statement-breakpoint
CREATE INDEX idx_agent_triggers_pending ON __SCHEMA__.agent_triggers (recorded_at, trigger_id) WHERE dispatched_at IS NULL;
--> statement-breakpoint
CREATE TABLE __SCHEMA__.agent_tasks (
  task_id text PRIMARY KEY,
  agent_sub text NOT NULL,
  definition_hash text NOT NULL,
  mode text NOT NULL,
  envelope_id text NOT NULL,
  requester_sub text NOT NULL,
  trigger_id text NOT NULL,
  plan text NOT NULL,
  status text DEFAULT 'pending' NOT NULL,
  status_at timestamptz DEFAULT now() NOT NULL,
  handoff jsonb,
  created_at timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT ck_agent_tasks_definition_hash CHECK (definition_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT ck_agent_tasks_mode CHECK (mode IN ('on_request', 'mandated', 'own_account')),
  CONSTRAINT ck_agent_tasks_status
    CHECK (status IN ('pending', 'running', 'waiting', 'handed_off', 'stopped', 'completed', 'failed')),
  -- A handed-off task always carries what the person needs to take it on.
  CONSTRAINT ck_agent_tasks_handoff CHECK (status <> 'handed_off' OR handoff IS NOT NULL)
);
--> statement-breakpoint
CREATE INDEX idx_agent_tasks_requester ON __SCHEMA__.agent_tasks (requester_sub, status);
--> statement-breakpoint
CREATE TABLE __SCHEMA__.agent_task_steps (
  task_id text NOT NULL REFERENCES __SCHEMA__.agent_tasks (task_id) ON DELETE CASCADE,
  step integer NOT NULL,
  kind text NOT NULL,
  summary text NOT NULL,
  at timestamptz NOT NULL,
  PRIMARY KEY (task_id, step),
  CONSTRAINT ck_agent_task_steps_kind CHECK (kind IN ('model', 'tool', 'wait', 'signal')),
  CONSTRAINT ck_agent_task_steps_summary CHECK (length(summary) <= 500)
);
--> statement-breakpoint
CREATE TABLE __SCHEMA__.agent_task_acts (
  operation_id text PRIMARY KEY,
  task_id text NOT NULL REFERENCES __SCHEMA__.agent_tasks (task_id) ON DELETE CASCADE,
  capability text NOT NULL,
  outcome text NOT NULL,
  at timestamptz NOT NULL,
  CONSTRAINT ck_agent_task_acts_outcome CHECK (outcome IN ('done', 'staged', 'refused', 'held'))
);
--> statement-breakpoint
CREATE INDEX idx_agent_task_acts_task ON __SCHEMA__.agent_task_acts (task_id);
--> statement-breakpoint
CREATE TABLE __SCHEMA__.agent_task_costs (
  reservation_id text PRIMARY KEY,
  task_id text NOT NULL REFERENCES __SCHEMA__.agent_tasks (task_id) ON DELETE CASCADE,
  amount_micro bigint NOT NULL,
  currency text NOT NULL,
  CONSTRAINT ck_agent_task_costs_amount CHECK (amount_micro >= 0),
  CONSTRAINT ck_agent_task_costs_currency CHECK (currency ~ '^[A-Z]{3}$')
);
--> statement-breakpoint
CREATE INDEX idx_agent_task_costs_task ON __SCHEMA__.agent_task_costs (task_id);
