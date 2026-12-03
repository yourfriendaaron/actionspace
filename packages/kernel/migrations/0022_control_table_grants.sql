-- The control tables and the notifications domain's two tables take
-- runtime-pg's grants (`controlTableGrants`, `notificationTableGrants`) with
-- every role collapsed into the runtime role (`DATA-05`, `DATA-05a`): UPDATE
-- by column on the ledger, idempotency, notification and preference rows, and
-- INSERT by column on a notification. The role split grants that from here on
-- and re-runs after every migration, but a GRANT never narrows one already
-- held, so this revokes the whole-table UPDATE and notification INSERT from
-- every role but the tables' owner, PUBLIC included; the split that follows
-- in the same run grants the columns back. The role names are the
-- composition's, so the grantees are read from the catalogue rather than
-- named.
DO $$
DECLARE
  held record;
BEGIN
  FOR held IN
    SELECT c.relname, a.privilege_type,
           CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(g.rolname) END AS grantee
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     CROSS JOIN LATERAL aclexplode(c.relacl) a
      LEFT JOIN pg_roles g ON g.oid = a.grantee
     WHERE n.nspname = 'kernel'
       AND (a.grantee = 0 OR g.oid IS NOT NULL)
       AND a.grantee <> c.relowner
       AND (c.relname, a.privilege_type) IN (
         ('budget_spend', 'UPDATE'),
         ('budget_spend_micro', 'UPDATE'),
         ('idempotency_key', 'UPDATE'),
         ('notifications', 'UPDATE'),
         ('notifications', 'INSERT'),
         ('preferences', 'UPDATE')
       )
  LOOP
    EXECUTE format('REVOKE %s ON TABLE kernel.%I FROM %s', held.privilege_type, held.relname, held.grantee);
  END LOOP;
END
$$;
