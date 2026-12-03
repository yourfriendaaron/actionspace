-- The derived erasure's policies on one derived type's own table
-- (`DATA-20a`): its records the erasure's unit names in the transaction-local
-- setting are read and deleted, whoever owns them, never under the bypass.
-- Rendered by runtime-pg's `renderLineageMigration`, once per derived type,
-- after the lineage table's own policies. On a table not under row-level
-- security they change nothing.
--> statement-breakpoint
CREATE POLICY __POLICY_READ__ ON __TABLE__ FOR SELECT
  USING (jsonb_build_array(jsonb_build_object('t', '__TYPE__', 'i', __COLUMN__::text)) <@ (SELECT __ERASED_DERIVED__));
--> statement-breakpoint
CREATE POLICY __POLICY_REMOVED__ ON __TABLE__ FOR DELETE
  USING (jsonb_build_array(jsonb_build_object('t', '__TYPE__', 'i', __COLUMN__::text)) <@ (SELECT __ERASED_DERIVED__));
