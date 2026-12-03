-- One durable intent per external effect (DATA-14, CAP-35), keyed on its
-- provider and idempotency key: `stage` inserts it in the unit of the
-- business write, step 7b records the send's outcome on it after commit, a
-- same-key replay of a capability declaring `respond` reads the recorded
-- result from it, and the held-effect drain reads its payload and actor.
-- `payload` and `result` hold the effect's content and the vendor's answer,
-- which no audit row or log line carries (SEC-05); `actor_sub` and
-- `actor_type` name who it was staged for, never an email or a token, and
-- `capability` the capability that staged it: a respond capability never
-- answers from another capability's or actor's row (CAP-35).
-- An `indeterminate` intent a waiting caller's capability kept carries
-- `kept_at`, `reconcile_until` and `next_ask_at` until a record ends the
-- keep (CONN-19). Names match `RUNTIME_PG_TABLES.effect_intent`.
CREATE TABLE runtime.effect_intent (
  provider text NOT NULL,
  idempotency_key text NOT NULL,
  target text NOT NULL,
  payload jsonb,
  actor_sub text,
  actor_type text,
  staged_at timestamptz NOT NULL,
  outcome text CHECK (outcome IN ('sent', 'failed', 'indeterminate', 'held')),
  result jsonb,
  refusal jsonb,
  recorded_at timestamptz,
  capability text,
  correlation_id text,
  kept_at timestamptz,
  reconcile_until timestamptz,
  next_ask_at timestamptz,
  PRIMARY KEY (provider, idempotency_key)
);
--> statement-breakpoint
-- `dueReconcile` reads kept intents by their next ask.
CREATE INDEX idx_effect_intent_next_ask
  ON runtime.effect_intent (next_ask_at) WHERE next_ask_at IS NOT NULL;
--> statement-breakpoint
-- `pruneEffectIntents` reads recorded intents no drain still owes, by `recorded_at`.
CREATE INDEX idx_effect_intent_recorded
  ON runtime.effect_intent (recorded_at) WHERE recorded_at IS NOT NULL AND next_ask_at IS NULL AND outcome <> 'held';
--> statement-breakpoint
-- `pruneEffectIntents` reads intents whose record never landed, by `staged_at`.
CREATE INDEX idx_effect_intent_unrecorded
  ON runtime.effect_intent (staged_at) WHERE outcome IS NULL;
--> statement-breakpoint
-- `eraseEffectIntents` reads an erased actor's intents (DATA-20).
CREATE INDEX idx_effect_intent_actor
  ON runtime.effect_intent (actor_sub) WHERE actor_sub IS NOT NULL;
