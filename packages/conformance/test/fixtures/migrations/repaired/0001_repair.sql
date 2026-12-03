ALTER TABLE lines DROP CONSTRAINT lines_order_fk;
ALTER TABLE lines ADD CONSTRAINT lines_order_fk FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE CASCADE;
/* the leading column of a composite index serves the key */
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_lines_order_note ON lines USING btree (order_id, note);
