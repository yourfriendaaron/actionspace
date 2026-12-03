-- The contacts domain's schema (`CNT-01`, `CNT-04`, `CNT-08`, `DATA-01`):
-- contacts, their addresses, consent, the relationship rows that decide who
-- sees a contact (`AUTHZ-10`), each contact's last inbound per channel, the
-- verified inbound deliveries and the unmatched inbound. Rendered by
-- runtime-pg's `renderContactsMigration`; the names match `contactsTables`.
-- Addresses, inbound bodies and unmatched senders are `confidential`: only
-- the contacts domain's runtime role reads them (`contactsTableGrants`,
-- `DATA-05`). An erasure hard-deletes a contact's rows here on one unit
-- (`CNT-01a`) and nulls its inbound bodies, keeping the id-only delivery rows
-- for dedupe until the prune.
CREATE SCHEMA IF NOT EXISTS __SCHEMA__;
--> statement-breakpoint
-- `version` is the erasure's and update's expected version (`CAP-22`).
CREATE TABLE __SCHEMA__.contacts (
  contact_id text PRIMARY KEY,
  display_name text NOT NULL,
  locale text NOT NULL,
  time_zone text NOT NULL,
  do_not_contact boolean DEFAULT false NOT NULL,
  version integer DEFAULT 1 NOT NULL,
  created_at timestamptz DEFAULT now() NOT NULL,
  updated_at timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT ck_contacts_contact_id CHECK (contact_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  CONSTRAINT ck_contacts_display_name CHECK (display_name <> '' AND length(display_name) <= 200),
  CONSTRAINT ck_contacts_locale CHECK (locale ~ '^[a-z]{2,3}(-[A-Z]{2})?$'),
  CONSTRAINT ck_contacts_version CHECK (version >= 1)
);
--> statement-breakpoint
-- At most one address per channel (`CNT-01`). Never logged, audited or on a message row.
CREATE TABLE __SCHEMA__.contact_addresses (
  contact_id text NOT NULL REFERENCES __SCHEMA__.contacts (contact_id) ON DELETE CASCADE,
  channel text NOT NULL,
  address text NOT NULL,
  created_at timestamptz DEFAULT now() NOT NULL,
  PRIMARY KEY (contact_id, channel),
  CONSTRAINT ck_contact_addresses_channel CHECK (channel IN ('sms', 'whatsapp', 'voice', 'email')),
  CONSTRAINT ck_contact_addresses_address CHECK (address <> '' AND length(address) <= 320)
);
--> statement-breakpoint
-- The inbound sender match (`CNT-08`): which contacts hold an address on a channel.
CREATE INDEX idx_contact_addresses_match
  ON __SCHEMA__.contact_addresses (channel, address);
--> statement-breakpoint
-- `CNT-04`. Each answer is a new row; the latest per (contact, channel, purpose) stands.
CREATE TABLE __SCHEMA__.contact_consent (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  contact_id text NOT NULL REFERENCES __SCHEMA__.contacts (contact_id) ON DELETE CASCADE,
  channel text NOT NULL,
  purpose text NOT NULL,
  state text NOT NULL,
  evidence_source text NOT NULL,
  evidence_at timestamptz NOT NULL,
  recorded_by text NOT NULL,
  recorded_at timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT ck_contact_consent_channel CHECK (channel IN ('sms', 'whatsapp', 'voice', 'email')),
  CONSTRAINT ck_contact_consent_purpose CHECK (purpose ~ '^[a-z][a-z0-9_]{0,63}$'),
  CONSTRAINT ck_contact_consent_state CHECK (state IN ('opted_in', 'opted_out')),
  CONSTRAINT ck_contact_consent_evidence CHECK (evidence_source <> '' AND recorded_by <> '')
);
--> statement-breakpoint
CREATE INDEX idx_contact_consent_latest
  ON __SCHEMA__.contact_consent (contact_id, channel, purpose, id DESC);
--> statement-breakpoint
-- `AUTHZ-10`: a contact is visible to a subject a relationship row names.
CREATE TABLE __SCHEMA__.contact_relations (
  contact_id text NOT NULL REFERENCES __SCHEMA__.contacts (contact_id) ON DELETE CASCADE,
  relation text NOT NULL,
  subject_sub text NOT NULL,
  created_at timestamptz DEFAULT now() NOT NULL,
  PRIMARY KEY (contact_id, relation, subject_sub),
  CONSTRAINT ck_contact_relations_relation CHECK (relation ~ '^[a-z][a-z0-9_]*$'),
  CONSTRAINT ck_contact_relations_subject_sub CHECK (subject_sub <> '')
);
--> statement-breakpoint
CREATE INDEX idx_contact_relations_subject
  ON __SCHEMA__.contact_relations (subject_sub, relation);
--> statement-breakpoint
-- `CNT-02`: a contact's last inbound per channel, for the vendor's 24-hour `whatsapp` window.
CREATE TABLE __SCHEMA__.contact_channels (
  contact_id text NOT NULL REFERENCES __SCHEMA__.contacts (contact_id) ON DELETE CASCADE,
  channel text NOT NULL,
  last_inbound_at timestamptz NOT NULL,
  PRIMARY KEY (contact_id, channel),
  CONSTRAINT ck_contact_channels_channel CHECK (channel IN ('sms', 'whatsapp', 'voice', 'email'))
);
--> statement-breakpoint
-- `CNT-08`, `CONN-20`: a verified delivery, recorded once per (provider,
-- delivery id). `body` is ingested external text (`SEC-08`); an erasure nulls
-- it and keeps the row for dedupe. `contact_id` names a matched contact, with
-- no foreign key, so the id-only row outlives the contact's erasure.
CREATE TABLE __SCHEMA__.inbound_deliveries (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  provider text NOT NULL,
  delivery_id text NOT NULL,
  kind text NOT NULL,
  provider_message_id text NOT NULL,
  channel text,
  contact_id text,
  body text,
  received_at timestamptz NOT NULL,
  CONSTRAINT ck_inbound_deliveries_kind CHECK (kind IN ('message', 'receipt', 'opt_out')),
  CONSTRAINT ck_inbound_deliveries_channel CHECK (channel IS NULL OR channel IN ('sms', 'whatsapp', 'voice', 'email')),
  CONSTRAINT ck_inbound_deliveries_ids CHECK (provider <> '' AND delivery_id <> '' AND provider_message_id <> '')
);
--> statement-breakpoint
-- The dedupe arbiter: a repeat delivery records nothing (`CNT-08`).
CREATE UNIQUE INDEX idx_inbound_deliveries_delivery
  ON __SCHEMA__.inbound_deliveries (provider, delivery_id);
--> statement-breakpoint
-- The prune's retention predicate (`CNT-06c`) and an erasure's reach.
CREATE INDEX idx_inbound_deliveries_received
  ON __SCHEMA__.inbound_deliveries (received_at);
--> statement-breakpoint
CREATE INDEX idx_inbound_deliveries_contact
  ON __SCHEMA__.inbound_deliveries (contact_id) WHERE contact_id IS NOT NULL;
--> statement-breakpoint
-- `CNT-08`: an inbound whose sender matched no contact, or several; linked to
-- no contact. `sender` and `body` are confidential; the coordinator's inbox
-- item carries neither.
CREATE TABLE __SCHEMA__.unmatched_inbound (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  provider text NOT NULL,
  delivery_id text NOT NULL,
  channel text NOT NULL,
  sender text,
  body text,
  received_at timestamptz NOT NULL,
  CONSTRAINT ck_unmatched_inbound_channel CHECK (channel IN ('sms', 'whatsapp', 'voice', 'email')),
  CONSTRAINT uq_unmatched_inbound_delivery UNIQUE (provider, delivery_id)
);
--> statement-breakpoint
CREATE INDEX idx_unmatched_inbound_received
  ON __SCHEMA__.unmatched_inbound (received_at);
--> statement-breakpoint
CREATE FUNCTION __SCHEMA__.contacts_before_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER contacts_before_update
  BEFORE UPDATE ON __SCHEMA__.contacts
  FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.contacts_before_update();
