-- contacts: `list_people` filters on a person's address, the `email` key a
-- playbook starts from. The address is stored as `KEY_KINDS.email` normalises
-- it (`people_email_normalised`), so the filter's value and the column are
-- the same key.
CREATE INDEX idx_people_email ON contacts.people (email);
--> statement-breakpoint

-- investors: an enquiry is an email a sender outside the app wrote in. Every
-- column but the id and the timestamps holds ingested external text, which
-- leaves the app wrapped (`SEC-08`). The sender's address is stored as
-- `KEY_KINDS.email` normalises it and is the enquiry's shared key.
CREATE TABLE investors.enquiries (
  id text PRIMARY KEY,
  sender_email text NOT NULL,
  subject text NOT NULL,
  body text NOT NULL,
  created_at timestamptz DEFAULT now() NOT NULL,
  updated_at timestamptz DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TRIGGER trg_enquiries_updated_at BEFORE UPDATE ON investors.enquiries
  FOR EACH ROW EXECUTE FUNCTION investors.maintain_updated_at();
--> statement-breakpoint
-- `list_enquiries` filters on the sender's address and returns the newest first.
CREATE INDEX idx_enquiries_sender_email ON investors.enquiries (sender_email, created_at DESC);
