-- Mandates (as-8wp.3, IDN-15): a grantor's signed, immutable grant of
-- standing authority to one cloud agent or a fleet. A draft holds the grant
-- (`grant`, validated against the MandateGrant schema) and the SHA-256 of its
-- RFC 8785 bytes; its one signing challenge is single use and lives 24 hours,
-- and the draft lapses with it. Signing moves the draft to `active` once,
-- snapshotting the grantor's roles the grant relies on; revoking moves it to
-- `revoked`, a signed replacement to `replaced`, and the kernel tick to
-- `expired` past `not_after` (or a draft past its challenge). Nothing is
-- edited in place: a replacement is a new row naming its predecessor and
-- keeping its `chain_id`, the first mandate's id, which the agent ledger keys
-- a mandate's buckets on. `review_posted_for` is the `review_due_at` whose
-- `mandate_review` item the tick posted, and `digest_posted_at` when it last
-- posted a daily digest, so each is posted once. Additions only (`DATA-07`).
CREATE TABLE kernel.mandate (
  id text NOT NULL,
  chain_id text NOT NULL,
  predecessor_id text,
  grantor_sub text NOT NULL,
  definition_name text NOT NULL,
  definition_hash text NOT NULL,
  agent_ids text[] NOT NULL,
  "grant" jsonb NOT NULL,
  grant_sha256 text NOT NULL,
  required_roles text[],
  state text DEFAULT 'draft' NOT NULL,
  not_before timestamp with time zone NOT NULL,
  not_after timestamp with time zone NOT NULL,
  challenge_id text NOT NULL,
  challenge_expires_at timestamp with time zone NOT NULL,
  challenge_spent_at timestamp with time zone,
  signed_at timestamp with time zone,
  revoked_at timestamp with time zone,
  revoked_by text,
  last_reviewed_at timestamp with time zone,
  review_due_at timestamp with time zone,
  review_overdue_at timestamp with time zone,
  review_posted_for timestamp with time zone,
  digest_posted_at timestamp with time zone,
  created_by text NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT mandate_pkey PRIMARY KEY (id),
  CONSTRAINT uq_mandate_challenge UNIQUE (challenge_id),
  CONSTRAINT mandate_predecessor_id_fkey FOREIGN KEY (predecessor_id) REFERENCES kernel.mandate(id) ON DELETE RESTRICT,
  CONSTRAINT mandate_definition_hash_fkey FOREIGN KEY (definition_hash) REFERENCES kernel.agent_definition(hash) ON DELETE RESTRICT,
  CONSTRAINT ck_mandate_state CHECK (state IN ('draft', 'active', 'revoked', 'replaced', 'expired')),
  CONSTRAINT ck_mandate_grant_sha256 CHECK (grant_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT ck_mandate_agent_ids CHECK (cardinality(agent_ids) BETWEEN 1 AND 100),
  CONSTRAINT ck_mandate_window CHECK (not_after > not_before),
  CONSTRAINT ck_mandate_challenge_expiry CHECK (challenge_expires_at > created_at),
  CONSTRAINT ck_mandate_signed CHECK (
    (signed_at IS NULL) = (required_roles IS NULL) AND (signed_at IS NULL) = (challenge_spent_at IS NULL)
  ),
  CONSTRAINT ck_mandate_active_signed CHECK (state NOT IN ('active', 'replaced') OR signed_at IS NOT NULL),
  CONSTRAINT ck_mandate_revoked CHECK ((revoked_at IS NULL) = (revoked_by IS NULL) AND (state = 'revoked') = (revoked_at IS NOT NULL))
);
--> statement-breakpoint

-- A chain's mandates for the ledger and a replacement's lookup.
CREATE INDEX idx_mandate_chain_id ON kernel.mandate USING btree (chain_id);
--> statement-breakpoint
-- `list_mandates` for a grantor.
CREATE INDEX idx_mandate_grantor_sub ON kernel.mandate USING btree (grantor_sub);
--> statement-breakpoint
-- The tick's expiry and review reads, by state.
CREATE INDEX idx_mandate_state ON kernel.mandate USING btree (state);
--> statement-breakpoint
CREATE INDEX idx_mandate_predecessor_id ON kernel.mandate USING btree (predecessor_id);
--> statement-breakpoint
CREATE INDEX idx_mandate_definition_hash ON kernel.mandate USING btree (definition_hash);
--> statement-breakpoint

-- Each mandatable capability's bounds JSON Schema, with the SHA-256 of its
-- RFC 8785 bytes that a mandate entry pins: `{ "<app>.<capability>": { schema, sha256 } }`.
ALTER TABLE kernel.agent_definition ADD COLUMN mandate_bounds jsonb;
--> statement-breakpoint

-- The inbox's kinds widen once for this slice: a mandate's review and daily
-- digest, and an effect the reconciliation drain could not settle.
ALTER TABLE kernel.inbox_item DROP CONSTRAINT ck_inbox_item_kind;
--> statement-breakpoint
ALTER TABLE kernel.inbox_item ADD CONSTRAINT ck_inbox_item_kind CHECK (
  kind IN ('staged_act', 'handoff', 'question', 'held_effect', 'mandate_review', 'mandate_digest', 'reconcile_unresolved')
);
