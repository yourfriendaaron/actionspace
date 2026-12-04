-- The role split (DATA-05) of the invoice-approval example: one domain,
-- billing, with its invoices and their files. The migration runner
-- (applyMigrations, @yourfriendaaron/runtime-pg) re-applies it after the
-- numbered migrations on every run and tolerates only a failing CREATE ROLE,
-- so every other statement here is safe to repeat. Role names are synthetic.

CREATE ROLE billing_migration_owner NOLOGIN;
CREATE ROLE billing_app_invocation NOLOGIN;
CREATE ROLE billing_runtime NOLOGIN;
CREATE ROLE billing_reader NOLOGIN;
CREATE ROLE billing_outbox_drain NOLOGIN;
CREATE ROLE billing_runtime_prune NOLOGIN;

-- The owner holds the DDL. It owns the two tables under row-level security,
-- which bind every runtime role because none owns them (DATA-21).
ALTER SCHEMA billing OWNER TO billing_migration_owner;
ALTER TABLE billing.invoices OWNER TO billing_migration_owner;
ALTER TABLE billing.invoice_members OWNER TO billing_migration_owner;
ALTER TABLE billing.files OWNER TO billing_migration_owner;
ALTER FUNCTION billing.files_before_update() OWNER TO billing_migration_owner;

REVOKE ALL ON SCHEMA public FROM PUBLIC;

-- The billing domain (DATA-05a): its runtime role writes an invoice and reads
-- who works on it, and erase_invoice deletes both (DATA-20); its read-only
-- role reads both. The files table is
-- exactly filesTableGrants({ runtime: "billing_runtime", read_only: "billing_reader" }, "billing.files").
GRANT SELECT, UPDATE, DELETE ON TABLE billing.invoices TO billing_runtime;
GRANT SELECT ON TABLE billing.invoices TO billing_reader;
GRANT SELECT, DELETE ON TABLE billing.invoice_members TO billing_runtime;
GRANT SELECT ON TABLE billing.invoice_members TO billing_reader;
GRANT USAGE ON SCHEMA billing TO billing_runtime;
GRANT USAGE ON SCHEMA billing TO billing_reader;
GRANT SELECT, DELETE ON TABLE billing.files TO billing_runtime;
GRANT INSERT (id, governing_resource_type, governing_resource_id, object_key, declared_content_type, byte_size, filename, data_class) ON TABLE billing.files TO billing_runtime;
GRANT UPDATE (state, sniffed_content_type, deleted_at) ON TABLE billing.files TO billing_runtime;
GRANT SELECT ON TABLE billing.files TO billing_reader;

-- runtime-pg control tables: exactly controlTableGrants({ invocation:
-- "billing_app_invocation", domains: ["billing_runtime"], drain: "billing_outbox_drain",
-- prune: "billing_runtime_prune" }).
GRANT USAGE ON SCHEMA runtime TO billing_app_invocation;
GRANT USAGE ON SCHEMA runtime TO billing_runtime;
GRANT USAGE ON SCHEMA runtime TO billing_outbox_drain;
GRANT USAGE ON SCHEMA runtime TO billing_runtime_prune;
GRANT SELECT, INSERT, DELETE ON TABLE runtime.rate_limit_admit TO billing_app_invocation;
GRANT SELECT, INSERT ON TABLE runtime.budget_spend TO billing_app_invocation;
GRANT UPDATE (amount) ON TABLE runtime.budget_spend TO billing_app_invocation;
GRANT SELECT, INSERT ON TABLE runtime.budget_spend_micro TO billing_app_invocation;
GRANT UPDATE (amount, budget_subject, chat_amount, background_amount) ON TABLE runtime.budget_spend_micro TO billing_app_invocation;
GRANT SELECT ON TABLE runtime.spend_policy_cap TO billing_app_invocation;
GRANT SELECT, INSERT, DELETE ON TABLE runtime.idempotency_key TO billing_app_invocation;
GRANT UPDATE (intent_hash, claim_token, status, output, unobserved, claimed_at, lease_expires_at, completed_at) ON TABLE runtime.idempotency_key TO billing_app_invocation;
GRANT INSERT ON TABLE runtime.audit_outbox TO billing_app_invocation;
GRANT SELECT (capability, principal_sub, key, claim_token, status) ON TABLE runtime.idempotency_key TO billing_runtime;
GRANT UPDATE (status, output, unobserved, completed_at, lease_expires_at) ON TABLE runtime.idempotency_key TO billing_runtime;
GRANT INSERT ON TABLE runtime.audit_outbox TO billing_runtime;
GRANT SELECT, DELETE ON TABLE runtime.audit_outbox TO billing_outbox_drain;
GRANT UPDATE (delivered_at, quarantined_at, quarantine_status, quarantine_count, redriven_at, settled_at, settle_reason, settle_correlation_id) ON TABLE runtime.audit_outbox TO billing_outbox_drain;
GRANT SELECT ON TABLE runtime.budget_spend_micro TO billing_outbox_drain;
GRANT UPDATE (reported_amount) ON TABLE runtime.budget_spend_micro TO billing_outbox_drain;
GRANT SELECT, INSERT, DELETE ON TABLE runtime.spend_policy_cap TO billing_outbox_drain;
GRANT UPDATE (currency, amount) ON TABLE runtime.spend_policy_cap TO billing_outbox_drain;
GRANT SELECT, INSERT ON TABLE runtime.spend_policy_revision TO billing_outbox_drain;
GRANT UPDATE (revision, confirmed_revision, synced_at) ON TABLE runtime.spend_policy_revision TO billing_outbox_drain;
GRANT SELECT (admitted_at) ON TABLE runtime.rate_limit_admit TO billing_runtime_prune;
GRANT DELETE ON TABLE runtime.rate_limit_admit TO billing_runtime_prune;
GRANT SELECT (window_day) ON TABLE runtime.budget_spend TO billing_runtime_prune;
GRANT DELETE ON TABLE runtime.budget_spend TO billing_runtime_prune;
GRANT SELECT (window_day) ON TABLE runtime.budget_spend_micro TO billing_runtime_prune;
GRANT DELETE ON TABLE runtime.budget_spend_micro TO billing_runtime_prune;
GRANT SELECT (ctid, status, completed_at, lease_expires_at) ON TABLE runtime.idempotency_key TO billing_runtime_prune;
GRANT DELETE ON TABLE runtime.idempotency_key TO billing_runtime_prune;
