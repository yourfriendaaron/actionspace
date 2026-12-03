CREATE TABLE kernel.app (id text PRIMARY KEY);
CREATE TABLE kernel.role (id text PRIMARY KEY, app_id text NOT NULL REFERENCES kernel.app(id));
CREATE INDEX role_app_id_idx ON kernel.role (app_id);
