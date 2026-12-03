-- actionspace: no-transaction
-- The identity-assertion grant finds its person by address on every
-- presentation (`db/identity/users.ts` `findKernelUsersByEmail`), as does the
-- access lookup (`db/identity/access.ts`): one expression index serves both.
-- Built without blocking sign-ins on a populated table, and safe to run again.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_kernel_user_email_lower
  ON kernel.kernel_user (lower(btrim(email)));
