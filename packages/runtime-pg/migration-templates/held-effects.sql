-- The app's held effects (as-fsy.11, `DATA-14`, `ARCH-22`): one row per
-- effect a cloud agent's dispatch check held at step 7b, kept for the
-- held-effect drain that re-checks it, posts it to the requester's inbox
-- after an hour, and sends it once the check passes. Rendered by runtime-pg's
-- `renderHeldEffectsMigration`; the names match `heldEffectsTables`. The
-- intent row the effect was staged on stays the reconciliation queue; this
-- row is what the drain needs to re-check and send it. An `indeterminate`
-- row is an agent's effect sent whose outcome went unobserved: the
-- reconciliation drain alone claims it, asking the provider hourly until
-- `reconcile_until`, then settles or releases its reservation (`CONN-19`).
--
-- A row is inserted after the capability's commit, once per idempotency key.
-- `lease_until` is when it is next due: a run's claim moves it past the run's
-- worst case, so an overlapping run never takes it (`ARCH-22g`). `outcome` and
-- `resolved_at` are set together, once, and end the row's life.
CREATE SCHEMA IF NOT EXISTS __SCHEMA__;
--> statement-breakpoint
CREATE TABLE __SCHEMA__.held_effects (
  held_id text PRIMARY KEY,
  app text NOT NULL,
  capability text NOT NULL,
  provider text NOT NULL,
  target text NOT NULL,
  idempotency_key text NOT NULL,
  envelope_id text NOT NULL,
  agent_sub text NOT NULL,
  -- The accountable person the inbox item goes to.
  requester_sub text NOT NULL,
  reason text NOT NULL,
  correlation_id text NOT NULL,
  held_at timestamptz NOT NULL,
  lease_until timestamptz NOT NULL,
  inbox_posted_at timestamptz,
  outcome text,
  resolved_at timestamptz,
  -- `indeterminate`: the end of the effect's reconcile window, and the
  -- mandated act's ledger reservation it holds (`CONN-19`, `DATA-14`).
  reconcile_until timestamptz,
  reservation_id text,
  CONSTRAINT uq_held_effects_idempotency_key UNIQUE (idempotency_key),
  CONSTRAINT ck_held_effects_held_id CHECK (held_id <> ''),
  CONSTRAINT ck_held_effects_requester_sub CHECK (requester_sub <> ''),
  CONSTRAINT ck_held_effects_reason CHECK (
    reason IN ('requester_demoted', 'agent_paused', 'envelope_inactive', 'kernel_unreachable', 'indeterminate')
  ),
  CONSTRAINT ck_held_effects_outcome CHECK (outcome IN ('sent', 'failed', 'indeterminate', 'abandoned')),
  CONSTRAINT ck_held_effects_resolved CHECK ((outcome IS NULL) = (resolved_at IS NULL)),
  CONSTRAINT ck_held_effects_reconcile_until CHECK ((reason = 'indeterminate') = (reconcile_until IS NOT NULL))
);
--> statement-breakpoint
-- The drain's due read: unresolved rows whose lease has passed.
CREATE INDEX idx_held_effects_due
  ON __SCHEMA__.held_effects (lease_until, held_at) WHERE outcome IS NULL;
--> statement-breakpoint
-- A subject's rows, for erasure and for a requester's turn in a run (`ARCH-22k`).
CREATE INDEX idx_held_effects_requester_sub
  ON __SCHEMA__.held_effects (requester_sub, held_at);
