-- The inbox (as-fsy.6): each person's items, as pointers. A staged act stays
-- the app's record; the kernel holds its app, its id, the hash of its
-- canonical payload, the change as the person sees it, the confirmer and the
-- deadline, and serves the confirmation page. A handoff, a question and a
-- held effect are items of the same table. Additions only, so the release
-- before this one keeps running while it deploys (`DATA-07`).
--
-- `status` starts `open`; a staged act moves once, to `confirmed` or
-- `refused` on the kernel page or to `lapsed` by the inbox drain at
-- `lapses_at`, and its outcome is delivered to the app's `on_confirm`
-- capability, retried until `outcome_delivered_at` is set. A repost of an
-- open staged act with another payload replaces the payload and voids every
-- challenge issued for the old one (`SEC-21e`).
CREATE TABLE kernel.inbox_item (
  id text NOT NULL,
  kind text NOT NULL,
  app_name text NOT NULL,
  ref_id text NOT NULL,
  payload_hash text,
  rendered text NOT NULL,
  recipient_sub text NOT NULL,
  deadline timestamp with time zone NOT NULL,
  handoff jsonb,
  agent_sub text,
  requester_sub text,
  capability text,
  confirmer_role text,
  four_eyes boolean,
  on_confirm text,
  status text DEFAULT 'open' NOT NULL,
  posted_at timestamp with time zone NOT NULL,
  lapses_at timestamp with time zone,
  resolved_at timestamp with time zone,
  resolved_by text,
  outcome_delivered_at timestamp with time zone,
  delivery_attempts integer DEFAULT 0 NOT NULL,
  next_delivery_at timestamp with time zone,
  lapsed_from text,
  correlation_id text NOT NULL,
  CONSTRAINT inbox_item_pkey PRIMARY KEY (id),
  CONSTRAINT uq_inbox_item_ref UNIQUE (app_name, kind, ref_id),
  CONSTRAINT ck_inbox_item_kind CHECK (kind IN ('staged_act', 'handoff', 'question', 'held_effect')),
  CONSTRAINT ck_inbox_item_status CHECK (status IN ('open', 'confirmed', 'refused', 'lapsed')),
  CONSTRAINT ck_inbox_item_payload_hash CHECK (payload_hash IS NULL OR payload_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT ck_inbox_item_staged_act CHECK (
    kind <> 'staged_act' OR (
      payload_hash IS NOT NULL AND agent_sub IS NOT NULL AND requester_sub IS NOT NULL
      AND capability IS NOT NULL AND confirmer_role IS NOT NULL AND four_eyes IS NOT NULL
      AND on_confirm IS NOT NULL AND lapses_at IS NOT NULL AND handoff IS NOT NULL
    )
  ),
  CONSTRAINT ck_inbox_item_resolved CHECK ((resolved_at IS NULL) = (status = 'open')),
  CONSTRAINT ck_inbox_item_delivery_attempts CHECK (delivery_attempts >= 0),
  CONSTRAINT inbox_item_lapsed_from_fkey FOREIGN KEY (lapsed_from) REFERENCES kernel.inbox_item(id) ON DELETE RESTRICT
);
--> statement-breakpoint

-- One confirmation challenge for one payload of one staged act: single use
-- (`spent_at` is set once, by the confirmation or refusal that spends it),
-- void once the act is reposted with another payload or lapses, and expired
-- at `expires_at`, 24 hours after the post.
CREATE TABLE kernel.confirmation_challenge (
  id text NOT NULL,
  inbox_item_id text NOT NULL,
  payload_hash text NOT NULL,
  issued_at timestamp with time zone NOT NULL,
  expires_at timestamp with time zone NOT NULL,
  spent_at timestamp with time zone,
  spent_by text,
  void_at timestamp with time zone,
  CONSTRAINT confirmation_challenge_pkey PRIMARY KEY (id),
  CONSTRAINT ck_confirmation_challenge_expiry CHECK (expires_at > issued_at),
  CONSTRAINT ck_confirmation_challenge_spent CHECK ((spent_at IS NULL) = (spent_by IS NULL)),
  CONSTRAINT confirmation_challenge_inbox_item_id_fkey FOREIGN KEY (inbox_item_id) REFERENCES kernel.inbox_item(id) ON DELETE CASCADE
);
--> statement-breakpoint

-- The inbox list: a person's items, newest first.
CREATE INDEX idx_inbox_item_recipient ON kernel.inbox_item USING btree (recipient_sub, posted_at DESC);
--> statement-breakpoint
-- The drain's lapse read: open staged acts, soonest lapse first.
CREATE INDEX idx_inbox_item_lapse ON kernel.inbox_item USING btree (lapses_at) WHERE status = 'open' AND kind = 'staged_act';
--> statement-breakpoint
-- The drain's delivery read: resolved staged acts whose outcome the app has not taken.
CREATE INDEX idx_inbox_item_undelivered ON kernel.inbox_item USING btree (next_delivery_at)
  WHERE kind = 'staged_act' AND status <> 'open' AND outcome_delivered_at IS NULL;
--> statement-breakpoint
CREATE INDEX idx_inbox_item_lapsed_from ON kernel.inbox_item USING btree (lapsed_from);
--> statement-breakpoint
CREATE INDEX idx_confirmation_challenge_inbox_item_id ON kernel.confirmation_challenge USING btree (inbox_item_id);
--> statement-breakpoint

-- The kernel's notifications domain (`NTF-03`), rendered from runtime-pg's
-- template in the kernel schema: the inbox drain stages a handoff's
-- notification here with the lapse, and a notification drain delivers it.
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
-- neither has an `outcome_at`.
CREATE TABLE kernel.notifications (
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
  created_at timestamptz DEFAULT now() NOT NULL,
  updated_at timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT ck_notifications_kind CHECK (kind ~ '^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$'),
  CONSTRAINT ck_notifications_recipient_sub CHECK (recipient_sub <> ''),
  CONSTRAINT ck_notifications_idempotency_key CHECK (idempotency_key <> ''),
  CONSTRAINT ck_notifications_expires_at CHECK (expires_at > staged_at),
  CONSTRAINT ck_notifications_status CHECK (
    status IN ('pending', 'sent', 'indeterminate', 'quarantined', 'suppressed', 'undeliverable', 'expired', 'failed')
  ),
  CONSTRAINT ck_notifications_outcome_at CHECK (
    (outcome_at IS NOT NULL) = (status IN ('sent', 'suppressed', 'undeliverable', 'expired', 'failed'))
  ),
  CONSTRAINT ck_notifications_attempt_count CHECK (attempt_count >= 0)
);
--> statement-breakpoint
-- The arbiter of a repeat staging: `INSERT ... ON CONFLICT DO NOTHING`.
CREATE UNIQUE INDEX idx_notifications_kind_idempotency_key
  ON kernel.notifications (kind, idempotency_key);
--> statement-breakpoint
-- The drain's read of the rows it owes, soonest first.
CREATE INDEX idx_notifications_owed
  ON kernel.notifications (next_attempt_at, id) WHERE status IN ('pending', 'indeterminate');
--> statement-breakpoint
-- The prune's retention predicate (`NTF-09`): rows with a final outcome, oldest first.
CREATE INDEX idx_notifications_outcome
  ON kernel.notifications (outcome_at) WHERE outcome_at IS NOT NULL;
--> statement-breakpoint
-- The drain's limit windows (`NTF-07`): what one recipient was sent, newest last.
CREATE INDEX idx_notifications_sent
  ON kernel.notifications (recipient_sub, outcome_at) WHERE status = 'sent';
--> statement-breakpoint
-- The backlogs each drain run reports (`OBS-11`): rows waiting on an operator, and rows with no address.
CREATE INDEX idx_notifications_attention
  ON kernel.notifications (status) WHERE status IN ('quarantined', 'undeliverable');
--> statement-breakpoint
-- A subject's erasure (`DATA-20`) and the status read for a subject record.
CREATE INDEX idx_notifications_recipient_sub
  ON kernel.notifications (recipient_sub);
--> statement-breakpoint
CREATE INDEX idx_notifications_record
  ON kernel.notifications (record_type, record_id);
--> statement-breakpoint
-- A new row is owed from the moment it was staged; the staging domain sets
-- neither its first attempt nor its status, which its grants leave out.
CREATE FUNCTION kernel.notifications_before_write() RETURNS trigger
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
  BEFORE INSERT OR UPDATE ON kernel.notifications
  FOR EACH ROW EXECUTE FUNCTION kernel.notifications_before_write();
--> statement-breakpoint
-- A user table (`IDN-08`): one row per (user, kind) the user set, read and
-- written only as `acting_for.sub`. A `required` kind is sent whatever this
-- says (`NTF-06`); that is the drain's to apply.
CREATE TABLE kernel.preferences (
  user_sub text NOT NULL,
  kind text NOT NULL,
  opted_out boolean NOT NULL,
  created_at timestamptz DEFAULT now() NOT NULL,
  updated_at timestamptz DEFAULT now() NOT NULL,
  PRIMARY KEY (user_sub, kind),
  CONSTRAINT ck_preferences_kind CHECK (kind ~ '^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$'),
  CONSTRAINT ck_preferences_user_sub CHECK (user_sub <> '')
);
