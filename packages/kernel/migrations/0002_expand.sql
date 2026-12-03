-- The expand step after the baseline: additions only, so the release before
-- it keeps running against the database while it deploys (DATA-07).
--
-- The budget ledger in micro-units (DATA-12): a millionth of a minor unit of
-- `currency`, keyed on the owner bucket the limiter keys on (CAP-17, CAP-18).
-- runtime-pg's ledger writes this table only and reads `kernel.budget_spend`
-- beside it, its rows times 1,000,000, until a later migration drops that one.
CREATE TABLE kernel.budget_spend_micro (
  capability text NOT NULL,
  principal_sub text NOT NULL,
  bucket text NOT NULL,
  window_day date NOT NULL,
  currency text NOT NULL,
  amount bigint DEFAULT 0 NOT NULL,
  CONSTRAINT budget_spend_micro_pkey PRIMARY KEY (capability, principal_sub, bucket, window_day, currency),
  CONSTRAINT ck_budget_spend_micro_amount CHECK (amount >= 0)
);
--> statement-breakpoint

-- A client's kind: `registered` by an operator or an administrator, with any
-- credential the registration issued, or `metadata`, one client per Client ID
-- Metadata Document URL, written by the runtime role as the document is
-- fetched and refreshed. Every row standing before this file is registered.
ALTER TABLE kernel.app
  ADD COLUMN kind text DEFAULT 'registered' NOT NULL,
  ADD CONSTRAINT ck_app_kind CHECK (kind IN ('registered', 'metadata'));
--> statement-breakpoint

-- What the person approved for a metadata-document client: the document's
-- fingerprint at consent, so a changed document asks again. Null for a
-- registered client.
ALTER TABLE kernel.consent ADD COLUMN client_metadata_fingerprint text;
--> statement-breakpoint

-- Row-level security on the client table, with one permissive policy that
-- keeps every role's access exactly what its grants give it. The role split
-- adds the restrictive policies that bind the runtime role alone: it writes
-- only a metadata-document client carrying no client secret, so it cannot
-- mint or alter a registered client or a credential. The table's owner is not
-- subject to either.
ALTER TABLE kernel.app ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY app_access ON kernel.app USING (true) WITH CHECK (true);
