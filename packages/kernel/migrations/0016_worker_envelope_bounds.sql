-- A worker task's envelope (as-8wp.6, `IDN-14e`): the orchestrator's envelope
-- it was opened from, the worker task it is for, and, under a mandate, each
-- kept entry's narrowed bounds and targets, which introspection answers in
-- place of the orchestrator's. One row per worker envelope, inserted with it
-- and never updated; (parent_envelope_id, task_id) is unique, so a retried
-- open of the same worker task finds the envelope it opened. Additions only
-- (`DATA-07`): `kernel.agent_envelope` is unchanged.

CREATE TABLE kernel.agent_worker_envelope (
  envelope_id text NOT NULL,
  parent_envelope_id text NOT NULL,
  task_id text NOT NULL,
  entries jsonb,
  created_at timestamp with time zone NOT NULL,
  CONSTRAINT agent_worker_envelope_pkey PRIMARY KEY (envelope_id),
  CONSTRAINT agent_worker_envelope_envelope_id_fkey FOREIGN KEY (envelope_id) REFERENCES kernel.agent_envelope(id) ON DELETE RESTRICT,
  CONSTRAINT agent_worker_envelope_parent_envelope_id_fkey FOREIGN KEY (parent_envelope_id) REFERENCES kernel.agent_envelope(id) ON DELETE RESTRICT,
  CONSTRAINT uq_agent_worker_envelope_task UNIQUE (parent_envelope_id, task_id),
  CONSTRAINT ck_agent_worker_envelope_task_id CHECK (task_id <> ''),
  CONSTRAINT ck_agent_worker_envelope_entries CHECK (entries IS NULL OR jsonb_typeof(entries) = 'array')
);
