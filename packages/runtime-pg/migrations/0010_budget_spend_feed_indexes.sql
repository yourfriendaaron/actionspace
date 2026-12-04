-- actionspace: no-transaction
-- Two reads of the ledger no earlier index carries (CAP-18d, DATA-10). The
-- spend feed reads the rows whose `amount` moved since the kernel last
-- recorded it, grouped and ordered by day, capability, principal and
-- currency: the partial index holds only those rows, so a drain run reads the
-- moved rows rather than scanning every retained day. `ownerRoom` reads one
-- owner's share of a day on every spend-capped call: the owner index carries
-- its filter. Each build is concurrent so a populated ledger keeps taking
-- writes, and the runner drops an index a failed build left INVALID before it
-- runs the file again (T3). Expand only (DATA-07): the release before this
-- one never reads them.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_budget_spend_micro_unreported
  ON runtime.budget_spend_micro (window_day, capability, principal_sub, currency)
  WHERE reported_amount IS DISTINCT FROM amount;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_budget_spend_micro_owner_day
  ON runtime.budget_spend_micro (budget_subject, window_day);
