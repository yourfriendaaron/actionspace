-- The identity-assertion grant (`protocol/identity-assertion.ts`) links each
-- account an assertion issuer names (`issuer`, the assertion's `sub`) to the
-- one kernel user it first signed in, and refuses that account for anyone
-- else ever after: an address or alias the identity provider later gives to
-- another person never carries the old account onto them. A person holds one
-- live link per issuer; ending their sessions (`end_person_sessions`) releases
-- it, so a new account of theirs can link, while the released row keeps the
-- old account bound to them. Additions only (`DATA-07`): the release before
-- this one never reads it.
CREATE TABLE kernel.identity_assertion_link (
  issuer text NOT NULL,
  assertion_sub text NOT NULL,
  subject text NOT NULL,
  linked_at timestamp with time zone DEFAULT now() NOT NULL,
  released_at timestamp with time zone,
  CONSTRAINT pk_identity_assertion_link PRIMARY KEY (issuer, assertion_sub),
  CONSTRAINT fk_identity_assertion_link_subject FOREIGN KEY (subject)
    REFERENCES kernel.kernel_user (subject) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE UNIQUE INDEX uq_identity_assertion_link_live
  ON kernel.identity_assertion_link USING btree (issuer, subject)
  WHERE released_at IS NULL;
--> statement-breakpoint
CREATE INDEX idx_identity_assertion_link_subject
  ON kernel.identity_assertion_link USING btree (subject);
