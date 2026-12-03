-- The three record-holding domains, one schema each (`DATA-01`). No foreign key
-- crosses a schema: a firm named on a person or a site is text, and the
-- records meet in the search domain's tables alone.

CREATE SCHEMA investors;
--> statement-breakpoint
CREATE TABLE investors.firms (
  id text PRIMARY KEY,
  name text NOT NULL,
  email_domain text NOT NULL,
  country char(2) NOT NULL,
  city char(5) NOT NULL,
  city_name text NOT NULL,
  focus text NOT NULL,
  archived_at timestamptz,
  created_at timestamptz DEFAULT now() NOT NULL,
  updated_at timestamptz DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX idx_firms_email_domain ON investors.firms (email_domain);
--> statement-breakpoint
CREATE FUNCTION investors.maintain_updated_at() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
  NEW.updated_at = statement_timestamp();
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER trg_firms_updated_at BEFORE UPDATE ON investors.firms
  FOR EACH ROW EXECUTE FUNCTION investors.maintain_updated_at();
--> statement-breakpoint

-- Contacts is the domain under visibility (`AUTHZ-10`). A book is the
-- governing resource: its owner is a column of the book, its members are rows
-- of `book_members` (`AUTHZ-11`), and a person is seen by whoever is related
-- to the book that holds it.
CREATE SCHEMA contacts;
--> statement-breakpoint
CREATE TABLE contacts.books (
  id text PRIMARY KEY,
  name text NOT NULL,
  owner_sub text NOT NULL,
  created_at timestamptz DEFAULT now() NOT NULL,
  updated_at timestamptz DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX idx_books_owner_sub ON contacts.books (owner_sub);
--> statement-breakpoint
CREATE TABLE contacts.book_members (
  book_id text NOT NULL REFERENCES contacts.books (id) ON DELETE CASCADE,
  user_sub text NOT NULL,
  created_at timestamptz DEFAULT now() NOT NULL,
  updated_at timestamptz DEFAULT now() NOT NULL,
  PRIMARY KEY (book_id, user_sub)
);
--> statement-breakpoint
CREATE INDEX idx_book_members_user_sub ON contacts.book_members (user_sub);
--> statement-breakpoint
CREATE TABLE contacts.people (
  id text PRIMARY KEY,
  book_id text NOT NULL REFERENCES contacts.books (id) ON DELETE RESTRICT,
  full_name text NOT NULL,
  email text NOT NULL,
  role_title text NOT NULL,
  firm_name text NOT NULL,
  country char(2) NOT NULL,
  city char(5) NOT NULL,
  city_name text NOT NULL,
  created_at timestamptz DEFAULT now() NOT NULL,
  updated_at timestamptz DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX idx_people_book_id ON contacts.people (book_id);
--> statement-breakpoint
CREATE UNIQUE INDEX idx_people_book_id_email ON contacts.people (book_id, email);
--> statement-breakpoint
CREATE FUNCTION contacts.maintain_updated_at() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
  NEW.updated_at = statement_timestamp();
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER trg_books_updated_at BEFORE UPDATE ON contacts.books
  FOR EACH ROW EXECUTE FUNCTION contacts.maintain_updated_at();
--> statement-breakpoint
CREATE TRIGGER trg_book_members_updated_at BEFORE UPDATE ON contacts.book_members
  FOR EACH ROW EXECUTE FUNCTION contacts.maintain_updated_at();
--> statement-breakpoint
CREATE TRIGGER trg_people_updated_at BEFORE UPDATE ON contacts.people
  FOR EACH ROW EXECUTE FUNCTION contacts.maintain_updated_at();
--> statement-breakpoint

-- Row-level security on every visibility-bearing table (`DATA-21`): the second
-- check behind the pipeline's. Each policy reads the effective principal and
-- the bypass flag from the transaction-local settings the pipeline's
-- visibility session writes, and permits a row by a relationship row.
-- The policies reach one another in one direction only, people to
-- book_members to books, so none recurses. Enabled and not forced: the
-- migration owner owns the tables and is never a unit's role.
ALTER TABLE contacts.books ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
-- A book is its owner's. A new book is admitted only under its creator's own
-- `sub`, so no caller opens a book for someone else.
CREATE POLICY books_owner ON contacts.books
  USING (
    owner_sub = current_setting('app.effective_sub', true)
    OR current_setting('app.visibility_bypass', true) = 'on'
  );
--> statement-breakpoint
ALTER TABLE contacts.book_members ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
-- A principal reads its own memberships and those of a book it owns. This is
-- also all the search domain's runtime role sees of the table: the effective
-- principal's rows, which is what its permission check joins.
CREATE POLICY book_members_related ON contacts.book_members FOR SELECT
  USING (
    user_sub = current_setting('app.effective_sub', true)
    OR current_setting('app.visibility_bypass', true) = 'on'
    OR EXISTS (
      SELECT 1 FROM contacts.books b
       WHERE b.id = book_members.book_id AND b.owner_sub = current_setting('app.effective_sub', true)
    )
  );
--> statement-breakpoint
-- A membership is added and removed by the book's owner.
CREATE POLICY book_members_added_by_owner ON contacts.book_members FOR INSERT
  WITH CHECK (
    current_setting('app.visibility_bypass', true) = 'on'
    OR EXISTS (
      SELECT 1 FROM contacts.books b
       WHERE b.id = book_members.book_id AND b.owner_sub = current_setting('app.effective_sub', true)
    )
  );
--> statement-breakpoint
CREATE POLICY book_members_removed_by_owner ON contacts.book_members FOR DELETE
  USING (
    current_setting('app.visibility_bypass', true) = 'on'
    OR EXISTS (
      SELECT 1 FROM contacts.books b
       WHERE b.id = book_members.book_id AND b.owner_sub = current_setting('app.effective_sub', true)
    )
  );
--> statement-breakpoint
ALTER TABLE contacts.people ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY people_related ON contacts.people
  USING (
    current_setting('app.visibility_bypass', true) = 'on'
    OR EXISTS (
      SELECT 1 FROM contacts.books b
       WHERE b.id = people.book_id AND b.owner_sub = current_setting('app.effective_sub', true)
    )
    OR EXISTS (
      SELECT 1 FROM contacts.book_members m
       WHERE m.book_id = people.book_id AND m.user_sub = current_setting('app.effective_sub', true)
    )
  );
--> statement-breakpoint

CREATE SCHEMA clinical;
--> statement-breakpoint
CREATE TABLE clinical.sites (
  id text PRIMARY KEY,
  name text NOT NULL,
  sponsor_name text NOT NULL,
  country char(2) NOT NULL,
  city char(5) NOT NULL,
  city_name text NOT NULL,
  closed_at timestamptz,
  created_at timestamptz DEFAULT now() NOT NULL,
  updated_at timestamptz DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX idx_sites_name_city ON clinical.sites (name, city);
--> statement-breakpoint
CREATE FUNCTION clinical.maintain_updated_at() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
  NEW.updated_at = statement_timestamp();
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER trg_sites_updated_at BEFORE UPDATE ON clinical.sites
  FOR EACH ROW EXECUTE FUNCTION clinical.maintain_updated_at();
