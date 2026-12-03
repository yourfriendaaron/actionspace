-- The app's agent leases (`CAP-32`): one row per target record a cloud
-- agent's task holds for writing, so one task writes a target at a time.
-- Rendered by runtime-pg's `renderAgentLeasesMigration`; the names match
-- `agentLeasesTables`.
--
-- A target is a `(resource_type, resource_id)`. `fence` increments on every
-- acquire, a re-acquire after a release or a wait too, and is kept when the
-- hold ends; an act commits only while its task holds the lease at the fence
-- it was given. `expires_at` is the holder's wall-clock limit; a release sets
-- it to the release time, so a row never leaves the table.
CREATE SCHEMA IF NOT EXISTS __SCHEMA__;
--> statement-breakpoint
CREATE TABLE __SCHEMA__.agent_leases (
  resource_type text NOT NULL,
  resource_id text NOT NULL,
  task_id text NOT NULL,
  fence bigint NOT NULL,
  expires_at timestamptz NOT NULL,
  CONSTRAINT pk_agent_leases PRIMARY KEY (resource_type, resource_id),
  CONSTRAINT ck_agent_leases_resource_type CHECK (resource_type <> ''),
  CONSTRAINT ck_agent_leases_resource_id CHECK (resource_id <> ''),
  CONSTRAINT ck_agent_leases_task_id CHECK (task_id <> ''),
  CONSTRAINT ck_agent_leases_fence CHECK (fence > 0)
);
--> statement-breakpoint
-- A task's leases, for its release.
CREATE INDEX idx_agent_leases_task_id
  ON __SCHEMA__.agent_leases (task_id);
