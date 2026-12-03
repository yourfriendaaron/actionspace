-- A refresh token records the token it rotated from (`JWT-16`'s overlap): the
-- direct parent of a live token, presented again by its own client within the
-- overlap window, mints a sibling instead of revoking the family, and
-- redeeming one sibling retires the others. Null for a family's first token,
-- which a code founds. `overlap_successors` counts the siblings a parent
-- minted past its first child, so the cap holds under concurrent presentations
-- (the conditional UPDATE re-reads it). `redeemed_child` names the one child
-- of a parent redeemed on the normal path: a redemption claims it on the
-- parent's row before it retires its own, so it queues behind an overlap in
-- flight on that parent, an overlap after it is refused, and a sibling that
-- finds it claimed by another is a replay. Additions only (`DATA-07`): the
-- release before this one writes none of these columns.
ALTER TABLE kernel.refresh_token ADD COLUMN rotated_from text;
--> statement-breakpoint
ALTER TABLE kernel.refresh_token ADD COLUMN overlap_successors integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE kernel.refresh_token ADD COLUMN redeemed_child text;
--> statement-breakpoint
ALTER TABLE kernel.refresh_token ADD CONSTRAINT ck_refresh_token_overlap_successors CHECK (overlap_successors >= 0);
--> statement-breakpoint
-- The live-child lookup and the sibling sweep: a parent's children by id.
CREATE INDEX idx_refresh_token_rotated_from ON kernel.refresh_token USING btree (rotated_from) WHERE rotated_from IS NOT NULL;
