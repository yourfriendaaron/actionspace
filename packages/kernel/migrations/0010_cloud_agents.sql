-- Cloud agents (as-fsy.3): the kernel principals of their own kind that act
-- for people. An agent definition version is registered by its app at deploy
-- and keyed by the sha-256 of its canonical JSON; its grant is the committed
-- scope list (`IDN-11`) a cloud agent running it holds and nothing beyond.
-- Each cloud agent pins one definition version, has a required sponsor once
-- created, an optional maintainer, a lifecycle and a pause flag; its client
-- credentials are a `service_principal` row with the same id, so suspend,
-- revoke and the kill switch reach it as any other machine. Additions only,
-- so the release before this one keeps running while it deploys (`DATA-07`).

CREATE TABLE kernel.agent_definition (
  hash text NOT NULL,
  app text NOT NULL,
  name text NOT NULL,
  version text NOT NULL,
  definition jsonb NOT NULL,
  grant_scopes text[] NOT NULL,
  capability_mappings jsonb DEFAULT '[]'::jsonb NOT NULL,
  registered_by text NOT NULL,
  registered_at timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT agent_definition_pkey PRIMARY KEY (hash),
  CONSTRAINT uq_agent_definition_app_name_version UNIQUE (app, name, version),
  CONSTRAINT ck_agent_definition_hash CHECK (hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT ck_agent_definition_name CHECK (name ~ '^[a-z][a-z0-9_]*$')
);
--> statement-breakpoint

-- `sponsor_sub` is null only after a sponsor's departure and until a nominee
-- accepts, and the agent is paused all that time: for the departure
-- (`pause_reason = 'sponsor_left'`), or by the person's own pause it already
-- carried, which outlasts the acceptance.
CREATE TABLE kernel.cloud_agent (
  id text NOT NULL,
  definition_hash text NOT NULL,
  app text NOT NULL,
  name text NOT NULL,
  sponsor_sub text,
  maintainer_sub text,
  nominee_sub text,
  lifecycle text DEFAULT 'draft' NOT NULL,
  paused_at timestamp with time zone,
  pause_reason text,
  created_by text NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  activated_at timestamp with time zone,
  retired_at timestamp with time zone,
  CONSTRAINT cloud_agent_pkey PRIMARY KEY (id),
  CONSTRAINT cloud_agent_definition_hash_fkey FOREIGN KEY (definition_hash) REFERENCES kernel.agent_definition(hash) ON DELETE RESTRICT,
  CONSTRAINT ck_cloud_agent_lifecycle CHECK (lifecycle IN ('draft', 'active', 'retired')),
  CONSTRAINT ck_cloud_agent_pause CHECK ((paused_at IS NULL) = (pause_reason IS NULL)),
  CONSTRAINT ck_cloud_agent_pause_reason CHECK (pause_reason IS NULL OR pause_reason IN ('paused', 'sponsor_left')),
  CONSTRAINT ck_cloud_agent_sponsor CHECK (sponsor_sub IS NOT NULL OR pause_reason IS NOT NULL)
);
--> statement-breakpoint

CREATE INDEX idx_cloud_agent_sponsor_sub ON kernel.cloud_agent USING btree (sponsor_sub);
--> statement-breakpoint

CREATE INDEX idx_cloud_agent_definition_hash ON kernel.cloud_agent USING btree (definition_hash);
--> statement-breakpoint

-- A cloud agent's client credentials: one `service_principal` row with the
-- agent's id, whose scopes are its definition's committed grant and nothing
-- else, written by a function the migration owner owns so the runtime role
-- never holds a direct INSERT on the principal table (`DATA-05`). It writes a
-- new `agt_` row alone, for an agent row that names that definition, and
-- never replaces one. Its default PUBLIC EXECUTE is revoked below; the role
-- split sets its owner and grants EXECUTE.
CREATE OR REPLACE FUNCTION kernel.create_cloud_agent_principal(
  p_id text,
  p_name text,
  p_client_secret_hash text,
  p_client_secret_mac text
) RETURNS TABLE (
  id text,
  name text,
  scopes text[],
  client_secret_hash text,
  client_secret_mac text,
  revoked_at timestamp with time zone,
  suspended_at timestamp with time zone
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = kernel, pg_temp
AS $$
  INSERT INTO kernel.service_principal (id, name, scopes, client_secret_hash, client_secret_mac)
  SELECT c.id, p_name, d.grant_scopes, p_client_secret_hash, p_client_secret_mac
    FROM kernel.cloud_agent AS c
    JOIN kernel.agent_definition AS d ON d.hash = c.definition_hash
   WHERE c.id = p_id AND c.id LIKE 'agt\_%'
  ON CONFLICT (id) DO NOTHING
  RETURNING service_principal.id, service_principal.name, service_principal.scopes,
            service_principal.client_secret_hash, service_principal.client_secret_mac,
            service_principal.revoked_at, service_principal.suspended_at;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION kernel.create_cloud_agent_principal(text, text, text, text) FROM PUBLIC;
