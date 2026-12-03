-- The inbox's kinds widen for contact messages: `undelivered_message`, a
-- contact message the app could not deliver, and `unmatched_inbound`, an
-- inbound message from a sender matching no recorded contact. Each points at
-- the app's own row by `ref_id`; neither carries a payload hash or a handoff
-- record, so no contact address and no message body reaches the kernel: the
-- person reads them on the app's row, through the app. Widening a check is
-- safe for the release before this one, which posts neither kind (`DATA-07`).
ALTER TABLE kernel.inbox_item DROP CONSTRAINT ck_inbox_item_kind;
--> statement-breakpoint
ALTER TABLE kernel.inbox_item ADD CONSTRAINT ck_inbox_item_kind CHECK (
  kind IN (
    'staged_act', 'handoff', 'question', 'held_effect', 'mandate_review', 'mandate_digest', 'reconcile_unresolved',
    'undelivered_message', 'unmatched_inbound'
  )
);
--> statement-breakpoint
ALTER TABLE kernel.inbox_item ADD CONSTRAINT ck_inbox_item_contact_pointer CHECK (
  kind NOT IN ('undelivered_message', 'unmatched_inbound') OR (payload_hash IS NULL AND handoff IS NULL)
);
