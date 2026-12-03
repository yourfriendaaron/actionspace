-- The full agent ledger (as-8wp.4, `CAP-18b`, `CAP-31a`): every bucket a
-- reservation touches, booked at once. Buckets gain counts (a count-only
-- bucket carries currency `XXX`), the task kind and the ISO-week, UTC-month
-- and mandate-life windows. A reservation gains its kind (a model round, an
-- agent sandbox run or a mandated act), the mandate chain an act books under,
-- its count, exposure, payload hash and mitigation authority, and whether its
-- effect is indeterminate (`DATA-14`): recovery never releases one that is.
-- `round_deadline` stays the deadline of every kind. Each reservation-bucket
-- row records what the reservation booked there, so a settle or release
-- moves each bucket by its own amount. Additions only (`DATA-07`).

ALTER TABLE kernel.agent_ledger_bucket ADD COLUMN limit_count bigint;
--> statement-breakpoint
ALTER TABLE kernel.agent_ledger_bucket ADD COLUMN reserved_count bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE kernel.agent_ledger_bucket ADD COLUMN settled_count bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE kernel.agent_ledger_bucket ADD CONSTRAINT ck_agent_ledger_bucket_limit_count CHECK (limit_count IS NULL OR limit_count >= 0);
--> statement-breakpoint
ALTER TABLE kernel.agent_ledger_bucket ADD CONSTRAINT ck_agent_ledger_bucket_reserved_count CHECK (reserved_count >= 0);
--> statement-breakpoint
ALTER TABLE kernel.agent_ledger_bucket ADD CONSTRAINT ck_agent_ledger_bucket_settled_count CHECK (settled_count >= 0);
--> statement-breakpoint
ALTER TABLE kernel.agent_ledger_bucket DROP CONSTRAINT ck_agent_ledger_bucket_kind;
--> statement-breakpoint
ALTER TABLE kernel.agent_ledger_bucket ADD CONSTRAINT ck_agent_ledger_bucket_kind CHECK (kind IN ('cloud_agent', 'mandate', 'grantor', 'organisation', 'task'));
--> statement-breakpoint
ALTER TABLE kernel.agent_ledger_bucket DROP CONSTRAINT ck_agent_ledger_bucket_window_kind;
--> statement-breakpoint
ALTER TABLE kernel.agent_ledger_bucket ADD CONSTRAINT ck_agent_ledger_bucket_window_kind CHECK (window_kind IN ('utc_day', 'iso_week', 'utc_month', 'mandate_life'));
--> statement-breakpoint

ALTER TABLE kernel.agent_ledger_reservation ADD COLUMN kind text DEFAULT 'model_round' NOT NULL;
--> statement-breakpoint
ALTER TABLE kernel.agent_ledger_reservation ADD COLUMN mandate_chain_id text;
--> statement-breakpoint
ALTER TABLE kernel.agent_ledger_reservation ADD COLUMN count bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE kernel.agent_ledger_reservation ADD COLUMN exposure_micro bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE kernel.agent_ledger_reservation ADD COLUMN payload_hash text;
--> statement-breakpoint
ALTER TABLE kernel.agent_ledger_reservation ADD COLUMN mitigation jsonb;
--> statement-breakpoint
ALTER TABLE kernel.agent_ledger_reservation ADD COLUMN indeterminate boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE kernel.agent_ledger_reservation ADD CONSTRAINT ck_agent_ledger_reservation_kind CHECK (kind IN ('model_round', 'sandbox', 'act'));
--> statement-breakpoint
ALTER TABLE kernel.agent_ledger_reservation ADD CONSTRAINT ck_agent_ledger_reservation_count CHECK (count >= 0);
--> statement-breakpoint
ALTER TABLE kernel.agent_ledger_reservation ADD CONSTRAINT ck_agent_ledger_reservation_exposure_micro CHECK (exposure_micro >= 0);
--> statement-breakpoint
ALTER TABLE kernel.agent_ledger_reservation ADD CONSTRAINT ck_agent_ledger_reservation_payload_hash CHECK (payload_hash IS NULL OR payload_hash ~ '^[0-9a-f]{64}$');
--> statement-breakpoint
-- An act names its mandate chain and payload; no other kind does.
ALTER TABLE kernel.agent_ledger_reservation ADD CONSTRAINT ck_agent_ledger_reservation_act CHECK (
  (kind = 'act') = (mandate_chain_id IS NOT NULL) AND (kind = 'act') = (payload_hash IS NOT NULL) AND (kind = 'act' OR mitigation IS NULL)
);
--> statement-breakpoint
-- Only an open reservation waits on an indeterminate effect.
ALTER TABLE kernel.agent_ledger_reservation ADD CONSTRAINT ck_agent_ledger_reservation_indeterminate CHECK (NOT indeterminate OR state = 'reserved');
--> statement-breakpoint
-- A chain's id is its first mandate's id.
ALTER TABLE kernel.agent_ledger_reservation ADD CONSTRAINT agent_ledger_reservation_mandate_chain_id_fkey FOREIGN KEY (mandate_chain_id) REFERENCES kernel.mandate(id) ON DELETE RESTRICT;
--> statement-breakpoint
CREATE INDEX idx_agent_ledger_reservation_mandate_chain_id ON kernel.agent_ledger_reservation USING btree (mandate_chain_id);
--> statement-breakpoint

ALTER TABLE kernel.agent_ledger_reservation_bucket ADD COLUMN amount_micro bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE kernel.agent_ledger_reservation_bucket ADD COLUMN count bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE kernel.agent_ledger_reservation_bucket ADD CONSTRAINT ck_agent_ledger_reservation_bucket_amount_micro CHECK (amount_micro >= 0);
--> statement-breakpoint
ALTER TABLE kernel.agent_ledger_reservation_bucket ADD CONSTRAINT ck_agent_ledger_reservation_bucket_count CHECK (count >= 0);
--> statement-breakpoint
-- A model round booked its one amount in each of its buckets.
UPDATE kernel.agent_ledger_reservation_bucket rb SET amount_micro = r.amount_micro
  FROM kernel.agent_ledger_reservation r WHERE r.id = rb.reservation_id;
--> statement-breakpoint

-- A grantor's or organisation's budget per window, set by a kernel admin
-- (`set_agent_budget`): money in a currency, or a count under `XXX`. A
-- reservation needing a bucket with no row here is refused.
CREATE TABLE kernel.agent_budget (
  kind text NOT NULL,
  subject text NOT NULL,
  window_kind text NOT NULL,
  currency text NOT NULL,
  limit_micro bigint,
  limit_count bigint,
  updated_by text NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT agent_budget_pkey PRIMARY KEY (kind, subject, window_kind, currency),
  CONSTRAINT ck_agent_budget_kind CHECK (kind IN ('grantor', 'organisation')),
  CONSTRAINT ck_agent_budget_window_kind CHECK (window_kind IN ('utc_day', 'iso_week', 'utc_month')),
  CONSTRAINT ck_agent_budget_currency CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT ck_agent_budget_limit CHECK (
    CASE WHEN currency = 'XXX' THEN limit_count IS NOT NULL AND limit_micro IS NULL ELSE limit_micro IS NOT NULL AND limit_count IS NULL END
  ),
  CONSTRAINT ck_agent_budget_limit_micro CHECK (limit_micro IS NULL OR limit_micro >= 0),
  CONSTRAINT ck_agent_budget_limit_count CHECK (limit_count IS NULL OR limit_count >= 0)
);
