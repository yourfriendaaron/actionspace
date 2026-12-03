-- The agent ledger (as-fsy.5, `CAP-18`): the kernel's hard ceiling on what
-- cloud agents spend, across every app they act in. A bucket counts one
-- subject's spend in one window and currency, in integer micro-units
-- (`DATA-12`); a reservation books a round's declared ceiling against every
-- bucket that applies to it, at once, and a settlement replaces it with the
-- reported usage. Slice 1 books the cloud agent's UTC-day bucket only; the
-- mandate, grantor and organisation kinds are named so slice 2 adds no
-- constraint. The per-app `CAP-18` record (`kernel.budget_spend_micro`) stays
-- each app's own. Additions only (`DATA-07`).

-- A cloud agent's model budget per UTC day: its definition's
-- `limits.model_budget_per_day_micro`, in the ledger's currency.
CREATE TABLE kernel.agent_model_budget (
  agent_sub text NOT NULL,
  currency text NOT NULL,
  per_day_micro bigint NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT agent_model_budget_pkey PRIMARY KEY (agent_sub, currency),
  CONSTRAINT ck_agent_model_budget_currency CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT ck_agent_model_budget_per_day_micro CHECK (per_day_micro >= 0)
);
--> statement-breakpoint

-- `reserved_micro` is what open reservations hold; `settled_micro` what
-- settled rounds reported. A reserve fits when both plus its amount stay at
-- or under `limit_micro`, refreshed from the budget on every reserve.
CREATE TABLE kernel.agent_ledger_bucket (
  id text NOT NULL,
  kind text NOT NULL,
  subject text NOT NULL,
  window_kind text NOT NULL,
  window_start date NOT NULL,
  currency text NOT NULL,
  limit_micro bigint NOT NULL,
  reserved_micro bigint DEFAULT 0 NOT NULL,
  settled_micro bigint DEFAULT 0 NOT NULL,
  CONSTRAINT agent_ledger_bucket_pkey PRIMARY KEY (id),
  CONSTRAINT uq_agent_ledger_bucket_window UNIQUE (kind, subject, window_kind, window_start, currency),
  CONSTRAINT ck_agent_ledger_bucket_kind CHECK (kind IN ('cloud_agent', 'mandate', 'grantor', 'organisation')),
  CONSTRAINT ck_agent_ledger_bucket_window_kind CHECK (window_kind IN ('utc_day')),
  CONSTRAINT ck_agent_ledger_bucket_currency CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT ck_agent_ledger_bucket_limit_micro CHECK (limit_micro >= 0),
  CONSTRAINT ck_agent_ledger_bucket_reserved_micro CHECK (reserved_micro >= 0),
  CONSTRAINT ck_agent_ledger_bucket_settled_micro CHECK (settled_micro >= 0)
);
--> statement-breakpoint

-- One row per business operation (`operation_id`, the round's CAP-23 key or
-- `<correlation_id>:<capability>`). `release_after` is the round's deadline
-- plus the recovery window: the drain releases a row still `reserved` then.
CREATE TABLE kernel.agent_ledger_reservation (
  id text NOT NULL,
  operation_id text NOT NULL,
  agent_sub text NOT NULL,
  envelope_id text NOT NULL,
  app text NOT NULL,
  currency text NOT NULL,
  amount_micro bigint NOT NULL,
  round_deadline timestamp with time zone NOT NULL,
  release_after timestamp with time zone NOT NULL,
  state text NOT NULL,
  release_reason text,
  correlation_id text NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  resolved_at timestamp with time zone,
  CONSTRAINT agent_ledger_reservation_pkey PRIMARY KEY (id),
  CONSTRAINT uq_agent_ledger_reservation_operation_id UNIQUE (operation_id),
  CONSTRAINT ck_agent_ledger_reservation_amount_micro CHECK (amount_micro >= 0),
  CONSTRAINT ck_agent_ledger_reservation_state CHECK (state IN ('reserved', 'settled', 'released')),
  -- A settled row keeps `recovery` when its settle arrived after the drain released it.
  CONSTRAINT ck_agent_ledger_reservation_release_reason CHECK (release_reason IN ('failed', 'recovery')),
  CONSTRAINT ck_agent_ledger_reservation_released_reason CHECK (state <> 'released' OR release_reason IS NOT NULL),
  CONSTRAINT ck_agent_ledger_reservation_reserved_reason CHECK (state <> 'reserved' OR release_reason IS NULL),
  CONSTRAINT ck_agent_ledger_reservation_resolved CHECK ((state = 'reserved') = (resolved_at IS NULL))
);
--> statement-breakpoint

-- Every bucket a reservation booked, so settle and release move the same ones.
CREATE TABLE kernel.agent_ledger_reservation_bucket (
  reservation_id text NOT NULL,
  bucket_id text NOT NULL,
  CONSTRAINT agent_ledger_reservation_bucket_pkey PRIMARY KEY (reservation_id, bucket_id),
  CONSTRAINT agent_ledger_reservation_bucket_reservation_id_fkey FOREIGN KEY (reservation_id) REFERENCES kernel.agent_ledger_reservation(id) ON DELETE RESTRICT,
  CONSTRAINT agent_ledger_reservation_bucket_bucket_id_fkey FOREIGN KEY (bucket_id) REFERENCES kernel.agent_ledger_bucket(id) ON DELETE RESTRICT
);
--> statement-breakpoint

-- The reported usage a round settled to, once per reservation.
CREATE TABLE kernel.agent_ledger_settlement (
  reservation_id text NOT NULL,
  amount_micro bigint NOT NULL,
  correlation_id text NOT NULL,
  settled_at timestamp with time zone NOT NULL,
  CONSTRAINT agent_ledger_settlement_pkey PRIMARY KEY (reservation_id),
  CONSTRAINT ck_agent_ledger_settlement_amount_micro CHECK (amount_micro >= 0),
  CONSTRAINT agent_ledger_settlement_reservation_id_fkey FOREIGN KEY (reservation_id) REFERENCES kernel.agent_ledger_reservation(id) ON DELETE RESTRICT
);
--> statement-breakpoint

CREATE INDEX idx_agent_ledger_reservation_bucket_bucket_id ON kernel.agent_ledger_reservation_bucket USING btree (bucket_id);
--> statement-breakpoint
-- The recovery drain takes open reservations past their horizon, oldest first.
CREATE INDEX idx_agent_ledger_reservation_due ON kernel.agent_ledger_reservation USING btree (release_after) WHERE state = 'reserved';
