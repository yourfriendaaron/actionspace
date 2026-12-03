-- A domain's lineage table (`DATA-25`): one row per source of each derived
-- record, written by the runtime on a learning write's own unit, never by the
-- model. Rendered by runtime-pg's `renderLineageMigration` into the owning
-- domain's schema; the domain's roles reach it under the grants
-- `lineageTableGrants` renders.
--
-- The lineage is stored flattened: a derived source adds its own sources, so
-- every record derived from a source, at any depth, has a row naming it, and
-- the derived erasure finds them all with one lookup by source (`DATA-20a`).
-- A row holds ids only, never text.
CREATE TABLE __SCHEMA__.lineage (
  record_type text NOT NULL,
  record_id text NOT NULL,
  source_type text NOT NULL,
  source_id text NOT NULL,
  CONSTRAINT pk_lineage PRIMARY KEY (record_type, record_id, source_type, source_id),
  CONSTRAINT ck_lineage_named CHECK (record_type <> '' AND record_id <> '' AND source_type <> '' AND source_id <> ''),
  -- A whole-type read is refused `lineage_unnamed` before the write; none is stored.
  CONSTRAINT ck_lineage_source_named CHECK (source_id <> '*'),
  CONSTRAINT ck_lineage_not_own_source CHECK (NOT (source_type = record_type AND source_id = record_id))
);
--> statement-breakpoint
-- The one lookup the derived erasure makes: every record a source reached.
CREATE INDEX idx_lineage_source_type_source_id
  ON __SCHEMA__.lineage (source_type, source_id);
--> statement-breakpoint
-- A row is reached where its derived record is: the record's own table is
-- read in the policy, so that table's row-level security, owner or
-- relationship, decides (`DATA-21`, `AUTHZ-10`), or under the bypass. The one
-- policy covers every command, so a row is written only for a record the
-- writer reaches. Enabled and not forced: the migration owner owns the table
-- and is never a unit's role, and every runtime role is bound because none is
-- the owner. A derived type added later renders the policy in a new migration.
ALTER TABLE __SCHEMA__.lineage ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY lineage_visible ON __SCHEMA__.lineage
  USING (
    current_setting('__BYPASS_SETTING__', true) = 'on'
__VISIBLE_WHEN__
  );
--> statement-breakpoint
-- The agent worker's one read of the table (`DATA-25`): the stored lineage
-- of the derived records an agent task read, so its read set carries their
-- sources, a derived source of this domain's among them. It runs as the
-- table's owner, past the policy, since the worker holds no principal's
-- session; it answers by named record alone, ids only, and lists nothing
-- else. Only the role `lineageReaderGrants` names may execute it.
CREATE FUNCTION __SCHEMA__.lineage_sources_of(record_types text[], record_ids text[])
RETURNS TABLE (source_type text, source_id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT DISTINCT l.source_type, l.source_id FROM __SCHEMA__.lineage l
   WHERE (l.record_type, l.record_id) IN (SELECT * FROM unnest(record_types, record_ids))
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION __SCHEMA__.lineage_sources_of(text[], text[]) FROM PUBLIC;
--> statement-breakpoint
-- The derived erasure's admission (`DATA-20a`): its unit names the erased
-- sources, then the derived records one lookup by source found, in two
-- transaction-local settings, and these policies admit those rows alone,
-- whoever owns the record, never under the bypass. A policy cannot read its
-- own table, so the unit names the records rather than the policy finding
-- them. Read and delete only: an erasure writes no row.
CREATE POLICY lineage_of_erased_read ON __SCHEMA__.lineage FOR SELECT
  USING (
    jsonb_build_array(jsonb_build_object('t', source_type, 'i', source_id)) <@ (SELECT __ERASED_SOURCES__)
    OR jsonb_build_array(jsonb_build_object('t', record_type, 'i', record_id)) <@ (SELECT __ERASED_DERIVED__)
  );
--> statement-breakpoint
CREATE POLICY lineage_of_erased_removed ON __SCHEMA__.lineage FOR DELETE
  USING (jsonb_build_array(jsonb_build_object('t', record_type, 'i', record_id)) <@ (SELECT __ERASED_DERIVED__));
__DERIVED_ERASURE__
