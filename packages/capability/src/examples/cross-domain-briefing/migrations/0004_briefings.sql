-- clinical: a sponsor is a firm as the clinical domain records it, by its name
-- and its email domain, the shared key it meets the other domains on. Nothing
-- of a site is on it, so its card may reach a prompt where a site's may not.
CREATE TABLE clinical.sponsors (
  id text PRIMARY KEY,
  name text NOT NULL,
  email_domain text NOT NULL,
  created_at timestamptz DEFAULT now() NOT NULL,
  updated_at timestamptz DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX idx_sponsors_email_domain ON clinical.sponsors (email_domain);
--> statement-breakpoint
CREATE TRIGGER trg_sponsors_updated_at BEFORE UPDATE ON clinical.sponsors
  FOR EACH ROW EXECUTE FUNCTION clinical.maintain_updated_at();
--> statement-breakpoint

-- briefings: the drafts the app stages for its users (`DATA-01`). A draft's
-- text is model output or a host's argument, and the sender and subject it
-- answers are the inbound message's: all three are ingested external text
-- wherever they are read back (`SEC-08`). `owner_sub` is the user the draft
-- was staged for. `send_confirmed_at` is stamped once, by that user's
-- confirmation; the sender is no recipient before it (`SEC-21c`).
-- `reply_address` is the sender's address as `KEY_KINDS.email` normalises it:
-- with `cites`, it is what the erasure of a person matches (`DATA-20`).
CREATE SCHEMA briefings;
--> statement-breakpoint
CREATE TABLE briefings.drafts (
  id text PRIMARY KEY,
  owner_sub text NOT NULL,
  briefing_type text,
  reply_sender text NOT NULL,
  reply_address text,
  reply_subject text NOT NULL,
  body text NOT NULL,
  cites jsonb NOT NULL,
  staged_at timestamptz NOT NULL,
  send_confirmed_at timestamptz,
  created_at timestamptz DEFAULT now() NOT NULL,
  updated_at timestamptz DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE FUNCTION briefings.maintain_updated_at() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
  NEW.updated_at = statement_timestamp();
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER trg_drafts_updated_at BEFORE UPDATE ON briefings.drafts
  FOR EACH ROW EXECUTE FUNCTION briefings.maintain_updated_at();
--> statement-breakpoint
-- What the policies below and the erasure compare (`DATA-10`).
CREATE INDEX idx_drafts_owner_sub ON briefings.drafts (owner_sub);
--> statement-breakpoint
CREATE INDEX idx_drafts_reply_address ON briefings.drafts (reply_address);
--> statement-breakpoint
CREATE INDEX idx_drafts_cites ON briefings.drafts USING gin (cites);
--> statement-breakpoint

-- A draft is visibility-bearing (`AUTHZ-10`): its one relation is its owner,
-- a column of the draft (`AUTHZ-11`). Row-level security is the second check
-- behind the pipeline's (`DATA-21`), and binds both briefings roles. Enabled
-- and not forced: the migration owner owns the table and is never a unit's
-- role.
ALTER TABLE briefings.drafts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
-- A draft is read, staged and confirmed under its owner's own `sub`.
CREATE POLICY drafts_owner ON briefings.drafts
  USING (
    owner_sub = current_setting('app.effective_sub', true)
    OR current_setting('app.visibility_bypass', true) = 'on'
  );
--> statement-breakpoint
-- The erasure of a person reaches every owner's drafts (`DATA-20`), and only
-- those of the one subject its unit names: `erase_drafts` sets the erased
-- citation key and address for its transaction, and these two policies admit
-- the drafts that cite that key or answer that address, to be read and
-- removed. A unit that names nothing matches no row, and neither setting
-- admits an insert or an update.
CREATE POLICY drafts_of_erased_read ON briefings.drafts FOR SELECT
  USING (
    cites ? nullif(current_setting('app.erased_cite', true), '')
    OR reply_address = nullif(current_setting('app.erased_address', true), '')
  );
--> statement-breakpoint
CREATE POLICY drafts_of_erased_removed ON briefings.drafts FOR DELETE
  USING (
    cites ? nullif(current_setting('app.erased_cite', true), '')
    OR reply_address = nullif(current_setting('app.erased_address', true), '')
  );
