CREATE ROLE desk_migration_owner NOLOGIN;
CREATE ROLE desk_runtime NOLOGIN;
CREATE ROLE desk_reader NOLOGIN;
ALTER TABLE desk.days OWNER TO desk_migration_owner;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE desk.days TO desk_runtime;
GRANT SELECT ON TABLE desk.days TO desk_reader;
