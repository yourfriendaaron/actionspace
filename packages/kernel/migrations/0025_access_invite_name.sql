-- An invite keeps the name the people directory gave for its address, so
-- Authorization names the person before they first sign in; their own name
-- then comes from the identity provider's token, as for everyone. Null for an
-- address typed with no pick. The name is personal data held as long as the
-- invite is, and no audit row carries it (`AUD-09`). Additions only
-- (`DATA-07`): the release before this one writes no name, and its inserts
-- leave it null.
ALTER TABLE kernel.access_invite ADD COLUMN display_name text;
--> statement-breakpoint
ALTER TABLE kernel.access_invite ADD CONSTRAINT ck_access_invite_display_name_length
  CHECK (display_name IS NULL OR char_length(display_name) BETWEEN 1 AND 200);
