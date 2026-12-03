-- The app's money records (`CAP-34`, `DATA-12`, `DATA-13`): payees, the
-- collections (payment links) the app opens, the payments they take in, the
-- refunds of those payments, the payouts to payees, and the watches the
-- money outcome drain polls each sent movement's outcome by. Rendered by
-- runtime-pg's `renderPaymentsMigration`; the names match `paymentsTables`.
--
-- Amounts are bigint minor units with a three-capital ISO 4217 code; no
-- column holds a card or account number (`CONN-22e`): a payee holds the
-- vendor's instrument reference. The unique constraints are the database's
-- half of "one payable record pays at most once" (`CAP-34b`): one payout per
-- payable record, one open or succeeded collection per payable record, one
-- mitigation refund per payment. A refund is recorded under its payment's row
-- lock, never above the refundable remainder (`CAP-34d`); every write to a
-- payment's refunds bumps the payment's `version`.
CREATE SCHEMA IF NOT EXISTS __SCHEMA__;
--> statement-breakpoint
-- `SEC-34`. Recorded by a person; `details_hash` is SHA-256 of the canonical details.
CREATE TABLE __SCHEMA__.payees (
  payee_id text PRIMARY KEY,
  display_name text NOT NULL,
  rail text NOT NULL,
  currency text NOT NULL,
  instrument_ref text NOT NULL,
  details_hash text NOT NULL,
  version integer DEFAULT 1 NOT NULL,
  created_at timestamptz DEFAULT now() NOT NULL,
  updated_at timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT ck_payees_payee_id CHECK (payee_id <> ''),
  CONSTRAINT ck_payees_display_name CHECK (display_name <> '' AND length(display_name) <= 200),
  CONSTRAINT ck_payees_rail CHECK (rail IN ('card_link', 'bank')),
  CONSTRAINT ck_payees_currency CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT ck_payees_instrument_ref CHECK (instrument_ref <> '' AND length(instrument_ref) <= 200),
  CONSTRAINT ck_payees_details_hash CHECK (details_hash <> '' AND length(details_hash) <= 128),
  CONSTRAINT ck_payees_version CHECK (version >= 1)
);
--> statement-breakpoint
-- A payment link for one payable record's recorded amount.
CREATE TABLE __SCHEMA__.collections (
  collection_id text PRIMARY KEY,
  payable_type text NOT NULL,
  payable_id text NOT NULL,
  operation_id text NOT NULL,
  amount_minor bigint NOT NULL,
  currency text NOT NULL,
  state text DEFAULT 'open' NOT NULL,
  expires_at timestamptz NOT NULL,
  vendor_ref text,
  created_at timestamptz DEFAULT now() NOT NULL,
  updated_at timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT ck_collections_collection_id CHECK (collection_id <> ''),
  CONSTRAINT ck_collections_payable CHECK (payable_type <> '' AND payable_id <> ''),
  CONSTRAINT ck_collections_amount_minor CHECK (amount_minor > 0),
  CONSTRAINT ck_collections_currency CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT ck_collections_state CHECK (state IN ('open', 'succeeded', 'failed', 'expired', 'cancelled'))
);
--> statement-breakpoint
-- `CAP-34b`. A failed, expired or cancelled collection leaves room for a new one.
CREATE UNIQUE INDEX uq_collections_payable_live
  ON __SCHEMA__.collections (payable_type, payable_id) WHERE state IN ('open', 'succeeded');
--> statement-breakpoint
CREATE INDEX idx_collections_payable
  ON __SCHEMA__.collections (payable_type, payable_id, created_at);
--> statement-breakpoint
-- What one collection took in: `collected_minor` is the vendor-reported succeeded gross.
CREATE TABLE __SCHEMA__.payments (
  payment_id text PRIMARY KEY,
  collection_id text NOT NULL REFERENCES __SCHEMA__.collections (collection_id) ON DELETE RESTRICT,
  payable_type text NOT NULL,
  payable_id text NOT NULL,
  currency text NOT NULL,
  collected_minor bigint DEFAULT 0 NOT NULL,
  disputed_minor bigint DEFAULT 0 NOT NULL,
  state text NOT NULL,
  vendor_ref text,
  version integer DEFAULT 1 NOT NULL,
  created_at timestamptz DEFAULT now() NOT NULL,
  updated_at timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT uq_payments_collection_id UNIQUE (collection_id),
  CONSTRAINT ck_payments_payment_id CHECK (payment_id <> ''),
  CONSTRAINT ck_payments_currency CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT ck_payments_collected_minor CHECK (collected_minor >= 0),
  CONSTRAINT ck_payments_disputed_minor CHECK (disputed_minor >= 0),
  CONSTRAINT ck_payments_state CHECK (
    state IN ('pending', 'succeeded', 'failed', 'expired', 'refunded', 'partially_refunded', 'disputed')
  ),
  CONSTRAINT ck_payments_version CHECK (version >= 1)
);
--> statement-breakpoint
CREATE INDEX idx_payments_payable
  ON __SCHEMA__.payments (payable_type, payable_id);
--> statement-breakpoint
-- `source`: a refund capability's, the mitigation drain's (`CAP-34e`), or one
-- the vendor reported that no row held (`vendor`, with no operation id).
CREATE TABLE __SCHEMA__.refunds (
  refund_id text PRIMARY KEY,
  payment_id text NOT NULL REFERENCES __SCHEMA__.payments (payment_id) ON DELETE RESTRICT,
  operation_id text,
  amount_minor bigint NOT NULL,
  currency text NOT NULL,
  source text NOT NULL,
  state text DEFAULT 'pending' NOT NULL,
  vendor_ref text,
  created_at timestamptz DEFAULT now() NOT NULL,
  updated_at timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT ck_refunds_refund_id CHECK (refund_id <> ''),
  CONSTRAINT ck_refunds_amount_minor CHECK (amount_minor > 0),
  CONSTRAINT ck_refunds_currency CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT ck_refunds_source CHECK (source IN ('capability', 'mitigation', 'vendor')),
  CONSTRAINT ck_refunds_operation_id CHECK ((source = 'vendor') = (operation_id IS NULL)),
  CONSTRAINT ck_refunds_state CHECK (state IN ('pending', 'succeeded', 'failed'))
);
--> statement-breakpoint
-- `CAP-34b`. One mitigation refund per payment.
CREATE UNIQUE INDEX uq_refunds_mitigation
  ON __SCHEMA__.refunds (payment_id) WHERE source = 'mitigation';
--> statement-breakpoint
CREATE INDEX idx_refunds_payment_id
  ON __SCHEMA__.refunds (payment_id, created_at);
--> statement-breakpoint
-- `CAP-34b`. One payout per payable record, whatever its state: a payout is final.
CREATE TABLE __SCHEMA__.payouts (
  payout_id text PRIMARY KEY,
  payable_type text NOT NULL,
  payable_id text NOT NULL,
  payee_id text NOT NULL REFERENCES __SCHEMA__.payees (payee_id) ON DELETE RESTRICT,
  details_hash text NOT NULL,
  operation_id text NOT NULL,
  amount_minor bigint NOT NULL,
  currency text NOT NULL,
  state text DEFAULT 'pending' NOT NULL,
  vendor_ref text,
  created_at timestamptz DEFAULT now() NOT NULL,
  updated_at timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT uq_payouts_payable UNIQUE (payable_type, payable_id),
  CONSTRAINT ck_payouts_payout_id CHECK (payout_id <> ''),
  CONSTRAINT ck_payouts_payable CHECK (payable_type <> '' AND payable_id <> ''),
  CONSTRAINT ck_payouts_amount_minor CHECK (amount_minor > 0),
  CONSTRAINT ck_payouts_currency CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT ck_payouts_state CHECK (state IN ('pending', 'succeeded', 'failed'))
);
--> statement-breakpoint
CREATE INDEX idx_payouts_payee_id
  ON __SCHEMA__.payouts (payee_id);
--> statement-breakpoint
-- `CONN-22d`. One movement the money outcome drain polls until its outcome
-- is final, written with its row: the mandated act's ledger reservation it
-- holds, and the person an overdue outcome reaches.
CREATE TABLE __SCHEMA__.money_outcomes (
  kind text NOT NULL,
  row_id text NOT NULL,
  reservation_id text,
  accountable_sub text NOT NULL,
  agent_sub text,
  watched_at timestamptz NOT NULL,
  next_poll_at timestamptz NOT NULL,
  unobserved boolean DEFAULT false NOT NULL,
  overdue_at timestamptz,
  ended_at timestamptz,
  CONSTRAINT pk_money_outcomes PRIMARY KEY (kind, row_id),
  CONSTRAINT ck_money_outcomes_kind CHECK (kind IN ('collection', 'payout', 'refund', 'payment')),
  CONSTRAINT ck_money_outcomes_row_id CHECK (row_id <> ''),
  CONSTRAINT ck_money_outcomes_accountable_sub CHECK (accountable_sub <> '')
);
--> statement-breakpoint
CREATE INDEX idx_money_outcomes_due
  ON __SCHEMA__.money_outcomes (next_poll_at) WHERE ended_at IS NULL;
