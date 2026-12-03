-- A service principal's suspension (`IDN-11`): the instant it was suspended,
-- null while it is not. Suspend is reversible, so resume clears the column;
-- revoke is the terminal `revoked_at`, which nothing clears. Every mint path
-- refuses a principal with either set. An addition only, so the release
-- before it keeps running against the database while it deploys (`DATA-07`).
ALTER TABLE kernel.service_principal ADD COLUMN suspended_at timestamp with time zone;
