-- The kernel's role split (DATA-05, DATA-05a, AUD-02): its roles and every
-- grant on what the numbered files create, table by table. The names here are
-- the package's neutral ones; the migration command (`migrateKernel`) renders
-- the composition's own names in their place, drops every statement naming
-- the read-only role when the composition names none, and applies the result
-- after the numbered files on every run, in one transaction under the
-- migration ledger's lock: a run that fails partway changes nothing. So every
-- statement but `CREATE ROLE` is idempotent, and a `CREATE ROLE` runs only for
-- a role that does not stand: PostgreSQL refuses one to a principal without
-- CREATEROLE even when the role exists. Login credentials are the host's,
-- never here.
--
-- No session setting is set on these roles: PostgreSQL applies a role's
-- `ALTER ROLE ... SET` only to a session that logs in as that role, never
-- through membership or `SET ROLE`, and every role here is NOLOGIN. The
-- kernel's pool sets its sessions' statement, lock and idle-in-transaction
-- timeouts as connection parameters (`openPool`); a host login that is a
-- member of the read-only role carries its own on that login.

CREATE ROLE kernel_owner NOLOGIN;
CREATE ROLE kernel_runtime NOLOGIN;
CREATE ROLE kernel_operator NOLOGIN;
CREATE ROLE kernel_readonly NOLOGIN;

-- The migration owner owns the schema and every table, and is the only role
-- with DDL. It writes the client and role rows the reconcile keeps. The audit
-- log's monthly partitions are the operator's, not named here:
-- `partition-ahead` creates each as the owner, re-owns it to the operator and
-- repairs any left mis-owned, since retention drops a whole partition and
-- `DROP TABLE` checks ownership (AUD-15a).
ALTER SCHEMA kernel OWNER TO kernel_owner;
ALTER SEQUENCE kernel.audit_seq OWNER TO kernel_owner;
ALTER TABLE kernel.app OWNER TO kernel_owner;
ALTER TABLE kernel.agent_ledger_bucket OWNER TO kernel_owner;
ALTER TABLE kernel.agent_ledger_reservation OWNER TO kernel_owner;
ALTER TABLE kernel.agent_ledger_reservation_bucket OWNER TO kernel_owner;
ALTER TABLE kernel.agent_ledger_settlement OWNER TO kernel_owner;
ALTER TABLE kernel.agent_model_budget OWNER TO kernel_owner;
ALTER TABLE kernel.agent_budget OWNER TO kernel_owner;
ALTER TABLE kernel.audit_anchors OWNER TO kernel_owner;
ALTER TABLE kernel.audit_chain_head OWNER TO kernel_owner;
ALTER TABLE kernel.audit_log OWNER TO kernel_owner;
ALTER TABLE kernel.audit_retention_flags OWNER TO kernel_owner;
ALTER TABLE kernel.authorization_code OWNER TO kernel_owner;
ALTER TABLE kernel.budget_spend OWNER TO kernel_owner;
ALTER TABLE kernel.budget_spend_micro OWNER TO kernel_owner;
ALTER TABLE kernel.budget_spend_report OWNER TO kernel_owner;
ALTER TABLE kernel.consent OWNER TO kernel_owner;
ALTER TABLE kernel.display OWNER TO kernel_owner;
ALTER TABLE kernel.display_app_role OWNER TO kernel_owner;
ALTER TABLE kernel.display_code OWNER TO kernel_owner;
ALTER TABLE kernel.display_refresh_token OWNER TO kernel_owner;
ALTER TABLE kernel.display_refresh_family_revocation OWNER TO kernel_owner;
ALTER TABLE kernel.frozen_capability OWNER TO kernel_owner;
ALTER TABLE kernel.inbox_item OWNER TO kernel_owner;
ALTER TABLE kernel.confirmation_challenge OWNER TO kernel_owner;
ALTER TABLE kernel.notifications OWNER TO kernel_owner;
ALTER TABLE kernel.preferences OWNER TO kernel_owner;
ALTER FUNCTION kernel.notifications_before_write() OWNER TO kernel_owner;
ALTER TABLE kernel.idempotency_key OWNER TO kernel_owner;
ALTER TABLE kernel.kernel_user OWNER TO kernel_owner;
ALTER TABLE kernel.rate_limit_admit OWNER TO kernel_owner;
ALTER TABLE kernel.refresh_family_revocation OWNER TO kernel_owner;
ALTER TABLE kernel.refresh_token OWNER TO kernel_owner;
ALTER TABLE kernel.role OWNER TO kernel_owner;
ALTER TABLE kernel.service_app_binding OWNER TO kernel_owner;
ALTER TABLE kernel.service_principal OWNER TO kernel_owner;
ALTER TABLE kernel.signing_key OWNER TO kernel_owner;
ALTER TABLE kernel.spend_policy_default OWNER TO kernel_owner;
ALTER TABLE kernel.spend_policy_head OWNER TO kernel_owner;
ALTER TABLE kernel.spend_policy_override OWNER TO kernel_owner;
ALTER TABLE kernel.spend_policy_sync OWNER TO kernel_owner;
ALTER TABLE kernel.user_app_role OWNER TO kernel_owner;
ALTER TABLE kernel.agent_definition OWNER TO kernel_owner;
ALTER TABLE kernel.cloud_agent OWNER TO kernel_owner;
ALTER TABLE kernel.agent_request OWNER TO kernel_owner;
ALTER TABLE kernel.agent_envelope OWNER TO kernel_owner;
ALTER TABLE kernel.agent_worker_envelope OWNER TO kernel_owner;
ALTER TABLE kernel.mandate OWNER TO kernel_owner;
ALTER TABLE kernel.access_invite OWNER TO kernel_owner;
ALTER TABLE kernel.access_mark OWNER TO kernel_owner;
ALTER TABLE kernel.automatic_grant_spent OWNER TO kernel_owner;
ALTER TABLE kernel.identity_assertion_jti OWNER TO kernel_owner;
ALTER TABLE kernel.identity_assertion_link OWNER TO kernel_owner;
ALTER TABLE kernel.model_credential OWNER TO kernel_owner;
ALTER TABLE kernel.model_credential_read OWNER TO kernel_owner;
GRANT USAGE, CREATE ON SCHEMA kernel TO kernel_owner;
GRANT SELECT, INSERT, UPDATE ON kernel.app TO kernel_owner;
GRANT SELECT, INSERT, UPDATE ON kernel.role TO kernel_owner;
GRANT SELECT ON kernel.signing_key TO kernel_owner;

-- Restrictive, so they narrow `0002_expand.sql`'s permissive policy for the
-- runtime role alone: a direct table write is a metadata-document client
-- carrying no client secret, never a registered client or a credential.
-- The registered-client writes the serving process owns go through the three
-- functions in `0005_client_functions.sql`, which run as the migration owner
-- and enforce the same shape. They stand before any grant they restrict, and the
-- whole split is one transaction (`applyKernelRoleSplit`), so the drop and
-- the re-create are never seen apart and the runtime role never holds INSERT
-- or UPDATE without them.
DROP POLICY IF EXISTS app_runtime_insert ON kernel.app;
CREATE POLICY app_runtime_insert ON kernel.app AS RESTRICTIVE FOR INSERT TO kernel_runtime WITH CHECK (kind = 'metadata' AND client_secret_hash IS NULL AND client_secret_mac IS NULL);
DROP POLICY IF EXISTS app_runtime_update ON kernel.app;
CREATE POLICY app_runtime_update ON kernel.app AS RESTRICTIVE FOR UPDATE TO kernel_runtime USING (kind = 'metadata') WITH CHECK (kind = 'metadata' AND client_secret_hash IS NULL AND client_secret_mac IS NULL);

-- The runtime role: DML on what the serving process and `tick` write. On the
-- audit log INSERT and SELECT only, no UPDATE and no DELETE, so the log's
-- append-only rule does not depend on the code (AUD-02); on the sequence
-- USAGE only, since a role that could reset it could collide `seq` (AUD-13).
-- On the client table its INSERT and UPDATE are narrowed by the restrictive
-- policies below. DELETE on keys, codes, refresh tokens and the control
-- tables is `tick`'s retention; the freeze is thrown and released, never
-- moved, so no UPDATE. On the control tables and the notifications domain's
-- two tables it holds what runtime-pg's `controlTableGrants` and
-- `notificationTableGrants` give their roles, every one collapsed into this
-- role, and nothing wider (`DATA-05`): `composition.test.ts` pins it.
GRANT USAGE ON SCHEMA kernel TO kernel_runtime;
GRANT USAGE ON SEQUENCE kernel.audit_seq TO kernel_runtime;
GRANT SELECT, INSERT ON kernel.audit_log TO kernel_runtime;
GRANT SELECT, UPDATE ON kernel.audit_chain_head TO kernel_runtime;
GRANT SELECT ON kernel.audit_anchors TO kernel_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON kernel.signing_key TO kernel_runtime;
GRANT SELECT, INSERT, UPDATE ON kernel.kernel_user TO kernel_runtime;
GRANT SELECT, INSERT, UPDATE ON kernel.app TO kernel_runtime;
GRANT SELECT ON kernel.role TO kernel_runtime;
GRANT SELECT, INSERT, DELETE ON kernel.user_app_role TO kernel_runtime;
-- An access page's invites and row marks (`0024_access_invites.sql`): an
-- invite is made, re-made and consumed; a mark is set and cleared.
GRANT SELECT, INSERT, UPDATE, DELETE ON kernel.access_invite TO kernel_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON kernel.access_mark TO kernel_runtime;
-- An automatic grant's spent mark (`0028_automatic_grant_spent.sql`): written
-- once at sign-in and never changed or removed, so a revocation holds.
GRANT SELECT, INSERT ON kernel.automatic_grant_spent TO kernel_runtime;
-- An identity assertion's spent id (`0029_identity_assertion_jti.sql`):
-- inserted once by `/token`, deleted by `tick` once the assertion expired.
GRANT SELECT, INSERT, DELETE ON kernel.identity_assertion_jti TO kernel_runtime;
-- An assertion account's link to its person (`0031_identity_assertion_link.sql`):
-- inserted by `/token`, released and re-linked by an update, never deleted.
GRANT SELECT, INSERT, UPDATE ON kernel.identity_assertion_link TO kernel_runtime;
GRANT SELECT ON kernel.service_principal TO kernel_runtime;
-- The kill switch's suspend and resume (`IDN-11`) write this one column; the
-- scopes, the secret and `revoked_at` stay the migration owner's and the
-- operator runs'.
GRANT UPDATE (suspended_at) ON kernel.service_principal TO kernel_runtime;
GRANT SELECT, INSERT, UPDATE ON kernel.consent TO kernel_runtime;
GRANT SELECT, INSERT, UPDATE ON kernel.display TO kernel_runtime;
GRANT SELECT, INSERT, DELETE ON kernel.display_app_role TO kernel_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON kernel.display_code TO kernel_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON kernel.display_refresh_token TO kernel_runtime;
GRANT SELECT, INSERT, DELETE ON kernel.display_refresh_family_revocation TO kernel_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON kernel.authorization_code TO kernel_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON kernel.refresh_token TO kernel_runtime;
GRANT SELECT, INSERT, DELETE ON kernel.refresh_family_revocation TO kernel_runtime;
GRANT SELECT, INSERT, DELETE ON kernel.rate_limit_admit TO kernel_runtime;
GRANT SELECT, INSERT, DELETE, UPDATE (amount) ON kernel.budget_spend TO kernel_runtime;
GRANT SELECT, INSERT, DELETE, UPDATE (amount, budget_subject, chat_amount, background_amount) ON kernel.budget_spend_micro TO kernel_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON kernel.budget_spend_report TO kernel_runtime;
GRANT SELECT, INSERT, DELETE, UPDATE (intent_hash, claim_token, status, output, unobserved, claimed_at, lease_expires_at, completed_at) ON kernel.idempotency_key TO kernel_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON kernel.spend_policy_head TO kernel_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON kernel.spend_policy_default TO kernel_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON kernel.spend_policy_override TO kernel_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON kernel.service_app_binding TO kernel_runtime;
GRANT SELECT, INSERT, UPDATE ON kernel.spend_policy_sync TO kernel_runtime;
GRANT SELECT, INSERT, DELETE ON kernel.frozen_capability TO kernel_runtime;
-- Cloud agents (as-fsy): a definition version is registered once and never
-- changed; an agent's lifecycle, people and pause change in place; a request
-- and an envelope change only by revocation. Nothing is deleted.
GRANT SELECT, INSERT ON kernel.agent_definition TO kernel_runtime;
GRANT SELECT, INSERT, UPDATE ON kernel.cloud_agent TO kernel_runtime;
GRANT SELECT, INSERT, UPDATE (revoked_at) ON kernel.agent_request TO kernel_runtime;
GRANT SELECT, INSERT, UPDATE (revoked_at, revoked_reason) ON kernel.agent_envelope TO kernel_runtime;
-- A worker envelope's record is inserted with it and never changed.
GRANT SELECT, INSERT ON kernel.agent_worker_envelope TO kernel_runtime;
-- Mandates (as-8wp.3): a draft is inserted once and only moves state; its
-- grant, hash, agents and window are never updated, and nothing is deleted.
GRANT SELECT, INSERT, UPDATE (state, required_roles, challenge_spent_at, signed_at, revoked_at, revoked_by, last_reviewed_at, review_due_at, review_overdue_at, review_posted_for, digest_posted_at) ON kernel.mandate TO kernel_runtime;
-- The agent ledger: rows move between states and are never deleted, so a
-- reservation's history stays the evidence for its bucket (as-fsy.5).
GRANT SELECT, INSERT, UPDATE ON kernel.agent_model_budget TO kernel_runtime;
-- A grantor or organisation budget is set and reset by a kernel admin, never removed (as-8wp.4).
GRANT SELECT, INSERT, UPDATE ON kernel.agent_budget TO kernel_runtime;
GRANT SELECT, INSERT, UPDATE ON kernel.agent_ledger_bucket TO kernel_runtime;
GRANT SELECT, INSERT, UPDATE ON kernel.agent_ledger_reservation TO kernel_runtime;
GRANT SELECT, INSERT ON kernel.agent_ledger_reservation_bucket TO kernel_runtime;
GRANT SELECT, INSERT ON kernel.agent_ledger_settlement TO kernel_runtime;
-- The inbox (as-fsy.6): an item is posted and resolved, never deleted; a
-- challenge is issued, spent or voided. The serving process and `tick` stage
-- and deliver the kernel's notifications, so the runtime role is also the
-- notification drain's and stages by the staging columns alone (`NTF-08`).
GRANT SELECT, INSERT, UPDATE ON kernel.inbox_item TO kernel_runtime;
GRANT SELECT, INSERT, UPDATE ON kernel.confirmation_challenge TO kernel_runtime;
GRANT SELECT, DELETE, INSERT (recipient_sub, kind, staging_capability, origin_sub, principal_sub, correlation_id, record_type, record_id, parameters, idempotency_key, staged_at, expires_at, envelope_id, agent_sub), UPDATE (status, attempt_count, next_attempt_at, retry_from, outcome_at, refusal_status) ON kernel.notifications TO kernel_runtime;
GRANT SELECT, INSERT, DELETE, UPDATE (opted_out, updated_at) ON kernel.preferences TO kernel_runtime;
-- The model credential area (`0032_model_credentials.sql`): a rotation and an
-- app's read each replace their one row in place; nothing is deleted.
GRANT SELECT, INSERT, UPDATE ON kernel.model_credential TO kernel_runtime;
GRANT SELECT, INSERT, UPDATE ON kernel.model_credential_read TO kernel_runtime;

-- The operator role runs the audit jobs: it reads and appends the log (the
-- prune row retention writes, AUD-15a), advances the head, writes anchors and
-- retention flags (AUD-14), and reads what a console reads. CREATE on the
-- schema is what PostgreSQL requires of a partition's new owner, not a
-- licence to create partitions.
GRANT USAGE, CREATE ON SCHEMA kernel TO kernel_operator;
GRANT USAGE ON SEQUENCE kernel.audit_seq TO kernel_operator;
GRANT SELECT, INSERT ON kernel.audit_log TO kernel_operator;
GRANT SELECT, UPDATE ON kernel.audit_chain_head TO kernel_operator;
GRANT SELECT, INSERT ON kernel.audit_anchors TO kernel_operator;
GRANT SELECT, INSERT, UPDATE, DELETE ON kernel.audit_retention_flags TO kernel_operator;
GRANT SELECT ON kernel.signing_key TO kernel_operator;
GRANT SELECT ON kernel.kernel_user TO kernel_operator;
GRANT SELECT ON kernel.app TO kernel_operator;
GRANT SELECT ON kernel.role TO kernel_operator;
GRANT SELECT ON kernel.user_app_role TO kernel_operator;
GRANT SELECT ON kernel.access_invite TO kernel_operator;
GRANT SELECT ON kernel.access_mark TO kernel_operator;
GRANT SELECT ON kernel.automatic_grant_spent TO kernel_operator;
GRANT SELECT ON kernel.service_principal TO kernel_operator;
GRANT SELECT ON kernel.consent TO kernel_operator;
GRANT SELECT ON kernel.display TO kernel_operator;
GRANT SELECT ON kernel.display_app_role TO kernel_operator;

-- The read-only role reads what an administrator's console reads, and
-- nothing holding a token, a code, a key or the runtime's claims.
GRANT USAGE ON SCHEMA kernel TO kernel_readonly;
GRANT SELECT ON kernel.audit_log TO kernel_readonly;
GRANT SELECT ON kernel.audit_anchors TO kernel_readonly;
GRANT SELECT ON kernel.kernel_user TO kernel_readonly;
GRANT SELECT ON kernel.app TO kernel_readonly;
GRANT SELECT ON kernel.role TO kernel_readonly;
GRANT SELECT ON kernel.user_app_role TO kernel_readonly;
GRANT SELECT ON kernel.access_invite TO kernel_readonly;
GRANT SELECT ON kernel.access_mark TO kernel_readonly;
GRANT SELECT ON kernel.automatic_grant_spent TO kernel_readonly;
GRANT SELECT ON kernel.service_principal TO kernel_readonly;
GRANT SELECT ON kernel.consent TO kernel_readonly;
GRANT SELECT ON kernel.display TO kernel_readonly;
GRANT SELECT ON kernel.display_app_role TO kernel_readonly;
GRANT SELECT ON kernel.budget_spend TO kernel_readonly;
GRANT SELECT ON kernel.budget_spend_micro TO kernel_readonly;
GRANT SELECT ON kernel.budget_spend_report TO kernel_readonly;
GRANT SELECT ON kernel.spend_policy_head TO kernel_readonly;
GRANT SELECT ON kernel.spend_policy_default TO kernel_readonly;
GRANT SELECT ON kernel.spend_policy_override TO kernel_readonly;
GRANT SELECT ON kernel.service_app_binding TO kernel_readonly;
GRANT SELECT ON kernel.spend_policy_sync TO kernel_readonly;
GRANT SELECT ON kernel.frozen_capability TO kernel_readonly;
GRANT SELECT ON kernel.agent_definition TO kernel_readonly;
GRANT SELECT ON kernel.cloud_agent TO kernel_readonly;
GRANT SELECT ON kernel.agent_request TO kernel_readonly;
GRANT SELECT ON kernel.agent_envelope TO kernel_readonly;
GRANT SELECT ON kernel.agent_worker_envelope TO kernel_readonly;
-- Every column but the signing challenge, which is a code.
GRANT SELECT (id, chain_id, predecessor_id, grantor_sub, definition_name, definition_hash, agent_ids, "grant", grant_sha256, required_roles, state, not_before, not_after, challenge_expires_at, challenge_spent_at, signed_at, revoked_at, revoked_by, last_reviewed_at, review_due_at, review_overdue_at, review_posted_for, digest_posted_at, created_by, created_at) ON kernel.mandate TO kernel_readonly;
GRANT SELECT ON kernel.agent_model_budget TO kernel_readonly;
GRANT SELECT ON kernel.agent_budget TO kernel_readonly;
GRANT SELECT ON kernel.agent_ledger_bucket TO kernel_readonly;
GRANT SELECT ON kernel.agent_ledger_reservation TO kernel_readonly;
GRANT SELECT ON kernel.agent_ledger_reservation_bucket TO kernel_readonly;
GRANT SELECT ON kernel.agent_ledger_settlement TO kernel_readonly;
GRANT SELECT ON kernel.inbox_item TO kernel_readonly;
-- Names, instants and versions only: the kernel holds no credential value.
GRANT SELECT ON kernel.model_credential TO kernel_readonly;
GRANT SELECT ON kernel.model_credential_read TO kernel_readonly;

-- The three registered-client writes the serving process owns live in
-- `0005_client_functions.sql` as SECURITY DEFINER functions, so the runtime
-- role never holds a direct INSERT or UPDATE on a registered row (`DATA-05`).
-- That file revokes their default PUBLIC EXECUTE; this one owns their
-- ownership and EXECUTE grant, which carry the composition's role names. Each
-- function repeats the predicate its store applied, so the grant is exactly
-- that write and nothing wider.
ALTER FUNCTION kernel.register_web_client(text, text[], text, text) OWNER TO kernel_owner;
ALTER FUNCTION kernel.register_connector_client(text, text, text, text[], text, text) OWNER TO kernel_owner;
ALTER FUNCTION kernel.retire_agent_client(text, text, text) OWNER TO kernel_owner;
GRANT EXECUTE ON FUNCTION kernel.register_web_client(text, text[], text, text) TO kernel_runtime;
GRANT EXECUTE ON FUNCTION kernel.register_connector_client(text, text, text, text[], text, text) TO kernel_runtime;
GRANT EXECUTE ON FUNCTION kernel.retire_agent_client(text, text, text) TO kernel_runtime;
-- A cloud agent's principal row (`0010_cloud_agents.sql`): its definition's grant, written once.
ALTER FUNCTION kernel.create_cloud_agent_principal(text, text, text, text) OWNER TO kernel_owner;
GRANT EXECUTE ON FUNCTION kernel.create_cloud_agent_principal(text, text, text, text) TO kernel_runtime;
-- Whether a mandate stands (`0017_mandate_stands.sql`): a predicate over its row, no write.
ALTER FUNCTION kernel.mandate_stands(kernel.mandate, timestamp with time zone) OWNER TO kernel_owner;
GRANT EXECUTE ON FUNCTION kernel.mandate_stands(kernel.mandate, timestamp with time zone) TO kernel_runtime;
