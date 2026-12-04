-- The model credential area (`capabilities/model-credentials`): that a kernel
-- administrator rotated a model provider credential, and when each app last
-- read it from the host's secret store. Never the value: it lives only in the
-- store (`SEC-05`, `SEC-24`). One row per credential name, replaced at each
-- rotation; the audit log keeps every rotation. Additions only (`DATA-07`).
CREATE TABLE kernel.model_credential (
  name text PRIMARY KEY,
  rotated_at timestamp with time zone NOT NULL,
  rotated_by text NOT NULL,
  version text,
  CONSTRAINT ck_model_credential_name CHECK (name ~ '^[a-z0-9][a-z0-9._-]{0,63}$')
);
--> statement-breakpoint
-- One row per credential and app: the app's latest read, replaced at each one.
CREATE TABLE kernel.model_credential_read (
  name text NOT NULL,
  app_name text NOT NULL,
  read_at timestamp with time zone NOT NULL,
  version text,
  CONSTRAINT pk_model_credential_read PRIMARY KEY (name, app_name),
  CONSTRAINT ck_model_credential_read_name CHECK (name ~ '^[a-z0-9][a-z0-9._-]{0,63}$')
);
