-- The three registered-client writes the serving process owns, as functions
-- the migration owner owns so the runtime role never holds a direct INSERT or
-- UPDATE on a registered row (`DATA-05`, `SEC-17`). Each body repeats the
-- predicate its store applied, so the function grants exactly that write and
-- nothing wider: each writes a `registered` row alone, never a metadata-document
-- client, whose shape the runtime role's restrictive policies hold.
-- `SET search_path` pins the objects it names. Each function's default PUBLIC
-- EXECUTE is revoked in the transaction that creates it, so no role can call
-- one before the role split runs; the role split grants EXECUTE and sets the
-- owner, since those statements carry a composition's role names and this
-- file does not.
CREATE OR REPLACE FUNCTION kernel.register_web_client(
  p_name text,
  p_redirect_uris text[],
  p_client_secret_hash text,
  p_client_secret_mac text
) RETURNS TABLE (
  id text,
  name text,
  audience text,
  redirect_uris text[],
  is_agent_client boolean,
  client_secret_hash text,
  client_secret_mac text
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = kernel, pg_temp
AS $$
  UPDATE kernel.app AS a
     SET redirect_uris = p_redirect_uris,
         client_secret_hash = p_client_secret_hash,
         client_secret_mac = p_client_secret_mac
   WHERE a.name = p_name AND NOT a.is_agent_client AND a.kind = 'registered'
  RETURNING a.id, a.name, a.audience, a.redirect_uris, a.is_agent_client, a.client_secret_hash, a.client_secret_mac;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION kernel.register_connector_client(
  p_id text,
  p_name text,
  p_audience text,
  p_redirect_uris text[],
  p_client_secret_hash text,
  p_client_secret_mac text
) RETURNS TABLE (
  id text,
  name text,
  audience text,
  redirect_uris text[],
  is_agent_client boolean,
  client_secret_hash text,
  client_secret_mac text
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = kernel, pg_temp
AS $$
  INSERT INTO kernel.app (id, name, audience, redirect_uris, is_agent_client, kind, client_secret_hash, client_secret_mac)
  VALUES (p_id, p_name, p_audience, p_redirect_uris, true, 'registered', p_client_secret_hash, p_client_secret_mac)
  ON CONFLICT (name) DO UPDATE
    SET redirect_uris = EXCLUDED.redirect_uris,
        client_secret_hash = EXCLUDED.client_secret_hash,
        client_secret_mac = EXCLUDED.client_secret_mac
    WHERE kernel.app.is_agent_client AND kernel.app.kind = 'registered'
  RETURNING id, name, audience, redirect_uris, is_agent_client, client_secret_hash, client_secret_mac;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION kernel.retire_agent_client(
  p_id text,
  p_name text,
  p_retired_name text
) RETURNS TABLE (
  id text,
  name text,
  audience text,
  redirect_uris text[],
  is_agent_client boolean,
  client_secret_hash text,
  client_secret_mac text
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = kernel, pg_temp
AS $$
  UPDATE kernel.app AS a
     SET name = p_retired_name,
         redirect_uris = '{}'::text[]
   WHERE a.id = p_id AND a.name = p_name AND a.is_agent_client AND a.kind = 'registered'
  RETURNING a.id, a.name, a.audience, a.redirect_uris, a.is_agent_client, a.client_secret_hash, a.client_secret_mac;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION kernel.register_web_client(text, text[], text, text) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION kernel.register_connector_client(text, text, text, text[], text, text) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION kernel.retire_agent_client(text, text, text) FROM PUBLIC;
