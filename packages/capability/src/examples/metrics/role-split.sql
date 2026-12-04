-- The role split (DATA-05) of the metrics example: the billing domain of
-- invoice-approval, its invoices and their files, read by a runtime and a
-- read-only role;
-- the metric domain's subscriptions, which the runtime role reads and writes;
-- and the notifications domain, which the runtime role stages into, its own
-- roles read and set preferences in, the drain delivers from and the prune
-- role erases a subject's rows from.
-- The migration runner (applyMigrations, @yourfriendaaron/runtime-pg)
-- re-applies it after the numbered migrations on every run and tolerates only
-- a failing CREATE ROLE, so every other statement here is safe to repeat. Role
-- names are synthetic and differ from invoice-approval's, so both examples'
-- live tests can run against one server.

CREATE ROLE metrics_migration_owner NOLOGIN;
CREATE ROLE metrics_app_invocation NOLOGIN;
CREATE ROLE metrics_runtime NOLOGIN;
CREATE ROLE metrics_reader NOLOGIN;
CREATE ROLE metrics_outbox_drain NOLOGIN;
CREATE ROLE metrics_runtime_prune NOLOGIN;
CREATE ROLE metrics_notifications NOLOGIN;
CREATE ROLE metrics_notifications_reader NOLOGIN;
CREATE ROLE metrics_notification_drain NOLOGIN;
CREATE ROLE metrics_notification_prune NOLOGIN;

-- The owner holds the DDL. It owns the tables under row-level security,
-- which bind every runtime role because none owns them (DATA-21).
ALTER SCHEMA billing OWNER TO metrics_migration_owner;
ALTER TABLE billing.invoices OWNER TO metrics_migration_owner;
ALTER TABLE billing.invoice_members OWNER TO metrics_migration_owner;
ALTER TABLE billing.files OWNER TO metrics_migration_owner;
ALTER SCHEMA metric OWNER TO metrics_migration_owner;
ALTER TABLE metric.subscriptions OWNER TO metrics_migration_owner;
ALTER SCHEMA notifications OWNER TO metrics_migration_owner;
ALTER TABLE notifications.notifications OWNER TO metrics_migration_owner;
ALTER TABLE notifications.preferences OWNER TO metrics_migration_owner;

REVOKE ALL ON SCHEMA public FROM PUBLIC;

-- The billing domain (DATA-05a): the metrics only read, so both roles hold
-- SELECT on the invoices, their files and who works on them, and nothing
-- more. A file row is seen through its invoice's members (0001_files.sql).
GRANT SELECT ON TABLE billing.invoices TO metrics_runtime;
GRANT SELECT ON TABLE billing.invoices TO metrics_reader;
GRANT SELECT ON TABLE billing.files TO metrics_runtime;
GRANT SELECT ON TABLE billing.files TO metrics_reader;
GRANT SELECT ON TABLE billing.invoice_members TO metrics_runtime;
GRANT SELECT ON TABLE billing.invoice_members TO metrics_reader;
GRANT USAGE ON SCHEMA billing TO metrics_runtime;
GRANT USAGE ON SCHEMA billing TO metrics_reader;

-- The metric domain: a subscriber's own rows, under the owner policy on
-- subscriber_sub. The runtime role writes them and the read-only role lists
-- them; the evaluation job's service reads every row through the visibility
-- bypass the policy honours.
GRANT USAGE ON SCHEMA metric TO metrics_runtime;
GRANT USAGE ON SCHEMA metric TO metrics_reader;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE metric.subscriptions TO metrics_runtime;
GRANT SELECT ON TABLE metric.subscriptions TO metrics_reader;

-- The notifications domain: notificationTableGrants({ notifications:
-- "metrics_notifications", reader: "metrics_notifications_reader", domains:
-- ["metrics_runtime"], drain: "metrics_notification_drain", prune:
-- "metrics_notification_prune" }), and nothing more: the metric domain's
-- role stages notifications and reaches no preference. The erasure path
-- (erasure.ts, DATA-20) runs on the runtime role's unit and deletes the
-- subject's staged notifications and preferences as the prune role, in the
-- same transaction (eraseNotificationSubject).
GRANT USAGE ON SCHEMA notifications TO metrics_notifications;
GRANT USAGE ON SCHEMA notifications TO metrics_notifications_reader;
GRANT USAGE ON SCHEMA notifications TO metrics_runtime;
GRANT USAGE ON SCHEMA notifications TO metrics_notification_drain;
GRANT USAGE ON SCHEMA notifications TO metrics_notification_prune;
GRANT INSERT (recipient_sub, kind, staging_capability, origin_sub, principal_sub, correlation_id, record_type, record_id, parameters, idempotency_key, staged_at, expires_at, envelope_id, agent_sub) ON TABLE notifications.notifications TO metrics_runtime;
GRANT SELECT (id, kind, recipient_sub, record_type, record_id, status, attempt_count, staged_at, expires_at, outcome_at) ON TABLE notifications.notifications TO metrics_notifications;
GRANT SELECT, INSERT ON TABLE notifications.preferences TO metrics_notifications;
GRANT UPDATE (opted_out, updated_at) ON TABLE notifications.preferences TO metrics_notifications;
GRANT SELECT (id, kind, recipient_sub, record_type, record_id, status, attempt_count, staged_at, expires_at, outcome_at) ON TABLE notifications.notifications TO metrics_notifications_reader;
GRANT SELECT ON TABLE notifications.preferences TO metrics_notifications_reader;
GRANT SELECT ON TABLE notifications.notifications TO metrics_notification_drain;
GRANT UPDATE (status, attempt_count, next_attempt_at, retry_from, outcome_at, refusal_status) ON TABLE notifications.notifications TO metrics_notification_drain;
GRANT SELECT ON TABLE notifications.preferences TO metrics_notification_drain;
GRANT SELECT (ctid, outcome_at, recipient_sub) ON TABLE notifications.notifications TO metrics_notification_prune;
GRANT DELETE ON TABLE notifications.notifications TO metrics_notification_prune;
GRANT SELECT (user_sub) ON TABLE notifications.preferences TO metrics_notification_prune;
GRANT DELETE ON TABLE notifications.preferences TO metrics_notification_prune;

-- runtime-pg control tables: exactly controlTableGrants({ invocation:
-- "metrics_app_invocation", domains: ["metrics_runtime", "metrics_notifications"],
-- drain: "metrics_outbox_drain", prune: "metrics_runtime_prune" }): the notifications
-- domain's role runs the delivery job's and the preference units.
GRANT USAGE ON SCHEMA runtime TO metrics_app_invocation;
GRANT USAGE ON SCHEMA runtime TO metrics_runtime;
GRANT USAGE ON SCHEMA runtime TO metrics_notifications;
GRANT USAGE ON SCHEMA runtime TO metrics_outbox_drain;
GRANT USAGE ON SCHEMA runtime TO metrics_runtime_prune;
GRANT SELECT, INSERT, DELETE ON TABLE runtime.rate_limit_admit TO metrics_app_invocation;
GRANT SELECT, INSERT ON TABLE runtime.budget_spend TO metrics_app_invocation;
GRANT UPDATE (amount) ON TABLE runtime.budget_spend TO metrics_app_invocation;
GRANT SELECT, INSERT ON TABLE runtime.budget_spend_micro TO metrics_app_invocation;
GRANT UPDATE (amount, budget_subject, chat_amount, background_amount) ON TABLE runtime.budget_spend_micro TO metrics_app_invocation;
GRANT SELECT ON TABLE runtime.spend_policy_cap TO metrics_app_invocation;
GRANT SELECT, INSERT, DELETE ON TABLE runtime.idempotency_key TO metrics_app_invocation;
GRANT UPDATE (intent_hash, claim_token, status, output, unobserved, claimed_at, lease_expires_at, completed_at) ON TABLE runtime.idempotency_key TO metrics_app_invocation;
GRANT INSERT ON TABLE runtime.audit_outbox TO metrics_app_invocation;
GRANT SELECT (capability, principal_sub, key, claim_token, status) ON TABLE runtime.idempotency_key TO metrics_runtime;
GRANT UPDATE (status, output, unobserved, completed_at, lease_expires_at) ON TABLE runtime.idempotency_key TO metrics_runtime;
GRANT INSERT ON TABLE runtime.audit_outbox TO metrics_runtime;
GRANT SELECT (capability, principal_sub, key, claim_token, status) ON TABLE runtime.idempotency_key TO metrics_notifications;
GRANT UPDATE (status, output, unobserved, completed_at, lease_expires_at) ON TABLE runtime.idempotency_key TO metrics_notifications;
GRANT INSERT ON TABLE runtime.audit_outbox TO metrics_notifications;
GRANT SELECT, DELETE ON TABLE runtime.audit_outbox TO metrics_outbox_drain;
GRANT UPDATE (delivered_at, quarantined_at, quarantine_status, quarantine_count, redriven_at, settled_at, settle_reason, settle_correlation_id) ON TABLE runtime.audit_outbox TO metrics_outbox_drain;
GRANT SELECT ON TABLE runtime.budget_spend_micro TO metrics_outbox_drain;
GRANT UPDATE (reported_amount) ON TABLE runtime.budget_spend_micro TO metrics_outbox_drain;
GRANT SELECT, INSERT, DELETE ON TABLE runtime.spend_policy_cap TO metrics_outbox_drain;
GRANT UPDATE (currency, amount) ON TABLE runtime.spend_policy_cap TO metrics_outbox_drain;
GRANT SELECT, INSERT ON TABLE runtime.spend_policy_revision TO metrics_outbox_drain;
GRANT UPDATE (revision, confirmed_revision, synced_at) ON TABLE runtime.spend_policy_revision TO metrics_outbox_drain;
GRANT SELECT (admitted_at) ON TABLE runtime.rate_limit_admit TO metrics_runtime_prune;
GRANT DELETE ON TABLE runtime.rate_limit_admit TO metrics_runtime_prune;
GRANT SELECT (window_day) ON TABLE runtime.budget_spend TO metrics_runtime_prune;
GRANT DELETE ON TABLE runtime.budget_spend TO metrics_runtime_prune;
GRANT SELECT (window_day) ON TABLE runtime.budget_spend_micro TO metrics_runtime_prune;
GRANT DELETE ON TABLE runtime.budget_spend_micro TO metrics_runtime_prune;
GRANT SELECT (ctid, status, completed_at, lease_expires_at) ON TABLE runtime.idempotency_key TO metrics_runtime_prune;
GRANT DELETE ON TABLE runtime.idempotency_key TO metrics_runtime_prune;
