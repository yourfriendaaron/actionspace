-- The role split (DATA-05) of an app with a search domain. The migration runner
-- (applyMigrations, @yourfriendaaron/runtime-pg) re-applies it after the
-- numbered migrations on every run and tolerates only a failing CREATE ROLE, so
-- every other statement here is safe to repeat. Role names are synthetic.
-- db/roles.ts names the role each unit of work assumes.

CREATE ROLE briefing_migration_owner NOLOGIN;
CREATE ROLE briefing_app_invocation NOLOGIN;
CREATE ROLE briefing_investors_runtime NOLOGIN;
CREATE ROLE briefing_investors_reader NOLOGIN;
CREATE ROLE briefing_contacts_runtime NOLOGIN;
CREATE ROLE briefing_contacts_reader NOLOGIN;
CREATE ROLE briefing_clinical_runtime NOLOGIN;
CREATE ROLE briefing_clinical_reader NOLOGIN;
CREATE ROLE briefing_briefings_runtime NOLOGIN;
CREATE ROLE briefing_briefings_reader NOLOGIN;
CREATE ROLE briefing_search_runtime NOLOGIN;
CREATE ROLE briefing_search_reader NOLOGIN;
CREATE ROLE briefing_outbox_drain NOLOGIN;
CREATE ROLE briefing_runtime_prune NOLOGIN;

-- The owner holds the DDL; once it exists the runner assumes it for new
-- migrations. It owns the search domain's two read views, which read as their
-- owner and so carry no policy test.
ALTER SCHEMA investors OWNER TO briefing_migration_owner;
ALTER TABLE investors.firms OWNER TO briefing_migration_owner;
ALTER TABLE investors.backings OWNER TO briefing_migration_owner;
ALTER TABLE investors.enquiries OWNER TO briefing_migration_owner;
ALTER FUNCTION investors.maintain_updated_at() OWNER TO briefing_migration_owner;
ALTER SCHEMA contacts OWNER TO briefing_migration_owner;
ALTER TABLE contacts.books OWNER TO briefing_migration_owner;
ALTER TABLE contacts.book_members OWNER TO briefing_migration_owner;
ALTER TABLE contacts.people OWNER TO briefing_migration_owner;
ALTER FUNCTION contacts.maintain_updated_at() OWNER TO briefing_migration_owner;
ALTER SCHEMA clinical OWNER TO briefing_migration_owner;
ALTER TABLE clinical.sites OWNER TO briefing_migration_owner;
ALTER TABLE clinical.sponsors OWNER TO briefing_migration_owner;
ALTER FUNCTION clinical.maintain_updated_at() OWNER TO briefing_migration_owner;
ALTER SCHEMA briefings OWNER TO briefing_migration_owner;
ALTER TABLE briefings.drafts OWNER TO briefing_migration_owner;
ALTER FUNCTION briefings.maintain_updated_at() OWNER TO briefing_migration_owner;
ALTER SCHEMA search OWNER TO briefing_migration_owner;
ALTER TABLE search.resource_types OWNER TO briefing_migration_owner;
ALTER TABLE search.search_entries OWNER TO briefing_migration_owner;
ALTER TABLE search.shared_keys OWNER TO briefing_migration_owner;
ALTER VIEW search.search_entries_read OWNER TO briefing_migration_owner;
ALTER VIEW search.shared_keys_read OWNER TO briefing_migration_owner;
ALTER FUNCTION search.search_entries_before_update() OWNER TO briefing_migration_owner;
ALTER SCHEMA runtime OWNER TO briefing_migration_owner;
ALTER TABLE runtime.rate_limit_admit OWNER TO briefing_migration_owner;
ALTER TABLE runtime.budget_spend OWNER TO briefing_migration_owner;
ALTER TABLE runtime.budget_spend_micro OWNER TO briefing_migration_owner;
ALTER TABLE runtime.spend_policy_cap OWNER TO briefing_migration_owner;
ALTER TABLE runtime.spend_policy_revision OWNER TO briefing_migration_owner;
ALTER TABLE runtime.idempotency_key OWNER TO briefing_migration_owner;
ALTER TABLE runtime.audit_outbox OWNER TO briefing_migration_owner;
ALTER TABLE runtime.job_subject_lease OWNER TO briefing_migration_owner;
ALTER TABLE runtime.effect_intent OWNER TO briefing_migration_owner;

REVOKE ALL ON SCHEMA public FROM PUBLIC;

-- Each domain's tables, by name (DATA-05a). The contacts tables are under
-- row-level security (DATA-21), which binds both contacts roles: neither owns
-- a table. No code updates a contacts row: a member is added with ON
-- CONFLICT DO NOTHING, which needs no UPDATE, so the contacts runtime role
-- holds none on them.
GRANT USAGE ON SCHEMA investors TO briefing_investors_runtime;
GRANT USAGE ON SCHEMA investors TO briefing_investors_reader;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE investors.firms TO briefing_investors_runtime;
GRANT SELECT ON TABLE investors.firms TO briefing_investors_reader;
GRANT SELECT, INSERT ON TABLE investors.backings TO briefing_investors_runtime;
GRANT SELECT ON TABLE investors.backings TO briefing_investors_reader;
GRANT SELECT, INSERT ON TABLE investors.enquiries TO briefing_investors_runtime;
GRANT SELECT ON TABLE investors.enquiries TO briefing_investors_reader;

GRANT USAGE ON SCHEMA contacts TO briefing_contacts_runtime;
GRANT USAGE ON SCHEMA contacts TO briefing_contacts_reader;
GRANT SELECT, INSERT, DELETE ON TABLE contacts.books TO briefing_contacts_runtime;
GRANT SELECT ON TABLE contacts.books TO briefing_contacts_reader;
GRANT SELECT, INSERT, DELETE ON TABLE contacts.book_members TO briefing_contacts_runtime;
GRANT SELECT ON TABLE contacts.book_members TO briefing_contacts_reader;
GRANT SELECT, INSERT, DELETE ON TABLE contacts.people TO briefing_contacts_runtime;
GRANT SELECT ON TABLE contacts.people TO briefing_contacts_reader;

GRANT USAGE ON SCHEMA clinical TO briefing_clinical_runtime;
GRANT USAGE ON SCHEMA clinical TO briefing_clinical_reader;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE clinical.sites TO briefing_clinical_runtime;
GRANT SELECT ON TABLE clinical.sites TO briefing_clinical_reader;
GRANT SELECT, INSERT ON TABLE clinical.sponsors TO briefing_clinical_runtime;
GRANT SELECT ON TABLE clinical.sponsors TO briefing_clinical_reader;

-- A draft is staged, its confirmation stamped, and removed by the erasure of
-- a person it cites or answers (DATA-20). The table is under row-level
-- security, which binds both briefings roles (DATA-21): neither owns it. The
-- briefing capability's own unit assumes the read-only role and reads nothing.
GRANT USAGE ON SCHEMA briefings TO briefing_briefings_runtime;
GRANT USAGE ON SCHEMA briefings TO briefing_briefings_reader;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE briefings.drafts TO briefing_briefings_runtime;
GRANT SELECT ON TABLE briefings.drafts TO briefing_briefings_reader;

-- The search domain's read-only role: DATA-05 owes one per domain, and no unit
-- of work assumes it. The search capability runs as briefing_search_runtime,
-- because this role holds none of the relationship columns the permission
-- check joins: a search wired to it would read every card with no
-- relationship check.
GRANT USAGE ON SCHEMA search TO briefing_search_reader;
GRANT SELECT ON TABLE search.resource_types TO briefing_search_reader;
GRANT SELECT ON TABLE search.search_entries TO briefing_search_reader;
GRANT SELECT ON TABLE search.shared_keys TO briefing_search_reader;

-- runtime-pg's control tables: exactly controlTableGrants({ invocation:
-- "briefing_app_invocation", domains: the four domain runtime roles and the
-- search runtime role, drain: "briefing_outbox_drain", prune:
-- "briefing_runtime_prune" }), which a test pins. The search runtime role is
-- among them for the embedding fill, whose unit stages its own audit row.
-- runtime.job_subject_lease is owned here and granted to no role: this
-- example runs no job. An app with a job adds jobSubjectLeaseGrants({ job })
-- for its job role. runtime.effect_intent is owned here and granted to no
-- role: this example stages no effect through createPgEffectIntents. An app
-- that does adds effectIntentGrants({ invocation, domains, prune, erasure }).
GRANT USAGE ON SCHEMA runtime TO briefing_app_invocation;
GRANT USAGE ON SCHEMA runtime TO briefing_investors_runtime;
GRANT USAGE ON SCHEMA runtime TO briefing_contacts_runtime;
GRANT USAGE ON SCHEMA runtime TO briefing_clinical_runtime;
GRANT USAGE ON SCHEMA runtime TO briefing_briefings_runtime;
GRANT USAGE ON SCHEMA runtime TO briefing_search_runtime;
GRANT USAGE ON SCHEMA runtime TO briefing_outbox_drain;
GRANT USAGE ON SCHEMA runtime TO briefing_runtime_prune;
GRANT SELECT, INSERT, DELETE ON TABLE runtime.rate_limit_admit TO briefing_app_invocation;
GRANT SELECT, INSERT ON TABLE runtime.budget_spend TO briefing_app_invocation;
GRANT UPDATE (amount) ON TABLE runtime.budget_spend TO briefing_app_invocation;
GRANT SELECT, INSERT ON TABLE runtime.budget_spend_micro TO briefing_app_invocation;
GRANT UPDATE (amount, budget_subject, chat_amount, background_amount) ON TABLE runtime.budget_spend_micro TO briefing_app_invocation;
GRANT SELECT ON TABLE runtime.spend_policy_cap TO briefing_app_invocation;
GRANT SELECT, INSERT, DELETE ON TABLE runtime.idempotency_key TO briefing_app_invocation;
GRANT UPDATE (intent_hash, claim_token, status, output, unobserved, claimed_at, lease_expires_at, completed_at) ON TABLE runtime.idempotency_key TO briefing_app_invocation;
GRANT INSERT ON TABLE runtime.audit_outbox TO briefing_app_invocation;
GRANT SELECT (capability, principal_sub, key, claim_token, status) ON TABLE runtime.idempotency_key TO briefing_investors_runtime;
GRANT UPDATE (status, output, unobserved, completed_at, lease_expires_at) ON TABLE runtime.idempotency_key TO briefing_investors_runtime;
GRANT INSERT ON TABLE runtime.audit_outbox TO briefing_investors_runtime;
GRANT SELECT (capability, principal_sub, key, claim_token, status) ON TABLE runtime.idempotency_key TO briefing_contacts_runtime;
GRANT UPDATE (status, output, unobserved, completed_at, lease_expires_at) ON TABLE runtime.idempotency_key TO briefing_contacts_runtime;
GRANT INSERT ON TABLE runtime.audit_outbox TO briefing_contacts_runtime;
GRANT SELECT (capability, principal_sub, key, claim_token, status) ON TABLE runtime.idempotency_key TO briefing_clinical_runtime;
GRANT UPDATE (status, output, unobserved, completed_at, lease_expires_at) ON TABLE runtime.idempotency_key TO briefing_clinical_runtime;
GRANT INSERT ON TABLE runtime.audit_outbox TO briefing_clinical_runtime;
GRANT SELECT (capability, principal_sub, key, claim_token, status) ON TABLE runtime.idempotency_key TO briefing_briefings_runtime;
GRANT UPDATE (status, output, unobserved, completed_at, lease_expires_at) ON TABLE runtime.idempotency_key TO briefing_briefings_runtime;
GRANT INSERT ON TABLE runtime.audit_outbox TO briefing_briefings_runtime;
GRANT SELECT (capability, principal_sub, key, claim_token, status) ON TABLE runtime.idempotency_key TO briefing_search_runtime;
GRANT UPDATE (status, output, unobserved, completed_at, lease_expires_at) ON TABLE runtime.idempotency_key TO briefing_search_runtime;
GRANT INSERT ON TABLE runtime.audit_outbox TO briefing_search_runtime;
GRANT SELECT, DELETE ON TABLE runtime.audit_outbox TO briefing_outbox_drain;
GRANT UPDATE (delivered_at, quarantined_at, quarantine_status, quarantine_count, redriven_at, settled_at, settle_reason, settle_correlation_id) ON TABLE runtime.audit_outbox TO briefing_outbox_drain;
GRANT SELECT ON TABLE runtime.budget_spend_micro TO briefing_outbox_drain;
GRANT UPDATE (reported_amount) ON TABLE runtime.budget_spend_micro TO briefing_outbox_drain;
GRANT SELECT, INSERT, DELETE ON TABLE runtime.spend_policy_cap TO briefing_outbox_drain;
GRANT UPDATE (currency, amount) ON TABLE runtime.spend_policy_cap TO briefing_outbox_drain;
GRANT SELECT, INSERT ON TABLE runtime.spend_policy_revision TO briefing_outbox_drain;
GRANT UPDATE (revision, confirmed_revision, synced_at) ON TABLE runtime.spend_policy_revision TO briefing_outbox_drain;
GRANT SELECT (admitted_at) ON TABLE runtime.rate_limit_admit TO briefing_runtime_prune;
GRANT DELETE ON TABLE runtime.rate_limit_admit TO briefing_runtime_prune;
GRANT SELECT (window_day) ON TABLE runtime.budget_spend TO briefing_runtime_prune;
GRANT DELETE ON TABLE runtime.budget_spend TO briefing_runtime_prune;
GRANT SELECT (window_day) ON TABLE runtime.budget_spend_micro TO briefing_runtime_prune;
GRANT DELETE ON TABLE runtime.budget_spend_micro TO briefing_runtime_prune;
GRANT SELECT (ctid, status, completed_at, lease_expires_at) ON TABLE runtime.idempotency_key TO briefing_runtime_prune;
GRANT DELETE ON TABLE runtime.idempotency_key TO briefing_runtime_prune;

-- The search grants (DATA-05a): exactly searchTableGrants({ search:
-- "briefing_search_runtime", domains: each domain runtime role with the
-- resource types it declares, relationships: the two relations of
-- authz/visibility.ts, embeddings: {}, owner: "briefing_migration_owner" }),
-- which a test pins. Of contacts the search runtime role reads the
-- relationship columns alone: a membership's book and member, and a book's id
-- and owner. USAGE on public is for pg_trgm and vector, whose operators the
-- two ranking legs name there, and the migration owner's for vector, whose
-- operator classes, types and functions a vector index switch names. UPDATE on an
-- entry's embedding and model id is the embedding fill's, and the one write
-- the search runtime role holds on a search table. The last statements keep
-- search.resource_types saying which role owns each searchable resource type.
GRANT USAGE ON SCHEMA search TO briefing_search_runtime;
GRANT USAGE ON SCHEMA search TO briefing_investors_runtime;
GRANT USAGE ON SCHEMA search TO briefing_contacts_runtime;
GRANT USAGE ON SCHEMA search TO briefing_clinical_runtime;
GRANT USAGE ON SCHEMA contacts TO briefing_search_runtime;
GRANT USAGE ON SCHEMA public TO briefing_search_runtime;
GRANT USAGE ON SCHEMA public TO briefing_migration_owner;
GRANT SELECT (book_id, user_sub) ON TABLE contacts.book_members TO briefing_search_runtime;
GRANT SELECT (id, owner_sub) ON TABLE contacts.books TO briefing_search_runtime;
GRANT SELECT ON TABLE search.resource_types TO briefing_search_runtime;
GRANT SELECT (resource_type, owner_role) ON TABLE search.resource_types TO briefing_investors_runtime;
GRANT SELECT (resource_type, owner_role) ON TABLE search.resource_types TO briefing_contacts_runtime;
GRANT SELECT (resource_type, owner_role) ON TABLE search.resource_types TO briefing_clinical_runtime;
GRANT SELECT ON TABLE search.search_entries TO briefing_search_runtime;
GRANT SELECT ON TABLE search.shared_keys TO briefing_search_runtime;
GRANT SELECT ON TABLE search.search_entries_read TO briefing_search_runtime;
GRANT SELECT ON TABLE search.shared_keys_read TO briefing_search_runtime;
GRANT UPDATE (embedding, model_id) ON TABLE search.search_entries TO briefing_search_runtime;
GRANT SELECT (id, resource_type, row_id, chunk) ON TABLE search.search_entries TO briefing_investors_runtime;
GRANT INSERT (resource_type, row_id, chunk, governing_resource_type, governing_resource_id, data_class, title, card_text, render_data, deep_link, source_updated_at) ON TABLE search.search_entries TO briefing_investors_runtime;
GRANT UPDATE (governing_resource_type, governing_resource_id, data_class, title, card_text, render_data, deep_link, source_updated_at, deleted_at) ON TABLE search.search_entries TO briefing_investors_runtime;
GRANT DELETE ON TABLE search.search_entries TO briefing_investors_runtime;
GRANT SELECT (search_entry_id) ON TABLE search.shared_keys TO briefing_investors_runtime;
GRANT INSERT, DELETE ON TABLE search.shared_keys TO briefing_investors_runtime;
GRANT SELECT (id, resource_type, row_id, chunk) ON TABLE search.search_entries TO briefing_contacts_runtime;
GRANT INSERT (resource_type, row_id, chunk, governing_resource_type, governing_resource_id, data_class, title, card_text, render_data, deep_link, source_updated_at) ON TABLE search.search_entries TO briefing_contacts_runtime;
GRANT UPDATE (governing_resource_type, governing_resource_id, data_class, title, card_text, render_data, deep_link, source_updated_at, deleted_at) ON TABLE search.search_entries TO briefing_contacts_runtime;
GRANT DELETE ON TABLE search.search_entries TO briefing_contacts_runtime;
GRANT SELECT (search_entry_id) ON TABLE search.shared_keys TO briefing_contacts_runtime;
GRANT INSERT, DELETE ON TABLE search.shared_keys TO briefing_contacts_runtime;
GRANT SELECT (id, resource_type, row_id, chunk) ON TABLE search.search_entries TO briefing_clinical_runtime;
GRANT INSERT (resource_type, row_id, chunk, governing_resource_type, governing_resource_id, data_class, title, card_text, render_data, deep_link, source_updated_at) ON TABLE search.search_entries TO briefing_clinical_runtime;
GRANT UPDATE (governing_resource_type, governing_resource_id, data_class, title, card_text, render_data, deep_link, source_updated_at, deleted_at) ON TABLE search.search_entries TO briefing_clinical_runtime;
GRANT DELETE ON TABLE search.search_entries TO briefing_clinical_runtime;
GRANT SELECT (search_entry_id) ON TABLE search.shared_keys TO briefing_clinical_runtime;
GRANT INSERT, DELETE ON TABLE search.shared_keys TO briefing_clinical_runtime;
DELETE FROM search.resource_types WHERE resource_type NOT IN ('investors.firm', 'investors.enquiry', 'contacts.person', 'clinical.site', 'clinical.sponsor');
INSERT INTO search.resource_types (resource_type, owner_role) VALUES ('investors.firm', 'briefing_investors_runtime') ON CONFLICT (resource_type) DO UPDATE SET owner_role = EXCLUDED.owner_role;
INSERT INTO search.resource_types (resource_type, owner_role) VALUES ('investors.enquiry', 'briefing_investors_runtime') ON CONFLICT (resource_type) DO UPDATE SET owner_role = EXCLUDED.owner_role;
INSERT INTO search.resource_types (resource_type, owner_role) VALUES ('contacts.person', 'briefing_contacts_runtime') ON CONFLICT (resource_type) DO UPDATE SET owner_role = EXCLUDED.owner_role;
INSERT INTO search.resource_types (resource_type, owner_role) VALUES ('clinical.site', 'briefing_clinical_runtime') ON CONFLICT (resource_type) DO UPDATE SET owner_role = EXCLUDED.owner_role;
INSERT INTO search.resource_types (resource_type, owner_role) VALUES ('clinical.sponsor', 'briefing_clinical_runtime') ON CONFLICT (resource_type) DO UPDATE SET owner_role = EXCLUDED.owner_role;
