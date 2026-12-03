CREATE SCHEMA ledger;
CREATE TABLE ledger.accounts (id text PRIMARY KEY);
CREATE TABLE ledger.entries (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES ledger.accounts (id) ON DELETE CASCADE
);
CREATE INDEX idx_entries_account_id ON ledger.entries (account_id);
