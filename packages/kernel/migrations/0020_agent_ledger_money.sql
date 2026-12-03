-- The agent ledger books money per direction (as-cvg.4, `CAP-18c`,
-- `CAP-34`): a bucket's key gains its direction, `out`, `in` or `refund`, so
-- a mandate's caps per direction are separate buckets. Every bucket before
-- this one is spend (model rounds, sandbox runs, mandated acts), so it reads
-- `out`; the release before this one writes no direction and books `out`.
-- The inbox gains `payment_outcome_overdue`, a money effect whose outcome is
-- unknown past its rail's window, for the grantor (`CONN-22`). Widening a
-- check and adding a defaulted column are safe for the release before this
-- one (`DATA-07`); the unique-constraint swap lands only with this release,
-- the one that writes `direction`, while the release before it still inserts
-- buckets whose `ON CONFLICT` names the old column list.
ALTER TABLE kernel.agent_ledger_bucket ADD COLUMN direction text DEFAULT 'out' NOT NULL;
--> statement-breakpoint
ALTER TABLE kernel.agent_ledger_bucket ADD CONSTRAINT ck_agent_ledger_bucket_direction CHECK (direction IN ('out', 'in', 'refund'));
--> statement-breakpoint
ALTER TABLE kernel.agent_ledger_bucket DROP CONSTRAINT uq_agent_ledger_bucket_window;
--> statement-breakpoint
ALTER TABLE kernel.agent_ledger_bucket ADD CONSTRAINT uq_agent_ledger_bucket_window UNIQUE (kind, subject, window_kind, window_start, currency, direction);
--> statement-breakpoint
ALTER TABLE kernel.inbox_item DROP CONSTRAINT ck_inbox_item_kind;
--> statement-breakpoint
ALTER TABLE kernel.inbox_item ADD CONSTRAINT ck_inbox_item_kind CHECK (
  kind IN (
    'staged_act', 'handoff', 'question', 'held_effect', 'mandate_review', 'mandate_digest', 'reconcile_unresolved',
    'undelivered_message', 'unmatched_inbound', 'payment_outcome_overdue'
  )
);
