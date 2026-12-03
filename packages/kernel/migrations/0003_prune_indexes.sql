-- actionspace: no-transaction
-- The two partial indexes runtime-pg's `pruneIdempotencyKeys` reads by:
-- completed rows by `completed_at`, in-flight claims by `lease_expires_at`
-- (API-13a, DATA-20). Built without blocking writes on a populated table, so
-- each statement commits on its own and is safe to run again.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_idempotency_key_completed
  ON kernel.idempotency_key (completed_at) WHERE status = 'completed';
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_idempotency_key_lease
  ON kernel.idempotency_key (lease_expires_at) WHERE status = 'in_flight';
