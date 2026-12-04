-- The role split (DATA-05). An adopter copies this to src/db/migrations/role-split.sql.
-- The migration runner (applyMigrations, @yourfriendaaron/runtime-pg) re-applies it after
-- the numbered migrations on every run and tolerates only a failing CREATE ROLE, so
-- every other statement here must be safe to repeat. Role names are synthetic; an
-- adopter records its own in the platform adapter. Logins are the host's: the app's
-- login is granted example_app_invocation and each domain role it assumes with
-- SET LOCAL ROLE (WITH INHERIT FALSE on PostgreSQL 16+, so outside a unit it holds
-- only the invocation grants); the drain and prune jobs get logins of their own.

CREATE ROLE example_migration_owner NOLOGIN;
CREATE ROLE example_app_invocation NOLOGIN;
CREATE ROLE example_billing_runtime NOLOGIN;
CREATE ROLE example_billing_reader NOLOGIN;
CREATE ROLE example_purchasing_runtime NOLOGIN;
CREATE ROLE example_purchasing_reader NOLOGIN;
CREATE ROLE example_outbox_drain NOLOGIN;
CREATE ROLE example_runtime_prune NOLOGIN;

-- The owner holds the DDL; once it exists the runner assumes it for new migrations.
ALTER SCHEMA billing OWNER TO example_migration_owner;
ALTER TABLE billing.invoices OWNER TO example_migration_owner;
ALTER FUNCTION billing.maintain_updated_at() OWNER TO example_migration_owner;
ALTER SCHEMA purchasing OWNER TO example_migration_owner;
ALTER TABLE purchasing.purchase_orders OWNER TO example_migration_owner;
ALTER FUNCTION purchasing.maintain_updated_at() OWNER TO example_migration_owner;
ALTER SCHEMA runtime OWNER TO example_migration_owner;
ALTER TABLE runtime.rate_limit_admit OWNER TO example_migration_owner;
ALTER TABLE runtime.budget_spend OWNER TO example_migration_owner;
ALTER TABLE runtime.budget_spend_micro OWNER TO example_migration_owner;
ALTER TABLE runtime.spend_policy_cap OWNER TO example_migration_owner;
ALTER TABLE runtime.spend_policy_revision OWNER TO example_migration_owner;
ALTER TABLE runtime.idempotency_key OWNER TO example_migration_owner;
ALTER TABLE runtime.audit_outbox OWNER TO example_migration_owner;
ALTER TABLE runtime.job_subject_lease OWNER TO example_migration_owner;
ALTER TABLE runtime.effect_intent OWNER TO example_migration_owner;

REVOKE ALL ON SCHEMA public FROM PUBLIC;

-- Each domain's tables, by name. Grant a new table here: this file runs after the
-- numbered migrations, so the grant lands in the run that creates the table. Never
-- default privileges, which hand a role tables outside its contract.
GRANT USAGE ON SCHEMA billing TO example_billing_runtime;
GRANT USAGE ON SCHEMA billing TO example_billing_reader;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE billing.invoices TO example_billing_runtime;
GRANT SELECT ON TABLE billing.invoices TO example_billing_reader;

GRANT USAGE ON SCHEMA purchasing TO example_purchasing_runtime;
GRANT USAGE ON SCHEMA purchasing TO example_purchasing_reader;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE purchasing.purchase_orders TO example_purchasing_runtime;
GRANT SELECT ON TABLE purchasing.purchase_orders TO example_purchasing_reader;

-- runtime-pg's control tables: exactly controlTableGrants({ invocation:
-- "example_app_invocation", domains: ["example_billing_runtime",
-- "example_purchasing_runtime"], drain: "example_outbox_drain", prune:
-- "example_runtime_prune" }), which a test pins. runtime.job_subject_lease is
-- owned here and granted to no role: no example runs a job. An app with a job
-- adds jobSubjectLeaseGrants({ job }) for its job role. runtime.effect_intent
-- is owned here and granted to no role: no example stages an effect through
-- createPgEffectIntents. An app that does adds effectIntentGrants({
-- invocation, domains, prune, erasure }).
GRANT USAGE ON SCHEMA runtime TO example_app_invocation;
GRANT USAGE ON SCHEMA runtime TO example_billing_runtime;
GRANT USAGE ON SCHEMA runtime TO example_purchasing_runtime;
GRANT USAGE ON SCHEMA runtime TO example_outbox_drain;
GRANT USAGE ON SCHEMA runtime TO example_runtime_prune;
GRANT SELECT, INSERT, DELETE ON TABLE runtime.rate_limit_admit TO example_app_invocation;
GRANT SELECT, INSERT ON TABLE runtime.budget_spend TO example_app_invocation;
GRANT UPDATE (amount) ON TABLE runtime.budget_spend TO example_app_invocation;
GRANT SELECT, INSERT ON TABLE runtime.budget_spend_micro TO example_app_invocation;
GRANT UPDATE (amount, budget_subject, chat_amount, background_amount) ON TABLE runtime.budget_spend_micro TO example_app_invocation;
GRANT SELECT ON TABLE runtime.spend_policy_cap TO example_app_invocation;
GRANT SELECT, INSERT, DELETE ON TABLE runtime.idempotency_key TO example_app_invocation;
GRANT UPDATE (intent_hash, claim_token, status, output, unobserved, claimed_at, lease_expires_at, completed_at) ON TABLE runtime.idempotency_key TO example_app_invocation;
GRANT INSERT ON TABLE runtime.audit_outbox TO example_app_invocation;
GRANT SELECT (capability, principal_sub, key, claim_token, status) ON TABLE runtime.idempotency_key TO example_billing_runtime;
GRANT UPDATE (status, output, unobserved, completed_at, lease_expires_at) ON TABLE runtime.idempotency_key TO example_billing_runtime;
GRANT INSERT ON TABLE runtime.audit_outbox TO example_billing_runtime;
GRANT SELECT (capability, principal_sub, key, claim_token, status) ON TABLE runtime.idempotency_key TO example_purchasing_runtime;
GRANT UPDATE (status, output, unobserved, completed_at, lease_expires_at) ON TABLE runtime.idempotency_key TO example_purchasing_runtime;
GRANT INSERT ON TABLE runtime.audit_outbox TO example_purchasing_runtime;
GRANT SELECT, DELETE ON TABLE runtime.audit_outbox TO example_outbox_drain;
GRANT UPDATE (delivered_at, quarantined_at, quarantine_status, quarantine_count, redriven_at, settled_at, settle_reason, settle_correlation_id) ON TABLE runtime.audit_outbox TO example_outbox_drain;
GRANT SELECT ON TABLE runtime.budget_spend_micro TO example_outbox_drain;
GRANT UPDATE (reported_amount) ON TABLE runtime.budget_spend_micro TO example_outbox_drain;
GRANT SELECT, INSERT, DELETE ON TABLE runtime.spend_policy_cap TO example_outbox_drain;
GRANT UPDATE (currency, amount) ON TABLE runtime.spend_policy_cap TO example_outbox_drain;
GRANT SELECT, INSERT ON TABLE runtime.spend_policy_revision TO example_outbox_drain;
GRANT UPDATE (revision, confirmed_revision, synced_at) ON TABLE runtime.spend_policy_revision TO example_outbox_drain;
GRANT SELECT (admitted_at) ON TABLE runtime.rate_limit_admit TO example_runtime_prune;
GRANT DELETE ON TABLE runtime.rate_limit_admit TO example_runtime_prune;
GRANT SELECT (window_day) ON TABLE runtime.budget_spend TO example_runtime_prune;
GRANT DELETE ON TABLE runtime.budget_spend TO example_runtime_prune;
GRANT SELECT (window_day) ON TABLE runtime.budget_spend_micro TO example_runtime_prune;
GRANT DELETE ON TABLE runtime.budget_spend_micro TO example_runtime_prune;
GRANT SELECT (ctid, status, completed_at, lease_expires_at) ON TABLE runtime.idempotency_key TO example_runtime_prune;
GRANT DELETE ON TABLE runtime.idempotency_key TO example_runtime_prune;
