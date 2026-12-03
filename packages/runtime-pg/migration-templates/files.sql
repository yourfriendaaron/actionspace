-- A domain's files table (`DATA-23`): one row per stored file, the permission
-- record of an object in the app's bucket under the `__DOMAIN__/` prefix.
-- Rendered by runtime-pg's `renderFilesMigration` into the owning domain's
-- schema; the domain's runtime role reaches it under the grants
-- `filesTableGrants` renders. The row holds the file's metadata; the object
-- holds its bytes and nothing else. A file belongs to its governing record
-- (`governing_resource_type`, `governing_resource_id`) and takes its
-- permission: under the reference threat model the read scope alone admits
-- it, and where the app activates visibility the row-level security below
-- binds the runtime role through that record's relationships (`DATA-21`).
CREATE TABLE __SCHEMA__.files (
  id text PRIMARY KEY,
  governing_resource_type text NOT NULL,
  governing_resource_id text NOT NULL,
  -- Byte order, as the store lists keys, so the prune walks rows and a
  -- listing in step.
  object_key text COLLATE "C" NOT NULL,
  declared_content_type text NOT NULL,
  -- Read from the object's first bytes at confirm; empty until then.
  sniffed_content_type text,
  -- The declared length the upload link is signed for; confirm refuses
  -- an object of any other size.
  byte_size bigint NOT NULL,
  -- The sender's name for the file: record content, never logged or audited.
  filename text NOT NULL,
  state text DEFAULT 'reserved' NOT NULL,
  data_class text NOT NULL,
  created_at timestamptz DEFAULT now() NOT NULL,
  updated_at timestamptz DEFAULT now() NOT NULL,
  deleted_at timestamptz,
  CONSTRAINT ck_files_state
    CHECK (state IN ('reserved', 'quarantined', 'ready', 'rejected', 'blocked', 'missing')),
  CONSTRAINT ck_files_data_class
    CHECK (data_class IN ('public', 'internal', 'confidential', 'restricted')),
  CONSTRAINT ck_files_byte_size CHECK (byte_size > 0 AND byte_size <= __MAX_BYTES__),
  CONSTRAINT ck_files_filename CHECK (char_length(filename) BETWEEN 1 AND __FILENAME_MAX_CHARS__),
  CONSTRAINT ck_files_object_key CHECK (object_key ~ '^__DOMAIN__/[a-z2-7]{26}$'),
  CONSTRAINT ck_files_sniffed_content_type
    CHECK (state IN ('reserved', 'rejected') OR sniffed_content_type IS NOT NULL)
);
--> statement-breakpoint
CREATE UNIQUE INDEX idx_files_object_key ON __SCHEMA__.files (object_key);
--> statement-breakpoint
CREATE INDEX idx_files_governing_resource
  ON __SCHEMA__.files (governing_resource_type, governing_resource_id);
--> statement-breakpoint
-- The prune's two row reads: reservations past their window, oldest first,
-- and soft-deleted rows past their retention.
CREATE INDEX idx_files_reserved_created_at ON __SCHEMA__.files (created_at) WHERE state = 'reserved';
--> statement-breakpoint
CREATE INDEX idx_files_deleted_at ON __SCHEMA__.files (deleted_at) WHERE deleted_at IS NOT NULL;
--> statement-breakpoint
-- `updated_at` is the moment of the write, not of its transaction's start:
-- the prune marks a ready row missing only when it was ready before the
-- listing began, and a confirm reads the object before it writes the row.
CREATE FUNCTION __SCHEMA__.files_before_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER files_before_update
  BEFORE UPDATE ON __SCHEMA__.files
  FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.files_before_update();
-- block:no-visibility
-- No row-level security: no governing record of these files is under
-- visibility, so the read scope alone admits a file (`DATA-23`). A domain
-- that activates visibility renders the policy in a new migration.
-- end:no-visibility
-- block:visibility
--> statement-breakpoint
-- Visibility is active: a row is reached where a relationship row links the
-- effective principal to the file's governing record, read in the statement's
-- own snapshot, or under the bypass. The one policy covers every command, so
-- a reserve under a record the principal is not related to is refused too.
-- Enabled and not forced: the migration owner owns the table and is never a
-- unit's role, and every runtime role is bound because none is the owner.
ALTER TABLE __SCHEMA__.files ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY files_visible ON __SCHEMA__.files
  USING (
    current_setting('__BYPASS_SETTING__', true) = 'on'
__VISIBLE_WHEN__
  );
-- end:visibility
