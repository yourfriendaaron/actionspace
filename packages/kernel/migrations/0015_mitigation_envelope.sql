-- Mitigation envelopes (as-8wp.8, `CAP-31c`, `JWT-17`): a mandated envelope
-- opened by `open_mitigation_envelope` for one mandated act's recorded
-- mitigation, after its mandate ended or its agent was paused. It names the
-- act's reservation (`mitigation_reservation_id`), which carries the
-- mitigation authority and target the mandate granted; the live check skips
-- the pause and mandate-expiry checks only for a row with it set. Its
-- capabilities are that entry's mitigation acts alone. One revoked ends the
-- mitigation, so it is opened again only while none is. Additions only
-- (`DATA-07`).

ALTER TABLE kernel.agent_envelope ADD COLUMN mitigation_reservation_id text;
--> statement-breakpoint
ALTER TABLE kernel.agent_envelope ADD CONSTRAINT agent_envelope_mitigation_reservation_id_fkey FOREIGN KEY (mitigation_reservation_id) REFERENCES kernel.agent_ledger_reservation(id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE kernel.agent_envelope ADD CONSTRAINT ck_agent_envelope_mitigation CHECK (mitigation_reservation_id IS NULL OR mode = 'mandated');
--> statement-breakpoint
CREATE INDEX idx_agent_envelope_mitigation_reservation_id ON kernel.agent_envelope USING btree (mitigation_reservation_id);
