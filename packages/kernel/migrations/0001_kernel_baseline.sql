-- The kernel's schema, `kernel`, as one file: every table, sequence, index
-- and constraint the package owns, and the rows the chain head and the spend
-- policy start from (`DATA-03`). Applied on an empty database, it runs as any
-- migration. On a database whose kernel schema an earlier history already
-- built, the runner adopts it instead (`applyMigrations` with `baseline`): it
-- is recorded as applied without running, only when every owned table, index
-- and constraint equals `../baseline/0001_kernel_baseline.objects.json`, which
-- `describeSchemaObjects` reads after this file ran on an empty database.
-- Any difference refuses the run before any DDL.
--
-- Not owned, and never read by the adoption: the audit log's monthly
-- partitions (the five below are the first; `partition-ahead` provisions the
-- rest, so a live database holds others), and any table a host keeps in the
-- same schema for its own app.
--
-- Two checks admit one app name, the one the schema this file was taken from
-- binds its services and policy receipts to (`ck_service_app_binding_app`,
-- `ck_spend_policy_sync_app`); adoption compares them byte for byte, so they
-- stand here as that schema has them, and `0004_app_name_checks.sql` drops
-- both.
--
-- Grants, policies on roles and ownership are not here: they are the role
-- split's (`role-split.sql`), which `migrateKernel` renders for the role names
-- the composition passes and applies after the numbered files on every run
-- (`DATA-05`).

CREATE SCHEMA IF NOT EXISTS kernel;
--> statement-breakpoint
CREATE TABLE kernel.app (
    id text NOT NULL,
    name text NOT NULL,
    audience text NOT NULL,
    redirect_uris text[] DEFAULT '{}'::text[] NOT NULL,
    is_agent_client boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    client_secret_hash text,
    client_secret_mac text,
    CONSTRAINT ck_app_client_secret_mac CHECK (((client_secret_mac IS NULL) OR ((client_secret_hash IS NOT NULL) AND (client_secret_mac ~~ 'hmac-sha256$%'::text))))
);
--> statement-breakpoint
CREATE TABLE kernel.audit_anchors (
    period text NOT NULL,
    head_seq bigint NOT NULL,
    head_hash text NOT NULL,
    rows bigint NOT NULL,
    anchored_at timestamp with time zone DEFAULT now() NOT NULL,
    exported_at timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE kernel.audit_chain_head (
    id integer NOT NULL,
    head_seq bigint NOT NULL,
    head_hash text NOT NULL
);
--> statement-breakpoint
CREATE SEQUENCE kernel.audit_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;
--> statement-breakpoint
CREATE TABLE kernel.audit_log (
    id text NOT NULL,
    ts timestamp with time zone NOT NULL,
    app text NOT NULL,
    action text NOT NULL,
    envelope jsonb NOT NULL,
    seq bigint DEFAULT nextval('kernel.audit_seq'::regclass) NOT NULL,
    prev_hash text NOT NULL,
    hash text NOT NULL,
    CONSTRAINT ck_audit_log_ts_epoch_positive CHECK ((ts > '1970-01-01 00:00:00+00'::timestamp with time zone))
)
PARTITION BY RANGE (ts);
--> statement-breakpoint
CREATE TABLE kernel.audit_log_2026_09 PARTITION OF kernel.audit_log
  FOR VALUES FROM ('2026-09-01 00:00:00+00') TO ('2026-10-01 00:00:00+00');
--> statement-breakpoint
CREATE TABLE kernel.audit_log_2026_10 PARTITION OF kernel.audit_log
  FOR VALUES FROM ('2026-10-01 00:00:00+00') TO ('2026-11-01 00:00:00+00');
--> statement-breakpoint
CREATE TABLE kernel.audit_log_2026_11 PARTITION OF kernel.audit_log
  FOR VALUES FROM ('2026-11-01 00:00:00+00') TO ('2026-12-01 00:00:00+00');
--> statement-breakpoint
CREATE TABLE kernel.audit_log_2026_12 PARTITION OF kernel.audit_log
  FOR VALUES FROM ('2026-12-01 00:00:00+00') TO ('2027-01-01 00:00:00+00');
--> statement-breakpoint
CREATE TABLE kernel.audit_log_2027_01 PARTITION OF kernel.audit_log
  FOR VALUES FROM ('2027-01-01 00:00:00+00') TO ('2027-02-01 00:00:00+00');
--> statement-breakpoint
CREATE TABLE kernel.audit_retention_flags (
    flag text NOT NULL,
    set_at timestamp with time zone DEFAULT now() NOT NULL,
    set_by text NOT NULL
);
--> statement-breakpoint
CREATE TABLE kernel.authorization_code (
    code_hash text NOT NULL,
    client_id text NOT NULL,
    subject text NOT NULL,
    redirect_uri text NOT NULL,
    code_challenge text NOT NULL,
    code_challenge_method text DEFAULT 'S256'::text NOT NULL,
    resource text NOT NULL,
    granted_scopes text[] DEFAULT '{}'::text[] NOT NULL,
    issued_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    redeemed_at timestamp with time zone,
    consumed_at timestamp with time zone,
    CONSTRAINT ck_authorization_code_challenge_method CHECK ((code_challenge_method = 'S256'::text))
);
--> statement-breakpoint
CREATE TABLE kernel.budget_spend (
    capability text NOT NULL,
    principal_sub text NOT NULL,
    window_day date NOT NULL,
    currency text NOT NULL,
    amount numeric DEFAULT 0 NOT NULL,
    CONSTRAINT ck_budget_spend_amount CHECK ((amount >= (0)::numeric))
);
--> statement-breakpoint
CREATE TABLE kernel.budget_spend_report (
    app text NOT NULL,
    capability text NOT NULL,
    principal_sub text NOT NULL,
    window_day date NOT NULL,
    currency text NOT NULL,
    amount numeric DEFAULT 0 NOT NULL,
    budget_subject text DEFAULT 'unreported'::text NOT NULL,
    bucket text DEFAULT 'unreported'::text NOT NULL,
    CONSTRAINT ck_budget_spend_report_amount CHECK ((amount >= (0)::numeric)),
    CONSTRAINT ck_budget_spend_report_bucket CHECK ((bucket = ANY (ARRAY['chat'::text, 'background'::text, 'unallocated'::text, 'unreported'::text]))),
    CONSTRAINT ck_budget_spend_report_dimensions CHECK (((budget_subject = 'unreported'::text) = (bucket = 'unreported'::text))),
    CONSTRAINT ck_budget_spend_report_unallocated CHECK (((budget_subject = 'unallocated'::text) = (bucket = 'unallocated'::text)))
);
--> statement-breakpoint
CREATE TABLE kernel.consent (
    subject text NOT NULL,
    client_id text NOT NULL,
    granted_scopes text[] DEFAULT '{}'::text[] NOT NULL,
    granted_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE kernel.frozen_capability (
    name text NOT NULL,
    frozen_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE kernel.idempotency_key (
    capability text NOT NULL,
    principal_sub text NOT NULL,
    key text NOT NULL,
    intent_hash text NOT NULL,
    claim_token text NOT NULL,
    status text DEFAULT 'in_flight'::text NOT NULL,
    output jsonb,
    claimed_at timestamp with time zone DEFAULT now() NOT NULL,
    lease_expires_at timestamp with time zone,
    completed_at timestamp with time zone,
    unobserved jsonb,
    CONSTRAINT ck_idempotency_key_status CHECK ((status = ANY (ARRAY['in_flight'::text, 'completed'::text])))
);
--> statement-breakpoint
CREATE TABLE kernel.kernel_user (
    subject text NOT NULL,
    idp_sub text NOT NULL,
    email text NOT NULL,
    display_name text,
    first_seen_at timestamp with time zone DEFAULT now() NOT NULL,
    last_seen_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE kernel.rate_limit_admit (
    id bigint NOT NULL,
    capability text NOT NULL,
    principal_sub text NOT NULL,
    admitted_at timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE kernel.rate_limit_admit ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME kernel.rate_limit_admit_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);
--> statement-breakpoint
CREATE TABLE kernel.refresh_family_revocation (
    family_id text NOT NULL,
    reason text NOT NULL,
    revoked_at timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE kernel.refresh_token (
    id text NOT NULL,
    family_id text NOT NULL,
    token_hash text NOT NULL,
    subject text NOT NULL,
    client_id text NOT NULL,
    granted_scopes text[] DEFAULT '{}'::text[] NOT NULL,
    resource text NOT NULL,
    issued_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    last_redeemed_at timestamp with time zone,
    retired_at timestamp with time zone,
    revoked_at timestamp with time zone,
    revoked_reason text
);
--> statement-breakpoint
CREATE TABLE kernel.role (
    id text NOT NULL,
    app_id text NOT NULL,
    name text NOT NULL,
    default_scopes text[] DEFAULT '{}'::text[] NOT NULL
);
--> statement-breakpoint
CREATE TABLE kernel.service_app_binding (
    service_id text NOT NULL,
    app_name text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT ck_service_app_binding_app CHECK ((app_name = 'desk'::text))
);
--> statement-breakpoint
CREATE TABLE kernel.service_principal (
    id text NOT NULL,
    name text NOT NULL,
    scopes text[] DEFAULT '{}'::text[] NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    revoked_at timestamp with time zone,
    client_secret_hash text,
    client_secret_mac text,
    CONSTRAINT ck_service_principal_client_secret_mac CHECK (((client_secret_mac IS NULL) OR ((client_secret_hash IS NOT NULL) AND (client_secret_mac ~~ 'hmac-sha256$%'::text))))
);
--> statement-breakpoint
CREATE TABLE kernel.signing_key (
    id text NOT NULL,
    key_id text NOT NULL,
    algorithm text DEFAULT 'RS256'::text NOT NULL,
    public_key_jwk jsonb NOT NULL,
    private_encrypted text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    activated_at timestamp with time zone,
    retired_at timestamp with time zone,
    CONSTRAINT ck_signing_key_algorithm CHECK ((algorithm = 'RS256'::text)),
    CONSTRAINT ck_signing_key_status CHECK ((status = ANY (ARRAY['active'::text, 'retired'::text, 'pending'::text])))
);
--> statement-breakpoint
CREATE TABLE kernel.spend_policy_default (
    bucket text NOT NULL,
    currency text NOT NULL,
    amount numeric(20,6) NOT NULL,
    revision bigint NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    updated_by text NOT NULL,
    CONSTRAINT ck_spend_policy_default_amount CHECK ((amount >= (0)::numeric)),
    CONSTRAINT ck_spend_policy_default_bucket CHECK ((bucket = ANY (ARRAY['chat'::text, 'background'::text]))),
    CONSTRAINT ck_spend_policy_default_currency CHECK ((currency = 'USD'::text))
);
--> statement-breakpoint
CREATE TABLE kernel.spend_policy_head (
    id text NOT NULL,
    revision bigint DEFAULT 0 NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    CONSTRAINT ck_spend_policy_head_singleton CHECK ((id = 'policy'::text))
);
--> statement-breakpoint
CREATE TABLE kernel.spend_policy_override (
    subject text NOT NULL,
    bucket text NOT NULL,
    currency text NOT NULL,
    amount numeric(20,6) NOT NULL,
    revision bigint NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    updated_by text NOT NULL,
    CONSTRAINT ck_spend_policy_override_amount CHECK ((amount >= (0)::numeric)),
    CONSTRAINT ck_spend_policy_override_bucket CHECK ((bucket = ANY (ARRAY['chat'::text, 'background'::text]))),
    CONSTRAINT ck_spend_policy_override_currency CHECK ((currency = 'USD'::text))
);
--> statement-breakpoint
CREATE TABLE kernel.spend_policy_sync (
    app_name text NOT NULL,
    persisted_revision bigint DEFAULT 0 NOT NULL,
    persisted_at timestamp with time zone,
    updated_at timestamp with time zone NOT NULL,
    CONSTRAINT ck_spend_policy_sync_app CHECK ((app_name = 'desk'::text))
);
--> statement-breakpoint
CREATE TABLE kernel.user_app_role (
    user_subject text NOT NULL,
    app_id text NOT NULL,
    role_id text NOT NULL,
    granted_by text NOT NULL,
    granted_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE kernel.app
    ADD CONSTRAINT app_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE kernel.audit_anchors
    ADD CONSTRAINT audit_anchors_pkey PRIMARY KEY (period);
--> statement-breakpoint
ALTER TABLE kernel.audit_chain_head
    ADD CONSTRAINT audit_chain_head_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE kernel.audit_log
    ADD CONSTRAINT pk_audit_log_id_ts PRIMARY KEY (id, ts);
--> statement-breakpoint
ALTER TABLE kernel.audit_log
    ADD CONSTRAINT uq_audit_log_seq UNIQUE (seq, ts);
--> statement-breakpoint
ALTER TABLE kernel.audit_retention_flags
    ADD CONSTRAINT audit_retention_flags_pkey PRIMARY KEY (flag);
--> statement-breakpoint
ALTER TABLE kernel.authorization_code
    ADD CONSTRAINT authorization_code_pkey PRIMARY KEY (code_hash);
--> statement-breakpoint
ALTER TABLE kernel.budget_spend
    ADD CONSTRAINT budget_spend_pkey PRIMARY KEY (capability, principal_sub, window_day, currency);
--> statement-breakpoint
ALTER TABLE kernel.budget_spend_report
    ADD CONSTRAINT budget_spend_report_pkey PRIMARY KEY (app, capability, principal_sub, budget_subject, bucket, window_day, currency);
--> statement-breakpoint
ALTER TABLE kernel.consent
    ADD CONSTRAINT consent_pkey PRIMARY KEY (subject, client_id);
--> statement-breakpoint
ALTER TABLE kernel.frozen_capability
    ADD CONSTRAINT frozen_capability_pkey PRIMARY KEY (name);
--> statement-breakpoint
ALTER TABLE kernel.idempotency_key
    ADD CONSTRAINT idempotency_key_pkey PRIMARY KEY (capability, principal_sub, key);
--> statement-breakpoint
ALTER TABLE kernel.kernel_user
    ADD CONSTRAINT kernel_user_pkey PRIMARY KEY (subject);
--> statement-breakpoint
ALTER TABLE kernel.rate_limit_admit
    ADD CONSTRAINT rate_limit_admit_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE kernel.refresh_family_revocation
    ADD CONSTRAINT refresh_family_revocation_pkey PRIMARY KEY (family_id);
--> statement-breakpoint
ALTER TABLE kernel.refresh_token
    ADD CONSTRAINT refresh_token_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE kernel.role
    ADD CONSTRAINT role_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE kernel.service_app_binding
    ADD CONSTRAINT service_app_binding_pkey PRIMARY KEY (service_id);
--> statement-breakpoint
ALTER TABLE kernel.service_principal
    ADD CONSTRAINT service_principal_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE kernel.signing_key
    ADD CONSTRAINT signing_key_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE kernel.spend_policy_default
    ADD CONSTRAINT spend_policy_default_pkey PRIMARY KEY (bucket);
--> statement-breakpoint
ALTER TABLE kernel.spend_policy_head
    ADD CONSTRAINT spend_policy_head_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE kernel.spend_policy_override
    ADD CONSTRAINT spend_policy_override_pkey PRIMARY KEY (subject, bucket);
--> statement-breakpoint
ALTER TABLE kernel.spend_policy_sync
    ADD CONSTRAINT spend_policy_sync_pkey PRIMARY KEY (app_name);
--> statement-breakpoint
ALTER TABLE kernel.app
    ADD CONSTRAINT uq_app_name UNIQUE (name);
--> statement-breakpoint
ALTER TABLE kernel.kernel_user
    ADD CONSTRAINT uq_kernel_user_idp_sub UNIQUE (idp_sub);
--> statement-breakpoint
ALTER TABLE kernel.refresh_token
    ADD CONSTRAINT uq_refresh_token_token_hash UNIQUE (token_hash);
--> statement-breakpoint
ALTER TABLE kernel.role
    ADD CONSTRAINT uq_role_app_name UNIQUE (app_id, name);
--> statement-breakpoint
ALTER TABLE kernel.signing_key
    ADD CONSTRAINT uq_signing_key_key_id UNIQUE (key_id);
--> statement-breakpoint
ALTER TABLE kernel.user_app_role
    ADD CONSTRAINT user_app_role_pkey PRIMARY KEY (user_subject, app_id, role_id, granted_by);
--> statement-breakpoint
CREATE INDEX idx_audit_log_app_action ON kernel.audit_log USING btree (app, action);
--> statement-breakpoint
CREATE INDEX idx_audit_log_correlation_id ON kernel.audit_log USING btree ((((envelope -> 'request'::text) ->> 'correlation_id'::text)));
--> statement-breakpoint
CREATE INDEX idx_audit_log_principal_sub ON kernel.audit_log USING btree ((((envelope -> 'principal'::text) ->> 'sub'::text)));
--> statement-breakpoint
CREATE INDEX idx_audit_log_ts ON kernel.audit_log USING btree (ts);
--> statement-breakpoint
CREATE INDEX idx_audit_anchors_anchored_at ON kernel.audit_anchors USING btree (anchored_at);
--> statement-breakpoint
CREATE INDEX idx_authorization_code_client_id ON kernel.authorization_code USING btree (client_id);
--> statement-breakpoint
CREATE INDEX idx_authorization_code_expires_at ON kernel.authorization_code USING btree (expires_at);
--> statement-breakpoint
CREATE INDEX idx_authorization_code_subject ON kernel.authorization_code USING btree (subject);
--> statement-breakpoint
CREATE INDEX idx_consent_client_id ON kernel.consent USING btree (client_id);
--> statement-breakpoint
CREATE INDEX idx_rate_limit_admit_window ON kernel.rate_limit_admit USING btree (capability, principal_sub, admitted_at);
--> statement-breakpoint
CREATE INDEX idx_refresh_token_client_id ON kernel.refresh_token USING btree (client_id);
--> statement-breakpoint
CREATE INDEX idx_refresh_token_expires_at ON kernel.refresh_token USING btree (expires_at);
--> statement-breakpoint
CREATE INDEX idx_refresh_token_family_id ON kernel.refresh_token USING btree (family_id);
--> statement-breakpoint
CREATE INDEX idx_refresh_token_subject ON kernel.refresh_token USING btree (subject);
--> statement-breakpoint
CREATE INDEX idx_role_app_id ON kernel.role USING btree (app_id);
--> statement-breakpoint
CREATE INDEX idx_service_principal_revoked_at ON kernel.service_principal USING btree (revoked_at);
--> statement-breakpoint
CREATE INDEX idx_signing_key_status ON kernel.signing_key USING btree (status);
--> statement-breakpoint
CREATE INDEX idx_spend_policy_override_subject ON kernel.spend_policy_override USING btree (subject);
--> statement-breakpoint
CREATE INDEX idx_user_app_role_app_id ON kernel.user_app_role USING btree (app_id);
--> statement-breakpoint
CREATE INDEX idx_user_app_role_role_id ON kernel.user_app_role USING btree (role_id);
--> statement-breakpoint
CREATE INDEX idx_user_app_role_user_subject ON kernel.user_app_role USING btree (user_subject);
--> statement-breakpoint
ALTER TABLE kernel.authorization_code
    ADD CONSTRAINT authorization_code_client_id_fkey FOREIGN KEY (client_id) REFERENCES kernel.app(id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE kernel.authorization_code
    ADD CONSTRAINT authorization_code_subject_fkey FOREIGN KEY (subject) REFERENCES kernel.kernel_user(subject) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE kernel.consent
    ADD CONSTRAINT consent_client_id_fkey FOREIGN KEY (client_id) REFERENCES kernel.app(id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE kernel.consent
    ADD CONSTRAINT consent_subject_fkey FOREIGN KEY (subject) REFERENCES kernel.kernel_user(subject) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE kernel.refresh_token
    ADD CONSTRAINT refresh_token_client_id_fkey FOREIGN KEY (client_id) REFERENCES kernel.app(id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE kernel.refresh_token
    ADD CONSTRAINT refresh_token_subject_fkey FOREIGN KEY (subject) REFERENCES kernel.kernel_user(subject) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE kernel.role
    ADD CONSTRAINT role_app_id_fkey FOREIGN KEY (app_id) REFERENCES kernel.app(id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE kernel.spend_policy_override
    ADD CONSTRAINT spend_policy_override_subject_kernel_user_subject_fk FOREIGN KEY (subject) REFERENCES kernel.kernel_user(subject) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE kernel.user_app_role
    ADD CONSTRAINT user_app_role_app_id_fkey FOREIGN KEY (app_id) REFERENCES kernel.app(id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE kernel.user_app_role
    ADD CONSTRAINT user_app_role_role_id_fkey FOREIGN KEY (role_id) REFERENCES kernel.role(id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE kernel.user_app_role
    ADD CONSTRAINT user_app_role_user_subject_fkey FOREIGN KEY (user_subject) REFERENCES kernel.kernel_user(subject) ON DELETE RESTRICT;
--> statement-breakpoint
-- The chain's first predecessor is the all-zero hash, not null: a value the
-- verifier recomputes, never a special case it branches on (AUD-13).
INSERT INTO kernel.audit_chain_head (id, head_seq, head_hash)
  VALUES (1, 0, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
--> statement-breakpoint
-- The standing spend policy's first value, not a fallback the code invents:
-- 150 a day in each bucket, at revision 1, written by the bootstrap author.
INSERT INTO kernel.spend_policy_head (id, revision, updated_at)
  VALUES ('policy', 1, now());
--> statement-breakpoint
INSERT INTO kernel.spend_policy_default (bucket, currency, amount, revision, updated_at, updated_by)
  VALUES
    ('chat', 'USD', 150.000000, 1, now(), 'kernel.bootstrap'),
    ('background', 'USD', 150.000000, 1, now(), 'kernel.bootstrap');
