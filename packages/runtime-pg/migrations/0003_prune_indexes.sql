-- actionspace: no-transaction
-- One partial index for each retention predicate a prune reads by, built
-- without blocking writes on a populated table. Each matches its prune's
-- WHERE: `pruneDelivered` reads delivered outbox rows by `delivered_at`
-- (an undelivered or quarantined row is outside it, AUD-10), and
-- `pruneIdempotencyKeys` reads completed rows by `completed_at` and in-flight
-- claims by `lease_expires_at` (API-13a, DATA-20).
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_audit_outbox_delivered
  ON runtime.audit_outbox (delivered_at) WHERE delivered_at IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_idempotency_key_completed
  ON runtime.idempotency_key (completed_at) WHERE status = 'completed';
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_idempotency_key_lease
  ON runtime.idempotency_key (lease_expires_at) WHERE status = 'in_flight';
