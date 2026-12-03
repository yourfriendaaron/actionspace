-- What the list and link capabilities read (`DATA-10`): an index under every
-- column one of them filters or sorts on, and the one relation a link
-- capability needs that no table held. Nothing here names another domain's
-- schema (`DATA-01`): a link capability is answered inside its own.

-- investors: `list_firms` filters on country, city and email domain (the
-- unique index of the initial migration) and sorts on name.
-- A firm's email domain is stored as `KEY_KINDS.email_domain` normalises it.
ALTER TABLE investors.firms ADD CONSTRAINT firms_email_domain_normalised
  CHECK (email_domain = lower(email_domain) AND email_domain !~ '[[:space:]@]' AND email_domain !~ '\.$');
--> statement-breakpoint
CREATE INDEX idx_firms_country ON investors.firms (country);
--> statement-breakpoint
CREATE INDEX idx_firms_city ON investors.firms (city);
--> statement-breakpoint
CREATE INDEX idx_firms_name ON investors.firms (name);
--> statement-breakpoint

-- A backing: one firm on record invests in another. Two firms share an
-- investor when one backer holds a row for each, which is what
-- `list_firms_sharing_investor` reads through the backer's index.
CREATE TABLE investors.backings (
  firm_id text NOT NULL REFERENCES investors.firms (id) ON DELETE CASCADE,
  backer_firm_id text NOT NULL REFERENCES investors.firms (id) ON DELETE CASCADE,
  created_at timestamptz DEFAULT now() NOT NULL,
  updated_at timestamptz DEFAULT now() NOT NULL,
  PRIMARY KEY (firm_id, backer_firm_id),
  CONSTRAINT backings_not_itself CHECK (firm_id <> backer_firm_id)
);
--> statement-breakpoint
CREATE INDEX idx_backings_backer_firm_id ON investors.backings (backer_firm_id);
--> statement-breakpoint
CREATE TRIGGER trg_backings_updated_at BEFORE UPDATE ON investors.backings
  FOR EACH ROW EXECUTE FUNCTION investors.maintain_updated_at();
--> statement-breakpoint

-- contacts: `list_people` filters on country, city and the email domain of
-- the person's address, and sorts on name; `list_linked_people` reads the
-- same email domain. An address is stored as `KEY_KINDS.email` normalises it:
-- lower case, one `@`, a domain with no trailing dot. The text after the `@`
-- is then exactly what `KEY_KINDS.email_domain` yields for that address, so
-- the filter's value and the indexed expression are the same key, and the
-- constraint keeps an address in any other form out of the table.
ALTER TABLE contacts.people ADD CONSTRAINT people_email_normalised
  CHECK (email = lower(email) AND email ~ '^[^[:space:]@]+@[^[:space:]@]+$' AND email !~ '\.$');
--> statement-breakpoint
CREATE INDEX idx_people_country ON contacts.people (country);
--> statement-breakpoint
CREATE INDEX idx_people_city ON contacts.people (city);
--> statement-breakpoint
CREATE INDEX idx_people_email_domain ON contacts.people (split_part(email, '@', 2));
--> statement-breakpoint
CREATE INDEX idx_people_full_name ON contacts.people (full_name);
--> statement-breakpoint

-- clinical: `list_sites` filters on country and city and sorts on name (the
-- unique index of the initial migration leads with it); `list_linked_sites`
-- reads a sponsor's sites.
CREATE INDEX idx_sites_country ON clinical.sites (country);
--> statement-breakpoint
CREATE INDEX idx_sites_city ON clinical.sites (city);
--> statement-breakpoint
CREATE INDEX idx_sites_sponsor_name ON clinical.sites (sponsor_name);
