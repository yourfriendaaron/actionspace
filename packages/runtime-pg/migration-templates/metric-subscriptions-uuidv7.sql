-- The subscriptions table's id default for an app whose committed
-- metric-subscriptions migration predates it: rendered by runtime-pg's
-- `renderMetricSubscriptionsUuidv7Migration` into the same schema, and
-- committed as the app's next numbered migration. New ids are time-ordered
-- UUIDv7 (PostgreSQL 18's `uuidv7()`) in place of random ones; the ids already
-- stored are untouched, and the store passes no id, so nothing else reads the
-- default.
ALTER TABLE __SCHEMA__.subscriptions ALTER COLUMN id SET DEFAULT uuidv7();
