-- An app's access page (`kernel/surfaces/access-admin.ts`): the invites a
-- kernel admin made by address before the person first signed in, and the
-- marks a person's row keeps after its grant is gone. A grant row is hard
-- deleted on revoke (`user_app_role`), so "removed" and a dismissed request
-- are held here. An invite has its own id, which its audit rows name, so no
-- address enters the log (`AUD-09`). Additions only (`DATA-07`).
CREATE TABLE kernel.access_invite (
  id text PRIMARY KEY,
  app_name text NOT NULL,
  email text NOT NULL,
  role_name text NOT NULL,
  invited_by text NOT NULL,
  invited_at timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT ck_access_invite_email_lower CHECK (email = lower(email)),
  CONSTRAINT uq_access_invite_app_email UNIQUE (app_name, email)
);
--> statement-breakpoint
-- One row per person and app: when an admin removed the app's role, and when
-- an admin dismissed the person's request. A grant clears it. The key leads
-- with the subject, so the foreign key's cascade reads an index (`DATA-10`).
CREATE TABLE kernel.access_mark (
  app_name text NOT NULL,
  subject text NOT NULL REFERENCES kernel.kernel_user(subject) ON DELETE CASCADE,
  removed_by text,
  removed_at timestamp with time zone,
  dismissed_at timestamp with time zone,
  CONSTRAINT pk_access_mark PRIMARY KEY (subject, app_name)
);
