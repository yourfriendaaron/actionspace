-- The notifications domain's schema (`DATA-01`, `NTF-03`, `NTF-06`): the
-- notifications table, one row per staged notification, and the preferences
-- user table, one row per (user, kind) a user set. Rendered by runtime-pg's
-- `renderNotificationsMigration`; the names match `notificationsTables`.
-- Every staging domain inserts its own notifications here on its own unit,
-- under the grants `notificationTableGrants` renders for the app's
-- role-split: a domain's runtime role inserts the staging columns and reads
-- nothing; the drain's role alone reads a row's parameters (`DATA-05a`).
CREATE SCHEMA IF NOT EXISTS __SCHEMA__;
--> statement-breakpoint
-- `recipient_sub` is a kernel subject the staging domain recorded, never an
-- address (`NTF-01`); the address is resolved at send time and never stored.
-- `origin_sub`, `principal_sub`, `correlation_id` and `staging_capability`
-- are what the pipeline says about the staging (`IDN-07`). `parameters` are
-- the kind's typed parameters, at most `internal` (`NTF-04`). A repeat of
-- (`kind`, `idempotency_key`) stages nothing new. `status` starts `pending`;
-- the drain moves it, and `outcome_at` is set exactly when the status is a
-- final outcome the prune may remove 30 days on (`NTF-09`). `retry_from` is
-- where the drain's retry horizon counts from: the staging, or an operator's
-- re-drive of a quarantined row. A `quarantined`
-- row waits for an operator and an `indeterminate` one for its retry, so
-- neither has an `outcome_at`. A row an agent invocation staged carries its
-- `envelope_id`: the drain runs the dispatch check through the app's envelope
-- port before sending it, and a failed check moves it to `held`, re-checked
-- and sent or handed off as a held effect is (`NTF-08b`, `CAP-30b`); a held
-- row has no `outcome_at` either. `agent_sub` is that envelope's cloud agent, which
-- the check is for: a token an app derived from an agent's stages under its own
-- `principal_sub`.
CREATE TABLE __SCHEMA__.notifications (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  recipient_sub text NOT NULL,
  kind text NOT NULL,
  staging_capability text NOT NULL,
  origin_sub text NOT NULL,
  principal_sub text NOT NULL,
  correlation_id text NOT NULL,
  record_type text NOT NULL,
  record_id text NOT NULL,
  parameters jsonb NOT NULL,
  idempotency_key text NOT NULL,
  staged_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  status text DEFAULT 'pending' NOT NULL,
  attempt_count integer DEFAULT 0 NOT NULL,
  next_attempt_at timestamptz NOT NULL,
  retry_from timestamptz NOT NULL,
  outcome_at timestamptz,
  refusal_status integer,
  envelope_id text,
  agent_sub text,
  created_at timestamptz DEFAULT now() NOT NULL,
  updated_at timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT ck_notifications_kind CHECK (kind ~ '^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$'),
  CONSTRAINT ck_notifications_recipient_sub CHECK (recipient_sub <> ''),
  CONSTRAINT ck_notifications_idempotency_key CHECK (idempotency_key <> ''),
  CONSTRAINT ck_notifications_expires_at CHECK (expires_at > staged_at),
  CONSTRAINT ck_notifications_status CHECK (
    status IN ('pending', 'sent', 'indeterminate', 'quarantined', 'suppressed', 'undeliverable', 'expired', 'failed', 'held')
  ),
  CONSTRAINT ck_notifications_outcome_at CHECK (
    (outcome_at IS NOT NULL) = (status IN ('sent', 'suppressed', 'undeliverable', 'expired', 'failed'))
  ),
  CONSTRAINT ck_notifications_agent_sub CHECK (agent_sub IS NULL OR envelope_id IS NOT NULL),
  CONSTRAINT ck_notifications_attempt_count CHECK (attempt_count >= 0)
);
--> statement-breakpoint
-- The arbiter of a repeat staging: `INSERT ... ON CONFLICT DO NOTHING`.
CREATE UNIQUE INDEX idx_notifications_kind_idempotency_key
  ON __SCHEMA__.notifications (kind, idempotency_key);
--> statement-breakpoint
-- The drain's read of the rows it owes, soonest first.
CREATE INDEX idx_notifications_owed
  ON __SCHEMA__.notifications (next_attempt_at, id) WHERE status IN ('pending', 'indeterminate', 'held');
--> statement-breakpoint
-- The prune's retention predicate (`NTF-09`): rows with a final outcome, oldest first.
CREATE INDEX idx_notifications_outcome
  ON __SCHEMA__.notifications (outcome_at) WHERE outcome_at IS NOT NULL;
--> statement-breakpoint
-- The drain's limit windows (`NTF-07`): what one recipient was sent, newest last.
CREATE INDEX idx_notifications_sent
  ON __SCHEMA__.notifications (recipient_sub, outcome_at) WHERE status = 'sent';
--> statement-breakpoint
-- The backlogs each drain run reports (`OBS-11`): rows waiting on an operator, and rows with no address.
CREATE INDEX idx_notifications_attention
  ON __SCHEMA__.notifications (status) WHERE status IN ('quarantined', 'undeliverable');
--> statement-breakpoint
-- A subject's erasure (`DATA-20`) and the status read for a subject record.
CREATE INDEX idx_notifications_recipient_sub
  ON __SCHEMA__.notifications (recipient_sub);
--> statement-breakpoint
CREATE INDEX idx_notifications_record
  ON __SCHEMA__.notifications (record_type, record_id);
--> statement-breakpoint
-- A new row is owed from the moment it was staged; the staging domain sets
-- neither its first attempt nor its status, which its grants leave out.
CREATE FUNCTION __SCHEMA__.notifications_before_write() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.next_attempt_at := NEW.staged_at;
    NEW.retry_from := NEW.staged_at;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER notifications_before_write
  BEFORE INSERT OR UPDATE ON __SCHEMA__.notifications
  FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.notifications_before_write();
--> statement-breakpoint
-- A user table (`IDN-08`): one row per (user, kind) the user set, read and
-- written only as `acting_for.sub`. A `required` kind is sent whatever this
-- says (`NTF-06`); that is the drain's to apply.
CREATE TABLE __SCHEMA__.preferences (
  user_sub text NOT NULL,
  kind text NOT NULL,
  opted_out boolean NOT NULL,
  created_at timestamptz DEFAULT now() NOT NULL,
  updated_at timestamptz DEFAULT now() NOT NULL,
  PRIMARY KEY (user_sub, kind),
  CONSTRAINT ck_preferences_kind CHECK (kind ~ '^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$'),
  CONSTRAINT ck_preferences_user_sub CHECK (user_sub <> '')
);
