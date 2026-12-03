CREATE TABLE orders (id text PRIMARY KEY);
CREATE TABLE lines (
  id text PRIMARY KEY,
  order_id text NOT NULL,
  note text
);
ALTER TABLE lines ADD CONSTRAINT lines_order_fk FOREIGN KEY (order_id) REFERENCES orders (id);
