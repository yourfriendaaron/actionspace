-- An identity assertion (ID-JAG over RFC 7523's jwt-bearer grant,
-- `protocol/identity-assertion.ts`) is accepted once per issuer and `jti`,
-- across every replica: the grant spends its id with one conditional insert
-- before it mints, and a second presentation finds the row. The id is kept
-- as its SHA-256, since it is opaque and its length is the issuer's. A row
-- lives until the assertion's `exp` plus the clock skew allowed, then the
-- kernel's `tick` deletes it (`token-retention.ts`), led by the expiry index.
-- Additions only (`DATA-07`): the release before this one never reads it.
CREATE TABLE kernel.identity_assertion_jti (
  issuer text NOT NULL,
  jti_sha256 text NOT NULL,
  expires_at timestamp with time zone NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT pk_identity_assertion_jti PRIMARY KEY (issuer, jti_sha256)
);
--> statement-breakpoint
CREATE INDEX idx_identity_assertion_jti_expires_at ON kernel.identity_assertion_jti USING btree (expires_at);