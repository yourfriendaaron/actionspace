-- The contact messages of an app (`CNT-06`, `CNT-07`, `CNT-09`, `DATA-14`):
-- one row per staged contact message, the first PostgreSQL `EffectsPort`'s
-- intent rows. Rendered by runtime-pg's `renderContactMessagesMigration`
-- into the contacts domain's schema, after `contacts.sql`; the names match
-- `contactMessagesTables`.
--
-- A staging inserts one row on the handler's unit, keyed by its business
-- operation id and channel (`CAP-23`): a repeat with the same `payload_hash`
-- adds none, another is `409`. `idempotency_key` is what the provider
-- receives on every attempt (`ERR-12`). The row holds no address
-- (`CNT-03a`). `origin_sub`, `principal_sub`, `agent_staged`, `envelope_id`,
-- `agent_sub` and `correlation_id` are what the pipeline says about the
-- staging; `drafted_by_agent` marks a person's send of an agent's draft
-- (`CNT-10`). `status` is the send's state and `delivery_outcome` what a
-- receipt or the closed receipt window said (`CNT-06a`). A dispatch takes a
-- row by a compare-and-set of `claim_token` and `lease_until`, so two
-- dispatches never both send it (`CNT-06c`). `outcome_at` is set exactly when
-- the status is final; the prune removes the row 30 days on.
-- `inbox_posted_at` is when a missed delivery's `undelivered_message` inbox
-- item reached its recipient (`CNT-06b`), so the drain posts each once.
CREATE TABLE __SCHEMA__.contact_messages (
  id text PRIMARY KEY,
  idempotency_key text NOT NULL,
  business_operation_id text NOT NULL,
  channel text NOT NULL,
  kind text NOT NULL,
  contact_id text NOT NULL,
  purpose text NOT NULL,
  parameters jsonb NOT NULL,
  payload_hash text NOT NULL,
  staging_capability text NOT NULL,
  origin_sub text NOT NULL,
  principal_sub text NOT NULL,
  agent_staged boolean NOT NULL,
  envelope_id text,
  agent_sub text,
  drafted_by_agent boolean NOT NULL,
  correlation_id text NOT NULL,
  staged_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  status text NOT NULL,
  attempt_count integer DEFAULT 0 NOT NULL,
  next_attempt_at timestamptz NOT NULL,
  attempted_at timestamptz,
  provider_message_id text,
  refusal_status integer,
  outcome_at timestamptz,
  delivery_outcome text,
  delivery_at timestamptz,
  confirmed_by_sub text,
  preview text,
  inbox_posted_at timestamptz,
  claim_token text,
  lease_until timestamptz,
  created_at timestamptz DEFAULT now() NOT NULL,
  updated_at timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT ck_contact_messages_channel CHECK (channel IN ('sms', 'whatsapp', 'voice', 'email')),
  CONSTRAINT ck_contact_messages_kind CHECK (kind ~ '^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$'),
  CONSTRAINT ck_contact_messages_keys CHECK (idempotency_key <> '' AND business_operation_id <> '' AND payload_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT ck_contact_messages_expires_at CHECK (expires_at > staged_at),
  CONSTRAINT ck_contact_messages_status CHECK (
    status IN ('awaiting_confirmation', 'declined', 'pending', 'held', 'indeterminate', 'sent', 'failed', 'suppressed', 'expired', 'quarantined')
  ),
  CONSTRAINT ck_contact_messages_outcome_at CHECK (
    (outcome_at IS NOT NULL) = (status IN ('declined', 'sent', 'failed', 'suppressed', 'expired', 'quarantined'))
  ),
  CONSTRAINT ck_contact_messages_delivery CHECK (
    delivery_outcome IS NULL OR delivery_outcome IN ('delivered', 'undelivered', 'unconfirmed')
  ),
  CONSTRAINT ck_contact_messages_agent_sub CHECK (agent_sub IS NULL OR envelope_id IS NOT NULL),
  CONSTRAINT ck_contact_messages_attempt_count CHECK (attempt_count >= 0)
);
--> statement-breakpoint
-- The arbiter of a repeat staging (`CAP-23`).
CREATE UNIQUE INDEX idx_contact_messages_operation
  ON __SCHEMA__.contact_messages (business_operation_id, channel);
--> statement-breakpoint
CREATE UNIQUE INDEX idx_contact_messages_idempotency_key
  ON __SCHEMA__.contact_messages (idempotency_key);
--> statement-breakpoint
-- A receipt finds its message by the vendor's id (`CNT-06a`).
CREATE INDEX idx_contact_messages_provider_message
  ON __SCHEMA__.contact_messages (provider_message_id) WHERE provider_message_id IS NOT NULL;
--> statement-breakpoint
-- The drain's read of the rows it owes, soonest first.
CREATE INDEX idx_contact_messages_owed
  ON __SCHEMA__.contact_messages (next_attempt_at, id) WHERE status IN ('pending', 'held', 'indeterminate');
--> statement-breakpoint
-- The rate limits' windows (`CNT-09`): the attempts made to one contact.
CREATE INDEX idx_contact_messages_attempts
  ON __SCHEMA__.contact_messages (contact_id, attempted_at) WHERE status IN ('sent', 'indeterminate');
--> statement-breakpoint
-- An erasure's reach (`CNT-01a`).
CREATE INDEX idx_contact_messages_contact
  ON __SCHEMA__.contact_messages (contact_id);
--> statement-breakpoint
-- The receipt windows the drain closes (`CNT-06a`).
CREATE INDEX idx_contact_messages_receipt_window
  ON __SCHEMA__.contact_messages (outcome_at) WHERE status = 'sent' AND delivery_outcome IS NULL;
--> statement-breakpoint
-- The missed deliveries whose inbox item the drain owes (`CNT-06b`).
CREATE INDEX idx_contact_messages_missed
  ON __SCHEMA__.contact_messages (staged_at, id)
  WHERE inbox_posted_at IS NULL AND (status IN ('failed', 'expired') OR delivery_outcome = 'undelivered');
--> statement-breakpoint
-- The prune's retention predicate (`CNT-06c`).
CREATE INDEX idx_contact_messages_outcome
  ON __SCHEMA__.contact_messages (outcome_at) WHERE outcome_at IS NOT NULL;
--> statement-breakpoint
CREATE FUNCTION __SCHEMA__.contact_messages_before_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER contact_messages_before_update
  BEFORE UPDATE ON __SCHEMA__.contact_messages
  FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.contact_messages_before_update();
