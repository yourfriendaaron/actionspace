-- The live task view's upgrade for an app whose committed agent-tasks
-- migration predates it: rendered by runtime-pg's
-- `renderAgentTasksViewersMigration` into the same agents schema, and
-- committed as the app's next numbered migration. It adds the task row's
-- sponsor_sub and maintainer_sub as `agent-tasks.sql` carries them: the cloud
-- agent's people when the task started, null on a task started before them.
-- A new app renders `agent-tasks.sql` alone, which carries both.
ALTER TABLE __SCHEMA__.agent_tasks ADD COLUMN IF NOT EXISTS sponsor_sub text;
--> statement-breakpoint
ALTER TABLE __SCHEMA__.agent_tasks ADD COLUMN IF NOT EXISTS maintainer_sub text;
