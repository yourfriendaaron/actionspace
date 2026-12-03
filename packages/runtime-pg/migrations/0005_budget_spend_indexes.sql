-- actionspace: no-transaction
-- The principal-wide spend read in `hasRoom` filters both ledgers by
-- principal, day and currency, and each table's primary key leads with
-- capability, so that read scans every capability's rows in the window. These
-- two indexes carry the read's filter; each build is concurrent so a populated
-- table keeps taking writes, and the runner drops an index a failed build left
-- INVALID before it runs the file again (DATA-10, T3).
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_budget_spend_micro_principal_day
  ON runtime.budget_spend_micro (principal_sub, window_day, currency);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_budget_spend_principal_day
  ON runtime.budget_spend (principal_sub, window_day, currency);
