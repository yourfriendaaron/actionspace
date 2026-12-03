-- One lease per scheduled job and subject (ARCH-22l): a run claims a subject
-- before it dispatches work for it, so two runs of one job never work the
-- same subject at once. `claimSubject` takes a free or expired row in one
-- upsert; its release deletes the row while the claim still holds it, and an
-- expired lease is taken over by the next claim. `subject` is an identifier
-- (a user's sub, a record id), never content (OBS-09). Times are the
-- database's clock, one for every replica.
CREATE TABLE runtime.job_subject_lease (
  job text NOT NULL,
  subject text NOT NULL,
  claim_token text NOT NULL,
  claimed_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (job, subject)
);
