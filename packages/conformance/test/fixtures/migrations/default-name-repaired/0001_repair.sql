ALTER TABLE kernel.role
  DROP CONSTRAINT role_app_id_fkey,
  ADD CONSTRAINT role_app_id_fkey FOREIGN KEY (app_id) REFERENCES kernel.app(id) ON DELETE RESTRICT;
