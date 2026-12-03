-- Envelopes for the mandated and own-account modes (as-8wp.5, `IDN-14`,
-- `AUTHZ-15`). A mandated envelope is founded on a mandate (`mandate_id`), an
-- own-account one on the agent alone, so `request_id` is set only on request;
-- `ck_agent_envelope_authority` ties each mode to its one founding record. A
-- worker task's envelope names its orchestrator's (`parent_envelope_id`,
-- `IDN-14e`). An envelope ends for a replacement wider than it
-- (`replaced_wider`, `CAP-31b`), its mandate's end (`expired_mandate`) or a
-- pause by definition (`paused_definition`) beside a take-over or a
-- revocation. Additions only (`DATA-07`): the one relaxed column keeps every
-- slice-1 row valid.

ALTER TABLE kernel.agent_envelope ALTER COLUMN request_id DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE kernel.agent_envelope ADD COLUMN mandate_id text;
--> statement-breakpoint
ALTER TABLE kernel.agent_envelope ADD COLUMN parent_envelope_id text;
--> statement-breakpoint
ALTER TABLE kernel.agent_envelope ADD CONSTRAINT agent_envelope_mandate_id_fkey FOREIGN KEY (mandate_id) REFERENCES kernel.mandate(id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE kernel.agent_envelope ADD CONSTRAINT agent_envelope_parent_envelope_id_fkey FOREIGN KEY (parent_envelope_id) REFERENCES kernel.agent_envelope(id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE kernel.agent_envelope ADD CONSTRAINT ck_agent_envelope_authority CHECK (
  (mode = 'on_request' AND request_id IS NOT NULL AND mandate_id IS NULL)
  OR (mode = 'mandated' AND mandate_id IS NOT NULL AND request_id IS NULL)
  OR (mode = 'own_account' AND request_id IS NULL AND mandate_id IS NULL)
);
--> statement-breakpoint
ALTER TABLE kernel.agent_envelope DROP CONSTRAINT ck_agent_envelope_revoked_reason;
--> statement-breakpoint
ALTER TABLE kernel.agent_envelope ADD CONSTRAINT ck_agent_envelope_revoked_reason CHECK (
  revoked_reason IS NULL OR revoked_reason IN ('take_over', 'revoked', 'replaced_wider', 'expired_mandate', 'paused_definition')
);
--> statement-breakpoint
CREATE INDEX idx_agent_envelope_mandate_id ON kernel.agent_envelope USING btree (mandate_id);
--> statement-breakpoint
CREATE INDEX idx_agent_envelope_parent_envelope_id ON kernel.agent_envelope USING btree (parent_envelope_id);
