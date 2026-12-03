-- The control tables runtime-pg's ports run against, in the `runtime` schema
-- of the app's own database. Names match `RUNTIME_PG_TABLES`.
-- Apply with `applyMigrations(db, { app: "<app>-runtime", dir: RUNTIME_PG_MIGRATIONS, roleSplit: false })`;
-- the app's own role-split grants its runtime role DML on these tables.
CREATE SCHEMA IF NOT EXISTS runtime;
--> statement-breakpoint
CREATE TABLE runtime.rate_limit_admit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  capability text NOT NULL,
  principal_sub text NOT NULL,
  admitted_at timestamptz NOT NULL
);
--> statement-breakpoint
CREATE INDEX idx_rate_limit_admit_window
  ON runtime.rate_limit_admit (capability, principal_sub, admitted_at);
--> statement-breakpoint
CREATE INDEX idx_rate_limit_admit_prune ON runtime.rate_limit_admit (admitted_at);
--> statement-breakpoint
-- `amount` is integer minor units of `currency` (DATA-12).
CREATE TABLE runtime.budget_spend (
  capability text NOT NULL,
  principal_sub text NOT NULL,
  window_day date NOT NULL,
  currency text NOT NULL,
  amount bigint DEFAULT 0 NOT NULL CHECK (amount >= 0),
  PRIMARY KEY (capability, principal_sub, window_day, currency)
);
--> statement-breakpoint
CREATE TABLE runtime.idempotency_key (
  capability text NOT NULL,
  principal_sub text NOT NULL,
  key text NOT NULL,
  intent_hash text NOT NULL,
  claim_token text NOT NULL,
  status text DEFAULT 'in_flight' NOT NULL CHECK (status IN ('in_flight', 'completed')),
  output jsonb,
  claimed_at timestamptz DEFAULT now() NOT NULL,
  lease_expires_at timestamptz,
  completed_at timestamptz,
  PRIMARY KEY (capability, principal_sub, key)
);
--> statement-breakpoint
CREATE TABLE runtime.audit_outbox (
  id text PRIMARY KEY,
  envelope jsonb NOT NULL,
  staged_at timestamptz NOT NULL,
  delivered_at timestamptz
);
--> statement-breakpoint
CREATE INDEX idx_audit_outbox_pending
  ON runtime.audit_outbox (staged_at, id) WHERE delivered_at IS NULL;
