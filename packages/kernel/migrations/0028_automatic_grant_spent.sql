-- An automatic grant (`AUTHZ-14`) applies once per person: the first sign-in
-- after its declaration exists writes one row per person, app and role,
-- whether it granted the role or found the person already holding access to
-- the app. With a row present nothing is granted automatically again, so an
-- administrator's revoke or removal holds and the role comes back only by an
-- administrator's grant. No path deletes a row; the runtime role may only
-- insert and read one. The key leads with the subject, so the foreign key's
-- cascade reads an index (`DATA-10`). Additions only (`DATA-07`).
CREATE TABLE kernel.automatic_grant_spent (
  subject text NOT NULL REFERENCES kernel.kernel_user(subject) ON DELETE CASCADE,
  app_name text NOT NULL,
  role_name text NOT NULL,
  spent_at timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT pk_automatic_grant_spent PRIMARY KEY (subject, app_name, role_name)
);
