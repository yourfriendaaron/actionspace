-- an FK with ON DELETE but no index behind it
CREATE TABLE orders (id text PRIMARY KEY);
CREATE TABLE lines (
  id text PRIMARY KEY,
  order_id text NOT NULL,
  CONSTRAINT lines_order_fk FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE CASCADE
);
