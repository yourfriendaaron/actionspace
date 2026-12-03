-- A reservation names the agent task it spends for (as-cxl.7, `CAP-18b`):
-- `correlation_id` threads a task's calls but is not its id, so the ledger
-- records the app's task id beside the agent, and `read_agent_spend` sums
-- settled amounts per cloud agent and per agent task over a window of
-- settlement time. Null for a reservation the app opened outside a task.
-- Additions only (`DATA-07`): the release before this one writes no task id.
ALTER TABLE kernel.agent_ledger_reservation ADD COLUMN task_id text;
--> statement-breakpoint
ALTER TABLE kernel.agent_ledger_reservation ADD CONSTRAINT ck_agent_ledger_reservation_task_id CHECK (task_id IS NULL OR (task_id <> '' AND length(task_id) <= 128));
--> statement-breakpoint
-- The spend read's window: settlements by time, then their reservations by id.
CREATE INDEX idx_agent_ledger_settlement_settled_at ON kernel.agent_ledger_settlement USING btree (settled_at);
