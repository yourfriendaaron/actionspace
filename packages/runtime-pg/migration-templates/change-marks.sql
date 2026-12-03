-- The app's change marks (`DATA-14`, `ARCH-21a`): one row per write or
-- destructive invocation, inserted by the pipeline inside the capability's own
-- transaction, so a rolled-back write leaves none. Rendered by runtime-pg's
-- `renderChangeMarksMigration` into the app's changes schema; the names match
-- `changeMarksTables`. No trigger and no NOTIFY: a trigger is outside the
-- pipeline that alone writes marks, and NOTIFY serializes every commit.
--
-- `xid` is the writing transaction's id, the cursor's unit: a reader answers
-- the marks at or above its cursor and below its own snapshot's xmin, so a
-- transaction that took its id first and committed late is still ahead of the
-- cursor. `at` is the mark's age, which the prune reads; it is not the change
-- read's answer. The `idx_change_marks_xid` index serves the cursor range and
-- `idx_change_marks_at` the prune's cutoff.
CREATE SCHEMA IF NOT EXISTS __SCHEMA__;
--> statement-breakpoint
CREATE TABLE __SCHEMA__.change_marks (
  id bigserial PRIMARY KEY,
  -- `<domain>.<resource>`, the capability's resource_type (`CAP-27`).
  resource_type text NOT NULL,
  xid xid8 DEFAULT pg_current_xact_id() NOT NULL,
  at timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT ck_change_marks_resource_type
    CHECK (resource_type ~ '^[a-z][a-z0-9-]*\.[a-z][a-z0-9_]*$')
);
--> statement-breakpoint
CREATE INDEX idx_change_marks_xid ON __SCHEMA__.change_marks (xid);
--> statement-breakpoint
CREATE INDEX idx_change_marks_at ON __SCHEMA__.change_marks (at);
--> statement-breakpoint
-- One row: the horizon a prune last pruned under. A cursor below it answers
-- every requested readable type, because the marks between may be gone; the
-- migration seeds it with the id of the transaction that created the table.
CREATE TABLE __SCHEMA__.change_mark_watermark (
  id smallint PRIMARY KEY DEFAULT 1,
  pruned_below xid8 NOT NULL,
  CONSTRAINT ck_change_mark_watermark_one_row CHECK (id = 1)
);
--> statement-breakpoint
INSERT INTO __SCHEMA__.change_mark_watermark (pruned_below) VALUES (pg_current_xact_id());
