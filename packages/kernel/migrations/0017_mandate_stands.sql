-- Whether a mandate stands at an instant (`IDN-15`): the one SQL predicate
-- every kernel query that asks it calls, the twin of `mandateStands` and
-- `mandateStanding` in `packages/capability/src/live-authority.ts`. A mandate
-- stands only while its state is active and not_before <= at < not_after, so
-- one past not_after stands at no reader before the tick marks it expired.
-- A replacement's standing needs the capabilities' policies and is decided in
-- TypeScript alone. Immutable over its arguments, it reads no table; a caller
-- passes the whole row, so it needs SELECT on every column of kernel.mandate.
-- Its default PUBLIC EXECUTE is revoked here; `role-split.sql` sets its owner
-- and grants EXECUTE to the runtime role.
CREATE FUNCTION kernel.mandate_stands(m kernel.mandate, at timestamp with time zone) RETURNS boolean
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  AS $$ SELECT m.state = 'active' AND m.not_before <= at AND at < m.not_after $$;

REVOKE ALL ON FUNCTION kernel.mandate_stands(kernel.mandate, timestamp with time zone) FROM PUBLIC;
