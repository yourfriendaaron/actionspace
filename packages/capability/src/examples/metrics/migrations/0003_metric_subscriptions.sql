-- The metric domain's schema (`DATA-01`): the subscriptions table, one row
-- per metric subscription, a user's standing request to be told about one
-- metric. Rendered by runtime-pg's `renderMetricSubscriptionsMigration`,
-- which appends `DATA-21`'s stock owner policy on `subscriber_sub`; the names
-- match `metricSubscriptionsTables`. The metric domain's runtime role holds
-- DML on the table through the app's role-split, and its own `INSERT` on the
-- notifications table to stage what an evaluation owes (`DATA-05a`).
CREATE SCHEMA IF NOT EXISTS metric;
--> statement-breakpoint
-- `subscriber_sub` is the kernel subject who subscribed and the one the
-- notices go to (`NTF-01`); `principal_sub`, `correlation_id` and `scopes`
-- are the identity subscribing captured, which each evaluation runs under
-- (`IDN-07`). `input` is the metric's input without its period, which each
-- evaluation fills in. The trigger is a schedule (`every`, at a local
-- `hour` in `time_zone`) or a threshold (`direction`, `value`), never both.
-- `next_fire_at` is when it is next due, null once `ended`; `last_fire_at`
-- the scheduled fire time last recorded, which an evaluation is compared and
-- set on. `attempt_count`, `last_error` and `failed_at` are the failed runs
-- of the current fire time (`ARCH-24`), cleared when one is recorded.
CREATE TABLE metric.subscriptions (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  subscriber_sub text NOT NULL,
  principal_sub text NOT NULL,
  correlation_id text NOT NULL,
  scopes text[] NOT NULL,
  metric text NOT NULL,
  input jsonb NOT NULL,
  time_zone text NOT NULL,
  trigger_kind text NOT NULL,
  schedule_every text,
  schedule_hour smallint,
  threshold_direction text,
  threshold_value numeric,
  state text DEFAULT 'armed' NOT NULL,
  version integer DEFAULT 1 NOT NULL,
  next_fire_at timestamptz,
  last_fire_at timestamptz,
  attempt_count integer DEFAULT 0 NOT NULL,
  last_error text,
  failed_at timestamptz,
  ended_at timestamptz,
  ended_reason text,
  created_at timestamptz DEFAULT now() NOT NULL,
  updated_at timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT ck_subscriptions_subscriber_sub CHECK (subscriber_sub <> ''),
  CONSTRAINT ck_subscriptions_metric CHECK (metric ~ '^[a-z][a-z0-9]*(_[a-z0-9]+)+$'),
  CONSTRAINT ck_subscriptions_input CHECK (jsonb_typeof(input) = 'object'),
  CONSTRAINT ck_subscriptions_trigger CHECK (
    (trigger_kind = 'schedule'
      AND schedule_every IN ('day', 'week', 'month') AND schedule_hour BETWEEN 0 AND 23
      AND threshold_direction IS NULL AND threshold_value IS NULL)
    OR (trigger_kind = 'threshold'
      AND threshold_direction IN ('above', 'below') AND threshold_value IS NOT NULL
      AND schedule_every IS NULL AND schedule_hour IS NULL)
  ),
  CONSTRAINT ck_subscriptions_state CHECK (state IN ('armed', 'crossed', 'ended')),
  CONSTRAINT ck_subscriptions_crossed CHECK (state <> 'crossed' OR trigger_kind = 'threshold'),
  CONSTRAINT ck_subscriptions_ended CHECK (
    (state = 'ended') = (ended_at IS NOT NULL)
    AND (state = 'ended') = (ended_reason IS NOT NULL)
    AND (state = 'ended') = (next_fire_at IS NULL)
  ),
  CONSTRAINT ck_subscriptions_ended_reason CHECK (
    ended_reason IN ('subscriber_ended', 'scope_lost', 'consent_revoked', 'subject_deactivated', 'input_refused')
  ),
  CONSTRAINT ck_subscriptions_version CHECK (version > 0),
  CONSTRAINT ck_subscriptions_attempt_count CHECK (attempt_count >= 0)
);
--> statement-breakpoint
-- The owner policy's column (`DATA-10`, `DATA-21`): a subscriber's list, the
-- per-user cap and a subject's erasure.
CREATE INDEX idx_subscriptions_subscriber_sub
  ON metric.subscriptions (subscriber_sub, created_at);
--> statement-breakpoint
-- The evaluation job's due read: subscriptions not ended, soonest first.
CREATE INDEX idx_subscriptions_due
  ON metric.subscriptions (next_fire_at, id) WHERE state <> 'ended';
--> statement-breakpoint
-- `DATA-21`'s stock owner policy, for a table the owner visibility form
-- governs (`AUTHZ-10`). Rendered by runtime-pg's `renderOwnerPolicy` into the
-- migration that creates the table, after the CREATE TABLE and the owner
-- column's index (`DATA-10`). A row is permitted, read or written, when its
-- owner column holds the transaction-local principal
-- `createPgVisibilitySession` writes, or under its bypass flag; a row written
-- for, or moved to, another owner fails the check. No principal set permits
-- nothing.
ALTER TABLE metric.subscriptions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY subscriptions_owner ON metric.subscriptions
  USING (current_setting('app.visibility_bypass', true) = 'on' OR subscriber_sub = current_setting('app.effective_sub', true))
  WITH CHECK (current_setting('app.visibility_bypass', true) = 'on' OR subscriber_sub = current_setting('app.effective_sub', true));
