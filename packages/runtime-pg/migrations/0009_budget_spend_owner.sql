-- The budget ledger's owner and workload, and the kernel's spend feed (CAP-18).
-- Expand only (DATA-07): the release before this one keeps writing `amount`
-- through the deploy window, and its rows count as unallocated spend.
--
-- `budget_subject` is the verified effective user the spend counts against;
-- `chat_amount` and `background_amount` are the micro-units of `amount` booked
-- for that user's interactive and background work. What `amount` holds beyond
-- the two is unallocated. `reported_amount` is the `amount` the kernel last
-- recorded for the row, so the drain re-sends a tuple only when it changed.
ALTER TABLE runtime.budget_spend_micro
  ADD COLUMN budget_subject text,
  ADD COLUMN chat_amount bigint DEFAULT 0 NOT NULL,
  ADD COLUMN background_amount bigint DEFAULT 0 NOT NULL,
  ADD COLUMN reported_amount bigint,
  ADD CONSTRAINT budget_spend_micro_owner_shape CHECK (
    chat_amount >= 0 AND background_amount >= 0
    AND chat_amount + background_amount <= amount
    AND (budget_subject IS NOT NULL OR chat_amount + background_amount = 0)
  );
--> statement-breakpoint
-- The spend policy an enrolled app enforces, as the kernel last served it
-- (`read_spend_policy_snapshot`): a cap per user and workload, `*` the
-- platform default, in micro-units of a minor unit of `currency` (DATA-12).
CREATE TABLE runtime.spend_policy_cap (
  subject text NOT NULL,
  workload text NOT NULL CHECK (workload IN ('chat', 'background')),
  currency text NOT NULL,
  amount bigint NOT NULL CHECK (amount >= 0),
  PRIMARY KEY (subject, workload)
);
--> statement-breakpoint
-- One row: the policy revision the caps above hold, and the one the kernel
-- has recorded as this app's receipt.
CREATE TABLE runtime.spend_policy_revision (
  singleton boolean DEFAULT true NOT NULL PRIMARY KEY CHECK (singleton),
  revision integer NOT NULL CHECK (revision >= 0),
  confirmed_revision integer CHECK (confirmed_revision >= 0),
  synced_at timestamptz NOT NULL
);
