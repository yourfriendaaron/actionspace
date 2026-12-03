-- The preferences' row-level policy (`NTF-06`, `IDN-08`, `DATA-21`): each
-- role the policy binds reads, inserts and updates only the rows whose
-- `user_sub` is the transaction-local subject `createPgVisibilitySession`
-- writes for the caller, or any row under its bypass flag; no subject set
-- permits nothing. Rendered by runtime-pg's `renderNotificationsMigration`
-- after the tables, and by `renderNotificationPreferencesPolicyMigration`
-- for an app whose notifications migration predates it. Two roles read every
-- row, each by a grant only it holds under `notificationTableGrants`: the
-- drain, which records a notification's outcome (`UPDATE (status)` on the
-- notifications table) and reads each recipient's opt-outs outside any unit
-- (`NTF-08`); and the prune, the one role deleting a preference, which erases
-- a subject (`DATA-20`, `NTF-09`). Neither writes a preference: the check
-- tests only the new row, so a role the exemption reads every row for could
-- move or rewrite any person's rows, and what keeps the drain and the prune
-- from it is that their grants hold no INSERT or UPDATE on the preferences.
-- The exemption follows the privilege, not the role's name: any role later
-- granted UPDATE on the notifications table's status, or DELETE on the
-- preferences, reads every person's preferences. Conformance's checkRoleSplit
-- refuses a role split that gives either to a role past the drain and the
-- prune, lets either write a preference, or gives both to one role.
ALTER TABLE notifications.preferences ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY preferences_subject ON notifications.preferences
  USING (
    user_sub = current_setting('app.effective_sub', true)
    OR current_setting('app.visibility_bypass', true) = 'on'
    OR has_column_privilege('notifications.notifications', 'status', 'UPDATE')
    OR has_table_privilege('notifications.preferences', 'DELETE')
  )
  WITH CHECK (user_sub = current_setting('app.effective_sub', true) OR current_setting('app.visibility_bypass', true) = 'on');
