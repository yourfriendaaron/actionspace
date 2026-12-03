-- A display: the kernel principal an unattended screen signs in as (`IDN-11`
-- for displays, RFC 8628 enrollment). It holds its own rows because the person
-- tables key on `kernel_user` (`IDN-08`), and a screen has no identity-provider
-- subject: the display principal, the roles an administrator grants it, the
-- pending device codes and its refresh family. Additions only, so the release
-- before this one keeps running while it deploys (`DATA-07`).

CREATE TABLE kernel.display (
  id text NOT NULL,
  name text NOT NULL,
  app_id text NOT NULL,
  created_by text NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  suspended_at timestamp with time zone,
  revoked_at timestamp with time zone,
  CONSTRAINT display_pkey PRIMARY KEY (id),
  CONSTRAINT ck_display_name CHECK (btrim(name) <> ''),
  CONSTRAINT display_app_id_fkey FOREIGN KEY (app_id) REFERENCES kernel.app(id) ON DELETE RESTRICT
);
--> statement-breakpoint

CREATE TABLE kernel.display_app_role (
  display_id text NOT NULL,
  app_id text NOT NULL,
  role_id text NOT NULL,
  granted_by text NOT NULL,
  granted_at timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT display_app_role_pkey PRIMARY KEY (display_id, app_id, role_id),
  CONSTRAINT display_app_role_display_id_fkey FOREIGN KEY (display_id) REFERENCES kernel.display(id) ON DELETE CASCADE,
  CONSTRAINT display_app_role_app_id_fkey FOREIGN KEY (app_id) REFERENCES kernel.app(id) ON DELETE RESTRICT,
  CONSTRAINT display_app_role_role_id_fkey FOREIGN KEY (role_id) REFERENCES kernel.role(id) ON DELETE RESTRICT
);
--> statement-breakpoint

-- Both codes are stored only as SHA-256 digests, never as the value the
-- screen shows or keeps (`IDN-09`'s "never a database" extends to the code a
-- display session is founded on). `bound_display_id` is set once, by the
-- administrator's audited `enroll_display`, and `consumed_at` once, by the
-- first token poll that answers tokens.
CREATE TABLE kernel.display_code (
  id text NOT NULL,
  device_code_hash text NOT NULL,
  user_code_hash text NOT NULL,
  client_id text NOT NULL,
  app_id text NOT NULL,
  issued_at timestamp with time zone DEFAULT now() NOT NULL,
  expires_at timestamp with time zone NOT NULL,
  last_polled_at timestamp with time zone,
  bound_display_id text,
  consumed_at timestamp with time zone,
  CONSTRAINT display_code_pkey PRIMARY KEY (id),
  CONSTRAINT uq_display_code_device_code_hash UNIQUE (device_code_hash),
  CONSTRAINT display_code_client_id_fkey FOREIGN KEY (client_id) REFERENCES kernel.app(id) ON DELETE RESTRICT,
  CONSTRAINT display_code_app_id_fkey FOREIGN KEY (app_id) REFERENCES kernel.app(id) ON DELETE RESTRICT,
  CONSTRAINT display_code_bound_display_id_fkey FOREIGN KEY (bound_display_id) REFERENCES kernel.display(id) ON DELETE RESTRICT
);
--> statement-breakpoint

CREATE TABLE kernel.display_refresh_token (
  id text NOT NULL,
  family_id text NOT NULL,
  rotation integer NOT NULL,
  token_hash text NOT NULL,
  display_id text NOT NULL,
  client_id text NOT NULL,
  issued_at timestamp with time zone DEFAULT now() NOT NULL,
  expires_at timestamp with time zone NOT NULL,
  last_redeemed_at timestamp with time zone,
  retired_at timestamp with time zone,
  revoked_at timestamp with time zone,
  revoked_reason text,
  CONSTRAINT display_refresh_token_pkey PRIMARY KEY (id),
  CONSTRAINT uq_display_refresh_token_token_hash UNIQUE (token_hash),
  CONSTRAINT ck_display_refresh_token_rotation CHECK (rotation >= 1),
  CONSTRAINT display_refresh_token_display_id_fkey FOREIGN KEY (display_id) REFERENCES kernel.display(id) ON DELETE CASCADE,
  CONSTRAINT display_refresh_token_client_id_fkey FOREIGN KEY (client_id) REFERENCES kernel.app(id) ON DELETE RESTRICT
);
--> statement-breakpoint

-- A family's revocation is recorded before its first row in the race a replay
-- closes, as `kernel.refresh_family_revocation` records a person's (`JWT-16`).
CREATE TABLE kernel.display_refresh_family_revocation (
  family_id text NOT NULL,
  reason text NOT NULL,
  revoked_at timestamp with time zone NOT NULL,
  CONSTRAINT display_refresh_family_revocation_pkey PRIMARY KEY (family_id)
);
--> statement-breakpoint

CREATE INDEX idx_display_app_id ON kernel.display USING btree (app_id);
--> statement-breakpoint
CREATE INDEX idx_display_app_role_app_id ON kernel.display_app_role USING btree (app_id);
--> statement-breakpoint
CREATE INDEX idx_display_app_role_role_id ON kernel.display_app_role USING btree (role_id);
--> statement-breakpoint
CREATE INDEX idx_display_code_expires_at ON kernel.display_code USING btree (expires_at);
--> statement-breakpoint
CREATE INDEX idx_display_code_user_code_hash ON kernel.display_code USING btree (user_code_hash);
--> statement-breakpoint
CREATE INDEX idx_display_code_client_id ON kernel.display_code USING btree (client_id);
--> statement-breakpoint
CREATE INDEX idx_display_code_app_id ON kernel.display_code USING btree (app_id);
--> statement-breakpoint
CREATE INDEX idx_display_code_bound_display_id ON kernel.display_code USING btree (bound_display_id);
--> statement-breakpoint
CREATE INDEX idx_display_refresh_token_display_id ON kernel.display_refresh_token USING btree (display_id);
--> statement-breakpoint
CREATE INDEX idx_display_refresh_token_client_id ON kernel.display_refresh_token USING btree (client_id);
--> statement-breakpoint
CREATE INDEX idx_display_refresh_token_expires_at ON kernel.display_refresh_token USING btree (expires_at);
--> statement-breakpoint
CREATE INDEX idx_display_refresh_token_family_id ON kernel.display_refresh_token USING btree (family_id);
--> statement-breakpoint
-- The tick's two display prunes order and range on these expressions, so a
-- day's unauthenticated codes and a family's ended rows leave through an
-- index instead of a scan (`token-retention.ts`).
CREATE INDEX idx_display_code_retention ON kernel.display_code USING btree ((COALESCE(consumed_at, expires_at)));
--> statement-breakpoint
CREATE INDEX idx_display_refresh_token_retention ON kernel.display_refresh_token USING btree ((COALESCE(revoked_at, expires_at)));
