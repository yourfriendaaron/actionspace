-- An emergency rotation revokes every previous signing key (`keys.ts`
-- `rotateNow`): a revoked key leaves the JWKS at once, with no overlap, and
-- its own status keeps it out of every query for the keys to trust.
-- `revoked_at` starts its retention window. Additions only: the release
-- before this one never writes `revoked`, and reads only `active` and
-- `retired` rows, so it skips a revoked key as a key to trust.
ALTER TABLE kernel.signing_key ADD COLUMN revoked_at timestamp with time zone;
--> statement-breakpoint
ALTER TABLE kernel.signing_key DROP CONSTRAINT ck_signing_key_status;
--> statement-breakpoint
ALTER TABLE kernel.signing_key ADD CONSTRAINT ck_signing_key_status
  CHECK (status = ANY (ARRAY['active'::text, 'retired'::text, 'pending'::text, 'revoked'::text]));
--> statement-breakpoint
ALTER TABLE kernel.signing_key ADD CONSTRAINT ck_signing_key_revoked_at
  CHECK ((status = 'revoked') = (revoked_at IS NOT NULL));
