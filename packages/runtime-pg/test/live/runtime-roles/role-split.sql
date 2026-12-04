-- The role split runtime-pg's own live suites run under (DATA-05, DATA-05b): the
-- live template applies it whole after the control-table migrations, and code
-- under test logs in as one of these roles. The control-table grants are
-- exactly controlTableGrants for these roles, then jobSubjectLeaseGrants for
-- the invocation role, then effectIntentGrants, which runtime-role.test.ts pins.
-- Roles are cluster-global and shared by every run on a server.

CREATE ROLE runtime_pg_live_owner NOLOGIN;
CREATE ROLE runtime_pg_live_invocation NOLOGIN;
CREATE ROLE runtime_pg_live_domain NOLOGIN;
CREATE ROLE runtime_pg_live_drain NOLOGIN;
CREATE ROLE runtime_pg_live_prune NOLOGIN;

-- The invocation role's login default is the host administrator's, not the
-- deploy's: LIVE_TEMPLATE's provision sets it.

ALTER SCHEMA runtime OWNER TO runtime_pg_live_owner;
ALTER TABLE runtime.rate_limit_admit OWNER TO runtime_pg_live_owner;
ALTER TABLE runtime.budget_spend OWNER TO runtime_pg_live_owner;
ALTER TABLE runtime.budget_spend_micro OWNER TO runtime_pg_live_owner;
ALTER TABLE runtime.spend_policy_cap OWNER TO runtime_pg_live_owner;
ALTER TABLE runtime.spend_policy_revision OWNER TO runtime_pg_live_owner;
ALTER TABLE runtime.idempotency_key OWNER TO runtime_pg_live_owner;
ALTER TABLE runtime.audit_outbox OWNER TO runtime_pg_live_owner;
ALTER TABLE runtime.job_subject_lease OWNER TO runtime_pg_live_owner;
ALTER TABLE runtime.effect_intent OWNER TO runtime_pg_live_owner;

REVOKE ALL ON SCHEMA public FROM PUBLIC;

GRANT USAGE ON SCHEMA runtime TO runtime_pg_live_invocation;
GRANT USAGE ON SCHEMA runtime TO runtime_pg_live_domain;
GRANT USAGE ON SCHEMA runtime TO runtime_pg_live_drain;
GRANT USAGE ON SCHEMA runtime TO runtime_pg_live_prune;
GRANT SELECT, INSERT, DELETE ON TABLE runtime.rate_limit_admit TO runtime_pg_live_invocation;
GRANT SELECT, INSERT ON TABLE runtime.budget_spend TO runtime_pg_live_invocation;
GRANT UPDATE (amount) ON TABLE runtime.budget_spend TO runtime_pg_live_invocation;
GRANT SELECT, INSERT ON TABLE runtime.budget_spend_micro TO runtime_pg_live_invocation;
GRANT UPDATE (amount, budget_subject, chat_amount, background_amount) ON TABLE runtime.budget_spend_micro TO runtime_pg_live_invocation;
GRANT SELECT ON TABLE runtime.spend_policy_cap TO runtime_pg_live_invocation;
GRANT SELECT, INSERT, DELETE ON TABLE runtime.idempotency_key TO runtime_pg_live_invocation;
GRANT UPDATE (intent_hash, claim_token, status, output, unobserved, claimed_at, lease_expires_at, completed_at) ON TABLE runtime.idempotency_key TO runtime_pg_live_invocation;
GRANT INSERT ON TABLE runtime.audit_outbox TO runtime_pg_live_invocation;
GRANT SELECT (capability, principal_sub, key, claim_token, status) ON TABLE runtime.idempotency_key TO runtime_pg_live_domain;
GRANT UPDATE (status, output, unobserved, completed_at, lease_expires_at) ON TABLE runtime.idempotency_key TO runtime_pg_live_domain;
GRANT INSERT ON TABLE runtime.audit_outbox TO runtime_pg_live_domain;
GRANT SELECT, DELETE ON TABLE runtime.audit_outbox TO runtime_pg_live_drain;
GRANT UPDATE (delivered_at, quarantined_at, quarantine_status, quarantine_count, redriven_at, settled_at, settle_reason, settle_correlation_id) ON TABLE runtime.audit_outbox TO runtime_pg_live_drain;
GRANT SELECT ON TABLE runtime.budget_spend_micro TO runtime_pg_live_drain;
GRANT UPDATE (reported_amount) ON TABLE runtime.budget_spend_micro TO runtime_pg_live_drain;
GRANT SELECT, INSERT, DELETE ON TABLE runtime.spend_policy_cap TO runtime_pg_live_drain;
GRANT UPDATE (currency, amount) ON TABLE runtime.spend_policy_cap TO runtime_pg_live_drain;
GRANT SELECT, INSERT ON TABLE runtime.spend_policy_revision TO runtime_pg_live_drain;
GRANT UPDATE (revision, confirmed_revision, synced_at) ON TABLE runtime.spend_policy_revision TO runtime_pg_live_drain;
GRANT SELECT (admitted_at) ON TABLE runtime.rate_limit_admit TO runtime_pg_live_prune;
GRANT DELETE ON TABLE runtime.rate_limit_admit TO runtime_pg_live_prune;
GRANT SELECT (window_day) ON TABLE runtime.budget_spend TO runtime_pg_live_prune;
GRANT DELETE ON TABLE runtime.budget_spend TO runtime_pg_live_prune;
GRANT SELECT (window_day) ON TABLE runtime.budget_spend_micro TO runtime_pg_live_prune;
GRANT DELETE ON TABLE runtime.budget_spend_micro TO runtime_pg_live_prune;
GRANT SELECT (ctid, status, completed_at, lease_expires_at) ON TABLE runtime.idempotency_key TO runtime_pg_live_prune;
GRANT DELETE ON TABLE runtime.idempotency_key TO runtime_pg_live_prune;
GRANT USAGE ON SCHEMA runtime TO runtime_pg_live_invocation;
GRANT SELECT, INSERT, DELETE ON TABLE runtime.job_subject_lease TO runtime_pg_live_invocation;
GRANT UPDATE (claim_token, claimed_at, expires_at) ON TABLE runtime.job_subject_lease TO runtime_pg_live_invocation;
GRANT USAGE ON SCHEMA runtime TO runtime_pg_live_invocation;
GRANT USAGE ON SCHEMA runtime TO runtime_pg_live_domain;
GRANT USAGE ON SCHEMA runtime TO runtime_pg_live_prune;
GRANT SELECT, INSERT ON TABLE runtime.effect_intent TO runtime_pg_live_invocation;
GRANT UPDATE (outcome, result, refusal, recorded_at, capability, correlation_id, kept_at, reconcile_until, next_ask_at) ON TABLE runtime.effect_intent TO runtime_pg_live_invocation;
GRANT INSERT ON TABLE runtime.effect_intent TO runtime_pg_live_domain;
GRANT SELECT (provider, idempotency_key, capability, actor_sub, actor_type) ON TABLE runtime.effect_intent TO runtime_pg_live_domain;
GRANT DELETE ON TABLE runtime.effect_intent TO runtime_pg_live_domain;
GRANT SELECT (ctid, outcome, recorded_at, staged_at, next_ask_at) ON TABLE runtime.effect_intent TO runtime_pg_live_prune;
GRANT DELETE ON TABLE runtime.effect_intent TO runtime_pg_live_prune;
