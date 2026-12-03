CREATE ROLE ledger_migration_owner NOLOGIN;
CREATE ROLE ledger_runtime NOLOGIN;
CREATE ROLE ledger_reader NOLOGIN;
ALTER TABLE ledger.accounts OWNER TO ledger_migration_owner;
ALTER TABLE ledger.entries OWNER TO ledger_migration_owner;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ledger.accounts, ledger.entries TO ledger_runtime;
GRANT SELECT ON TABLE ledger.accounts, ledger.entries TO ledger_reader;
