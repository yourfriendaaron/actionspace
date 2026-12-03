-- A domain's agent interactions (`MCP-34`, `MCP-35`): one row per interaction
-- surface its agent issued, the record every answer is checked against.
-- Rendered by runtime-pg's `renderInteractionsMigration` into the schema of
-- the domain whose agent asks, only for an app that offers the interaction
-- tools; the domain's runtime role reaches it under the grants
-- `interactionsTableGrants` renders. `spec` (what was asked, the surface
-- composed for it and what an answer may be) and `answer` are
-- record content: never logged or audited.
CREATE TABLE __SCHEMA__.interactions (
  -- `isf_` and 32 hex digits.
  id text PRIMARY KEY,
  -- The person it was issued to: the subject the turn acted for.
  subject text NOT NULL,
  -- What a newer ask supersedes it within: the app's conversation id.
  context_id text NOT NULL,
  tool text NOT NULL,
  spec jsonb NOT NULL,
  state text DEFAULT 'issued' NOT NULL,
  issued_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  answered_at timestamptz,
  answer jsonb,
  CONSTRAINT ck_interactions_id CHECK (id ~ '^isf_[0-9a-f]{32}$'),
  CONSTRAINT ck_interactions_state CHECK (state IN ('issued', 'answered', 'superseded')),
  CONSTRAINT ck_interactions_spec CHECK (jsonb_typeof(spec) = 'object'),
  CONSTRAINT ck_interactions_expiry CHECK (expires_at > issued_at),
  -- An answered row holds its answer and when; no other row holds either.
  CONSTRAINT ck_interactions_answered CHECK ((state = 'answered') = (answer IS NOT NULL AND answered_at IS NOT NULL))
);
--> statement-breakpoint
-- The supersede: a subject's open asks in one conversation.
CREATE INDEX idx_interactions_open ON __SCHEMA__.interactions (subject, context_id) WHERE state = 'issued';
--> statement-breakpoint
-- The prune's cutoffs.
CREATE INDEX idx_interactions_expires_at ON __SCHEMA__.interactions (expires_at);
