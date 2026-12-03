-- A domain's upload tickets and the file references they become (`SEC-29`,
-- `MCP-33`): one row per ticket an upload tool issued, or per host file a
-- capability fetched. Rendered by runtime-pg's `renderUploadTicketsMigration`
-- into the schema of the domain that takes files in, only for an app that
-- declares file intake; the domain's runtime role reaches it under the grants
-- `uploadTicketsTableGrants` renders. The ticket itself is never stored:
-- `ticket_hash` is its SHA-256, and a host file's row has none.
CREATE TABLE __SCHEMA__.upload_tickets (
  -- The file reference, `fref_` and 32 hex digits.
  id text PRIMARY KEY,
  ticket_hash text,
  -- The issuing call's principal, the delegated pair under delegation.
  principal text NOT NULL,
  -- The subject the file belongs to: the person acted for under delegation, else the caller.
  owner text NOT NULL,
  kind text NOT NULL,
  -- The sender's name for the file: record content, never logged or audited.
  file_name text NOT NULL,
  media_type text NOT NULL,
  size_bytes bigint NOT NULL,
  sha256 text NOT NULL,
  state text DEFAULT 'issued' NOT NULL,
  expires_at timestamptz NOT NULL,
  stored_id text,
  content_type text,
  uploaded_at timestamptz,
  attached_at timestamptz,
  created_at timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT ck_upload_tickets_id CHECK (id ~ '^fref_[0-9a-f]{32}$'),
  CONSTRAINT ck_upload_tickets_ticket_hash CHECK (ticket_hash IS NULL OR ticket_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT ck_upload_tickets_sha256 CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT ck_upload_tickets_state CHECK (state IN ('issued', 'ready', 'refused', 'attached')),
  CONSTRAINT ck_upload_tickets_size CHECK (size_bytes > 0),
  CONSTRAINT ck_upload_tickets_file_name CHECK (char_length(file_name) BETWEEN 1 AND 255),
  -- A row past its upload holds its sniffed type; an attached one names where its bytes went.
  CONSTRAINT ck_upload_tickets_uploaded CHECK (state IN ('issued', 'refused') OR (content_type IS NOT NULL AND uploaded_at IS NOT NULL)),
  CONSTRAINT ck_upload_tickets_attached CHECK (state <> 'attached' OR (stored_id IS NOT NULL AND attached_at IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX idx_upload_tickets_ticket_hash ON __SCHEMA__.upload_tickets (ticket_hash) WHERE ticket_hash IS NOT NULL;
--> statement-breakpoint
-- The prune's cutoffs: expired tickets, and references by their upload or attach.
CREATE INDEX idx_upload_tickets_expires_at ON __SCHEMA__.upload_tickets (expires_at) WHERE state IN ('issued', 'refused');
--> statement-breakpoint
CREATE INDEX idx_upload_tickets_uploaded_at ON __SCHEMA__.upload_tickets (uploaded_at) WHERE state = 'ready';
--> statement-breakpoint
CREATE INDEX idx_upload_tickets_attached_at ON __SCHEMA__.upload_tickets (attached_at) WHERE state = 'attached';
