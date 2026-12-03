-- The expand step of moving the budget ledger to micro-units, a millionth of
-- a minor unit of `currency` (DATA-12, DATA-07), keyed on the owner bucket,
-- the limiter's (limiterBucket, CAP-17), so each user of a delegated client
-- spends against its own cap (CAP-18). The ledger writes this table only.
-- runtime.budget_spend and its key are untouched, so the release before this
-- one keeps recording there through the deploy window; the ledger reads its
-- rows times 1,000,000, each in its principal's own bucket, until a later
-- migration drops it.
CREATE TABLE runtime.budget_spend_micro (
  capability text NOT NULL,
  principal_sub text NOT NULL,
  bucket text NOT NULL,
  window_day date NOT NULL,
  currency text NOT NULL,
  amount bigint DEFAULT 0 NOT NULL CHECK (amount >= 0),
  PRIMARY KEY (capability, principal_sub, bucket, window_day, currency)
);
