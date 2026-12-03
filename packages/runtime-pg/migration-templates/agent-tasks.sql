-- The app's agent tasks and their triggers (as-fsy slice 1): business
-- records of the app that runs them, never the kernel's. Rendered by
-- runtime-pg's `renderAgentTasksMigration` into the app's agents schema; the
-- names match `agentTasksTables`.
--
-- A trigger is recorded before anything starts, unique per cloud agent and
-- dedupe key, so an engine outage only delays its agent task: the drain takes
-- the undispatched ones fewest failures first, then oldest
-- (`idx_agent_triggers_pending`), so a failing trigger never holds back a
-- fresh one, and keeps each failed attempt's count and error (`ARCH-24`).
-- `source` holds identifiers only, never what the record or message says.
-- Beside them, the armed timers a timer trigger fires from.
--
-- An agent task's row keeps its plan, mode, envelope, execution profile,
-- status and read set; its steps, acts and model costs hang off it, each
-- keyed so a retried activity writes nothing twice: a step by (task, step),
-- an act by its business operation id (the `CAP-23` key), a cost by its
-- ledger reservation.
--
-- The transcript store (`ARCH-21c`): the task's model turns and tool results
-- as rows its workflow history names by id, each with the task's read set
-- when it was written as lineage, flattened into `transcript_lineage`
-- and indexed by source, so an erasure finds every row a record reached
-- with one lookup (`DATA-20`). Both tables are under row-level security: a
-- row is reachable while its task's row exists, and only the erasure role
-- deletes.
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
  -- An app whose committed agent-tasks migration predates the timer kind
  -- commits `renderAgentTriggersTimerMigration`'s upgrade, which drops and
  -- re-adds ck_agent_triggers_kind with this list and creates agent_timer.
  CONSTRAINT ck_agent_triggers_kind CHECK (kind IN ('record_change', 'schedule', 'mention', 'contact_message', 'timer')),
  CONSTRAINT ck_agent_triggers_dedupe_key CHECK (length(dedupe_key) <= 1000),
  CONSTRAINT ck_agent_triggers_attempts CHECK (attempts >= 0)
);
--> statement-breakpoint
CREATE INDEX idx_agent_triggers_pending ON __SCHEMA__.agent_triggers (attempts, recorded_at, trigger_id) WHERE dispatched_at IS NULL;
--> statement-breakpoint
-- The armed timers (`AgentTimerDeclaration`): one per cloud agent, record and
-- field, armed from the change marks the app reads (`DATA-24`). A moved time
-- replaces fire_at and clears fired_at, so the old instant never fires; a
-- deleted record's row is deleted. The tick takes the due, unfired ones
-- earliest first (`idx_agent_timer_due`) and records each one's trigger.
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
--> statement-breakpoint
CREATE TABLE __SCHEMA__.agent_tasks (
  task_id text PRIMARY KEY,
  agent_sub text NOT NULL,
  definition_hash text NOT NULL,
  mode text NOT NULL,
  envelope_id text NOT NULL,
  requester_sub text NOT NULL,
  -- The cloud agent's sponsor and maintainer when the task started: who sees its live view's outline.
  sponsor_sub text,
  maintainer_sub text,
  trigger_id text NOT NULL,
  plan text NOT NULL,
  -- `SEC-31b`: the profile of the harness the task ran under.
  execution_profile jsonb NOT NULL,
  status text DEFAULT 'pending' NOT NULL,
  status_at timestamptz DEFAULT now() NOT NULL,
  handoff jsonb,
  -- The records its acts read, `{ resource_type, id }` sorted by type, then id; `id` is `*` for a whole type.
  read_set jsonb DEFAULT '[]'::jsonb NOT NULL,
  created_at timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT ck_agent_tasks_read_set CHECK (jsonb_typeof(read_set) = 'array'),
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
--> statement-breakpoint
CREATE TABLE __SCHEMA__.transcript (
  id text PRIMARY KEY,
  task_id text NOT NULL REFERENCES __SCHEMA__.agent_tasks (task_id) ON DELETE CASCADE,
  round integer NOT NULL,
  kind text NOT NULL,
  body jsonb NOT NULL,
  created_at timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT ck_transcript_kind CHECK (kind IN ('model_turn', 'tool_result', 'finish_summary', 'handoff_text')),
  CONSTRAINT ck_transcript_round CHECK (round >= 1)
);
--> statement-breakpoint
CREATE INDEX idx_transcript_task ON __SCHEMA__.transcript (task_id);
--> statement-breakpoint
CREATE TABLE __SCHEMA__.transcript_lineage (
  transcript_id text NOT NULL REFERENCES __SCHEMA__.transcript (id) ON DELETE CASCADE,
  task_id text NOT NULL,
  source_type text NOT NULL,
  source_id text NOT NULL,
  PRIMARY KEY (transcript_id, source_type, source_id)
);
--> statement-breakpoint
-- An erasure's lookup: every row whose lineage holds an erased (type, id), or the whole type.
CREATE INDEX idx_transcript_lineage_source ON __SCHEMA__.transcript_lineage (source_type, source_id);
--> statement-breakpoint
ALTER TABLE __SCHEMA__.transcript ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY transcript_of_task ON __SCHEMA__.transcript
  USING (EXISTS (SELECT 1 FROM __SCHEMA__.agent_tasks t WHERE t.task_id = transcript.task_id))
  WITH CHECK (EXISTS (SELECT 1 FROM __SCHEMA__.agent_tasks t WHERE t.task_id = transcript.task_id));
--> statement-breakpoint
ALTER TABLE __SCHEMA__.transcript_lineage ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY transcript_lineage_of_task ON __SCHEMA__.transcript_lineage
  USING (EXISTS (SELECT 1 FROM __SCHEMA__.agent_tasks t WHERE t.task_id = transcript_lineage.task_id))
  WITH CHECK (EXISTS (SELECT 1 FROM __SCHEMA__.agent_tasks t WHERE t.task_id = transcript_lineage.task_id));
