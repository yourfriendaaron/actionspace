-- `DATA-21`'s stock owner policy, for a table the owner visibility form
-- governs (`AUTHZ-10`). Rendered by runtime-pg's `renderOwnerPolicy` into the
-- migration that creates the table, after the CREATE TABLE and the owner
-- column's index (`DATA-10`). A row is permitted, read or written, when its
-- owner column holds the transaction-local principal
-- `createPgVisibilitySession` writes, or under its bypass flag; a row written
-- for, or moved to, another owner fails the check. No principal set permits
-- nothing.
ALTER TABLE __TABLE__ ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY __POLICY__ ON __TABLE__
  USING (current_setting('__BYPASS_SETTING__', true) = 'on' OR __COLUMN__ = current_setting('__SUBJECT_SETTING__', true))
  WITH CHECK (current_setting('__BYPASS_SETTING__', true) = 'on' OR __COLUMN__ = current_setting('__SUBJECT_SETTING__', true));
