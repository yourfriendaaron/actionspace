-- The search domain's schema (`DATA-01`): the search table, one search entry
-- per record or per chunk of a long one, and the shared-keys table. Rendered by
-- runtime-pg's `renderSearchMigration`; the names match `searchTables`.
-- Every other domain writes its own records' rows here through `project`,
-- under the grants `searchTableGrants` renders for the app's role-split and
-- the row-level security below: a domain's runtime role reaches the rows of
-- the resource types `resource_types` gives it and no other row.
-- Row-level security is enabled and not forced: the migration owner owns the
-- tables, holds DDL over the policies either way and is never a unit's role,
-- and every runtime role is bound because none is the owner (`DATA-05`).
-- The migration owner creates both extensions or finds them enabled by the host.
CREATE EXTENSION IF NOT EXISTS vector;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS pg_trgm;
--> statement-breakpoint
CREATE SCHEMA IF NOT EXISTS search;
--> statement-breakpoint
-- Which domain runtime role owns each searchable resource type. The migration
-- owner alone writes it, from the statements `searchTableGrants` renders; a
-- role reads its own rows, so the policies below can ask it and no role learns
-- another domain's resource types.
CREATE TABLE search.resource_types (
  resource_type text PRIMARY KEY,
  owner_role text NOT NULL
);
--> statement-breakpoint
CREATE INDEX idx_resource_types_owner_role ON search.resource_types (owner_role);
--> statement-breakpoint
ALTER TABLE search.resource_types ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY resource_types_owner ON search.resource_types
  FOR SELECT USING (owner_role = current_user);
--> statement-breakpoint
-- `card_text` is the card, or the card followed by one chunk of the record's
-- prose. `keyword_vector` is derived, so it never trails the text it indexes.
-- `embedding` and `model_id` are set together by the embedding fill and are
-- empty until it runs; `model_id` names the model that made the vector, so
-- the vector leg reads one model's entries while another's are still being
-- replaced. No permission is held here: the search capability checks the
-- caller against live rows.
CREATE TABLE search.search_entries (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  resource_type text NOT NULL,
  row_id text NOT NULL,
  chunk integer DEFAULT 0 NOT NULL,
  governing_resource_type text,
  governing_resource_id text,
  data_class text NOT NULL,
  title text NOT NULL,
  card_text text NOT NULL,
  render_data jsonb DEFAULT '{}'::jsonb NOT NULL,
  deep_link text NOT NULL,
  keyword_vector tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('simple'::regconfig, title), 'A')
    || setweight(to_tsvector('simple'::regconfig, card_text), 'B')
  ) STORED,
  embedding vector(1536),
  model_id text,
  source_updated_at timestamptz NOT NULL,
  deleted_at timestamptz,
  created_at timestamptz DEFAULT now() NOT NULL,
  updated_at timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT ck_search_entries_chunk CHECK (chunk >= 0),
  CONSTRAINT ck_search_entries_data_class
    CHECK (data_class IN ('public', 'internal', 'confidential', 'restricted')),
  CONSTRAINT ck_search_entries_governing_resource
    CHECK ((governing_resource_type IS NULL) = (governing_resource_id IS NULL)),
  CONSTRAINT ck_search_entries_embedding_model CHECK ((embedding IS NULL) = (model_id IS NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX idx_search_entries_resource_type_row_id_chunk
  ON search.search_entries (resource_type, row_id, chunk);
--> statement-breakpoint
CREATE INDEX idx_search_entries_keyword_vector
  ON search.search_entries USING gin (keyword_vector);
--> statement-breakpoint
CREATE INDEX idx_search_entries_title
  ON search.search_entries USING gin (title gin_trgm_ops);
--> statement-breakpoint
CREATE INDEX idx_search_entries_governing_resource
  ON search.search_entries (governing_resource_type, governing_resource_id);
--> statement-breakpoint
-- A scoring leg reads a resource type's newest matches through this index,
-- so a word most entries carry is scored on the newest few thousand alone.
CREATE INDEX idx_search_entries_recency
  ON search.search_entries (resource_type, source_updated_at, id);
--> statement-breakpoint
-- The embedding fill finds the entries that carry no embedding of the bound
-- model through this index, so a run with nothing to embed reads no entry.
CREATE INDEX idx_search_entries_model_id
  ON search.search_entries (model_id, resource_type);
--> statement-breakpoint
-- The vector leg's index, built for the embedder's distance with pgvector's
-- defaults. The leg orders by distance under the caller's permission in one
-- statement, so the planner reads a narrow caller's entries and sorts them,
-- and walks this index for a caller who may see much of the table.
CREATE INDEX idx_search_entries_embedding
  ON search.search_entries USING hnsw (embedding vector_cosine_ops);
--> statement-breakpoint
-- A role reaches an entry when it owns the entry's resource type, for every
-- command: the check on a new row runs before any index is consulted, so an
-- insert under another domain's resource type is refused the same whether or
-- not the row exists. The one role granted `SELECT` on the whole table, the
-- search domain's, reads every row; a domain role holds `SELECT` on the
-- locator columns only and so never satisfies that policy.
ALTER TABLE search.search_entries ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY search_entries_owner ON search.search_entries
  USING (EXISTS (
    SELECT 1 FROM search.resource_types t
     WHERE t.resource_type = search_entries.resource_type AND t.owner_role = current_user
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM search.resource_types t
     WHERE t.resource_type = search_entries.resource_type AND t.owner_role = current_user
  ));
--> statement-breakpoint
CREATE POLICY search_entries_reader ON search.search_entries
  FOR SELECT USING (has_table_privilege(current_user, 'search.search_entries'::regclass, 'SELECT'));
--> statement-breakpoint
-- The embedding fill writes `embedding` and `model_id` and nothing else: the
-- one role granted `UPDATE` on `embedding`, the search domain's where the app
-- binds an embedder, may update any row, and its column grants hold it to
-- those two columns. A domain role holds no `UPDATE` on `embedding` and so
-- never satisfies this policy.
CREATE POLICY search_entries_fill ON search.search_entries
  FOR UPDATE
  USING (has_column_privilege(current_user, 'search.search_entries'::regclass, 'embedding', 'UPDATE'))
  WITH CHECK (has_column_privilege(current_user, 'search.search_entries'::regclass, 'embedding', 'UPDATE'));
--> statement-breakpoint
-- An embedding describes the card text it was computed from: a write that
-- changes the text leaves the entry without one. A writer needs no read of
-- the text or the embedding for it, and the function names no operator of the
-- vector type, so it resolves under any `search_path`.
CREATE FUNCTION search.search_entries_before_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  IF NEW.card_text IS DISTINCT FROM OLD.card_text THEN
    NEW.embedding := NULL;
    NEW.model_id := NULL;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER search_entries_before_update
  BEFORE UPDATE ON search.search_entries
  FOR EACH ROW EXECUTE FUNCTION search.search_entries_before_update();
--> statement-breakpoint
-- A record's shared keys hang off its first entry (chunk 0) and go with it.
-- The primary key answers the lookup by key kind and normalised value.
CREATE TABLE search.shared_keys (
  key_kind text NOT NULL,
  normalised_value text NOT NULL,
  search_entry_id bigint NOT NULL
    REFERENCES search.search_entries (id) ON DELETE CASCADE,
  PRIMARY KEY (key_kind, normalised_value, search_entry_id)
);
--> statement-breakpoint
CREATE INDEX idx_shared_keys_search_entry_id ON search.shared_keys (search_entry_id);
--> statement-breakpoint
-- A role reaches a shared key when it owns the resource type of the entry the
-- key hangs off, checked before the primary key is consulted, so an insert
-- against another domain's entry is refused the same whether or not the key
-- exists. The search domain's role reads every key.
ALTER TABLE search.shared_keys ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY shared_keys_owner ON search.shared_keys
  USING (EXISTS (
    SELECT 1 FROM search.search_entries e
      JOIN search.resource_types t ON t.resource_type = e.resource_type
     WHERE e.id = shared_keys.search_entry_id AND t.owner_role = current_user
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM search.search_entries e
      JOIN search.resource_types t ON t.resource_type = e.resource_type
     WHERE e.id = shared_keys.search_entry_id AND t.owner_role = current_user
  ));
--> statement-breakpoint
CREATE POLICY shared_keys_reader ON search.shared_keys
  FOR SELECT USING (has_table_privilege(current_user, 'search.shared_keys'::regclass, 'SELECT'));
--> statement-breakpoint
-- The search domain's ranked read goes through these two views. A view reads
-- as its owner, the migration owner, whom the row-level security above does
-- not bind, so the read carries no policy test. A policy test, even one that
-- admits every row, stands before the full-text and trigram operators and
-- keeps the planner from their indexes. `searchTableGrants` gives `SELECT` on
-- the views to the search domain's runtime role alone. A migration that adds a
-- column the read needs creates the view again.
CREATE VIEW search.search_entries_read AS SELECT * FROM search.search_entries;
--> statement-breakpoint
CREATE VIEW search.shared_keys_read AS SELECT * FROM search.shared_keys;
