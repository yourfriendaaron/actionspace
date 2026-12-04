-- runtime-pg's ledger books each spend to its owner (`CAP-18`): the verified
-- user it was for, in that user's chat or background share of the row, and
-- the rest of `amount` unallocated. The kernel runs the same ledger on
-- `kernel.budget_spend_micro`, so the table takes the same columns. A row
-- written before this migration reads as wholly unallocated. Additions only
-- (`DATA-07`): the release before this one never reads them.
ALTER TABLE kernel.budget_spend_micro
  ADD COLUMN budget_subject text,
  ADD COLUMN chat_amount bigint DEFAULT 0 NOT NULL,
  ADD COLUMN background_amount bigint DEFAULT 0 NOT NULL,
  ADD CONSTRAINT ck_budget_spend_micro_owner CHECK (
    chat_amount >= 0 AND background_amount >= 0
    AND chat_amount + background_amount <= amount
    AND (budget_subject IS NOT NULL OR chat_amount + background_amount = 0)
  );
