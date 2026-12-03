-- Request records and authority envelopes (as-fsy.4). A requester's session
-- creates a request record naming the cloud agent, its app, the capability
-- set as qualified `<app>.<capability>` names, the declared read set
-- (resource types and data classes, never record lists) and an end date; it
-- snapshots the roles the request relies on, which the live check compares
-- with the requester's roles now. The kernel mints an envelope from it: the
-- agent, the mode, the request, the tenant, the same set and read set, and
-- the expiry, which only revocation shortens. An envelope only narrows the
-- request it was minted from. Additions only (`DATA-07`).

CREATE TABLE kernel.agent_request (
  id text NOT NULL,
  agent_id text NOT NULL,
  requester_sub text NOT NULL,
  app text NOT NULL,
  capabilities text[] NOT NULL,
  read_set jsonb NOT NULL,
  required_roles text[] NOT NULL,
  ends_at timestamp with time zone NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  revoked_at timestamp with time zone,
  CONSTRAINT agent_request_pkey PRIMARY KEY (id),
  CONSTRAINT agent_request_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES kernel.cloud_agent(id) ON DELETE RESTRICT,
  CONSTRAINT ck_agent_request_ends_at CHECK (ends_at > created_at)
);
--> statement-breakpoint

CREATE TABLE kernel.agent_envelope (
  id text NOT NULL,
  agent_id text NOT NULL,
  mode text NOT NULL,
  request_id text NOT NULL,
  tenant text NOT NULL,
  capabilities text[] NOT NULL,
  read_set jsonb NOT NULL,
  expires_at timestamp with time zone NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  revoked_at timestamp with time zone,
  revoked_reason text,
  CONSTRAINT agent_envelope_pkey PRIMARY KEY (id),
  CONSTRAINT agent_envelope_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES kernel.cloud_agent(id) ON DELETE RESTRICT,
  CONSTRAINT agent_envelope_request_id_fkey FOREIGN KEY (request_id) REFERENCES kernel.agent_request(id) ON DELETE RESTRICT,
  CONSTRAINT ck_agent_envelope_mode CHECK (mode IN ('on_request', 'mandated', 'own_account')),
  CONSTRAINT ck_agent_envelope_revoked CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL)),
  CONSTRAINT ck_agent_envelope_revoked_reason CHECK (revoked_reason IS NULL OR revoked_reason IN ('take_over', 'revoked'))
);
--> statement-breakpoint

CREATE INDEX idx_agent_request_agent_id ON kernel.agent_request USING btree (agent_id);
--> statement-breakpoint

CREATE INDEX idx_agent_envelope_request_id ON kernel.agent_envelope USING btree (request_id);
--> statement-breakpoint

CREATE INDEX idx_agent_envelope_agent_id ON kernel.agent_envelope USING btree (agent_id);
