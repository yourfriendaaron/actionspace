-- The mark of a keyed invocation whose handler returned with an outcome
-- unobserved (AUD-17): the provider and the key the unconfirmed call was sent
-- under (AUD-08), kept with the stored response so a replay (API-13) audits
-- `indeterminate` as the first run did. NULL is a call with no such outcome.
ALTER TABLE runtime.idempotency_key
  ADD COLUMN unobserved jsonb;
