-- `end_person_sessions` signs a person out everywhere: it stamps
-- `sessions_ended_at`, and the kernel refuses every session cookie, page
-- token mint, authorization code and exchanged subject token issued at or
-- before it. Additions only: the release before this one never reads the
-- column, and a NULL ends nothing.
ALTER TABLE kernel.kernel_user ADD COLUMN sessions_ended_at timestamp with time zone;

-- The issue time of the kernel session that approved a code: redemption
-- compares it with the cut-off, so a session read before the cut-off whose
-- code is stamped a second later is still refused. NULL on a code the
-- release before this one wrote, which falls back to the code's own stamp.
ALTER TABLE kernel.authorization_code ADD COLUMN session_issued_at timestamp with time zone;
