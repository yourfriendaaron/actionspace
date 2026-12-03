/**
 * The search module's pure side: the migration template's parameters, the
 * grants as text, and what `project` refuses before it sends a statement.
 */
import { describe, expect, it } from "vitest";
import type { UnitOfWork } from "@yourfriendaaron/capability";
import {
  createPgSearchProjection,
  MAX_EMBEDDING_WIDTH,
  renderSearchMigration,
  SEARCH_TABLES,
  MAX_INDEXED_EMBEDDING_WIDTH,
  MAX_INDEXED_WIDTH,
  NO_TRANSACTION_MARKER,
  renderVectorIndex,
  renderVectorIndexSwitch,
  searchTableGrants,
  searchTables,
  splitOnBreakpoints,
  splitOnSemicolons,
  VECTOR_INDEX_NAME,
} from "../src/index.js";
import type { SearchProjection } from "../src/index.js";
import { checkMigrations } from "../../conformance/src/migrations.js";
import { readSql } from "../../conformance/src/role-split.js";

describe("renderSearchMigration", () => {
  it("renders the search schema with the embedding width it is given", () => {
    const sql = renderSearchMigration({ embeddingWidth: 1536 });
    expect(sql).toContain("CREATE EXTENSION IF NOT EXISTS vector;");
    expect(sql).toContain("CREATE EXTENSION IF NOT EXISTS pg_trgm;");
    expect(sql).toContain("CREATE TABLE search.search_entries (");
    expect(sql).toContain("CREATE TABLE search.shared_keys (");
    expect(sql).toContain("embedding vector(1536),");
    expect(sql).toContain("to_tsvector('simple'::regconfig, card_text)");
    expect(sql).not.toMatch(/__[A-Z_]+__/);
    expect(sql).toContain("CREATE TABLE search.resource_types (");
    for (const table of ["resource_types", "search_entries", "shared_keys"]) {
      expect(sql).toContain(`ALTER TABLE search.${table} ENABLE ROW LEVEL SECURITY;`);
    }
    expect(sql.match(/CREATE POLICY/g)).toHaveLength(6);
    expect(splitOnBreakpoints(sql)).toHaveLength(28);
    expect(sql).toContain("CREATE VIEW search.search_entries_read AS SELECT * FROM search.search_entries;");
    expect(sql).toContain("CREATE VIEW search.shared_keys_read AS SELECT * FROM search.shared_keys;");
  });

  it("passes the conformance migration check, which holds its foreign key to DATA-10", () => {
    const sql = renderSearchMigration({ embeddingWidth: 1536 });
    expect(checkMigrations([{ file: "0001_search.sql", sql }])).toMatchObject({ ok: true, findings: [] });
    const unindexed = sql.replace(/CREATE INDEX idx_shared_keys_search_entry_id[^;]*;/, "");
    expect(unindexed).not.toBe(sql);
    expect(checkMigrations([{ file: "0001_search.sql", sql: unindexed }]).findings.map((f) => f.kind)).toEqual(["fk_unindexed"]);
    const noOnDelete = sql.replace(" ON DELETE CASCADE", "");
    expect(checkMigrations([{ file: "0001_search.sql", sql: noOnDelete }]).findings.map((f) => f.kind)).toEqual(["on_delete_missing"]);
  });

  it("names the schema and the text search configuration it is given, as searchTables does", () => {
    const sql = renderSearchMigration({ embeddingWidth: 8, schema: "finder", textSearchConfig: "english" });
    expect(sql).toContain("CREATE SCHEMA IF NOT EXISTS finder;");
    expect(sql).toContain(`CREATE TABLE ${searchTables("finder").search_entries} (`);
    expect(sql).toContain(`CREATE TABLE ${searchTables("finder").shared_keys} (`);
    expect(sql).toContain("to_tsvector('english'::regconfig, title)");
    expect(sql).not.toContain("search.");
    expect(searchTables()).toEqual(SEARCH_TABLES);
  });

  it("renders the vector index from the width and the distance: HNSW of the distance's operator class to 2,000 dimensions, none past it", () => {
    const index = (sql: string): string[] => splitOnBreakpoints(sql).filter((statement) => statement.includes("idx_search_entries_embedding"));
    expect(index(renderSearchMigration({ embeddingWidth: 1536 }))).toEqual([
      "CREATE INDEX idx_search_entries_embedding\n  ON search.search_entries USING hnsw (embedding vector_cosine_ops);",
    ]);
    expect(index(renderSearchMigration({ embeddingWidth: 384, distance: "l2", schema: "finder" }))).toEqual([
      "CREATE INDEX idx_search_entries_embedding\n  ON finder.search_entries USING hnsw (embedding vector_l2_ops);",
    ]);
    expect(index(renderSearchMigration({ embeddingWidth: MAX_INDEXED_EMBEDDING_WIDTH, distance: "inner_product" }))).toEqual([
      "CREATE INDEX idx_search_entries_embedding\n  ON search.search_entries USING hnsw (embedding vector_ip_ops);",
    ]);
    // Past the index's ceiling the column is still rendered, with no vector index and a line saying why.
    const wide = renderSearchMigration({ embeddingWidth: 3072 });
    expect(MAX_INDEXED_EMBEDDING_WIDTH).toBe(2000);
    expect(index(wide)).toEqual([]);
    expect(wide).toContain("embedding vector(3072),");
    expect(wide).toContain("-- No vector index: pgvector's HNSW index takes a vector of at most 2000");
    expect(wide).not.toMatch(/USING hnsw/);
    expect(splitOnBreakpoints(wide)).toHaveLength(27);
    expect(() => renderSearchMigration({ embeddingWidth: 8, distance: "hamming" as never })).toThrow(/distance "hamming" is not cosine, l2 or inner_product/);
  });

  it("renders the index kind an app opts into on the same column: half precision to 4,000 dimensions, binary to the column's widest", () => {
    const index = (sql: string): string[] => splitOnBreakpoints(sql).filter((statement) => /CREATE INDEX idx_search_entries_embedding/.test(statement));
    expect(index(renderSearchMigration({ embeddingWidth: 1536, vectorIndex: "half" }))).toEqual([
      "CREATE INDEX idx_search_entries_embedding_half\n  ON search.search_entries USING hnsw ((embedding::halfvec(1536)) halfvec_cosine_ops);",
    ]);
    expect(index(renderSearchMigration({ embeddingWidth: 3072, vectorIndex: "half", distance: "l2", schema: "finder" }))).toEqual([
      "CREATE INDEX idx_search_entries_embedding_half\n  ON finder.search_entries USING hnsw ((embedding::halfvec(3072)) halfvec_l2_ops);",
    ]);
    expect(index(renderSearchMigration({ embeddingWidth: 1536, vectorIndex: "binary", distance: "inner_product" }))).toEqual([
      "CREATE INDEX idx_search_entries_embedding_binary\n  ON search.search_entries USING hnsw ((binary_quantize(embedding)::bit(1536)) bit_hamming_ops);",
    ]);
    // The column stays full precision whatever the index holds.
    for (const vectorIndex of ["half", "binary"] as const) {
      expect(renderSearchMigration({ embeddingWidth: 1536, vectorIndex })).toContain("embedding vector(1536),");
    }
    expect(MAX_INDEXED_WIDTH).toEqual({ full: 2000, half: 4000, binary: MAX_EMBEDDING_WIDTH });
    const wide = renderSearchMigration({ embeddingWidth: 4001, vectorIndex: "half" });
    expect(index(wide)).toEqual([]);
    expect(wide).toContain("-- No vector index: pgvector's HNSW index takes a half-precision vector of at most 4000");
    expect(index(renderSearchMigration({ embeddingWidth: MAX_EMBEDDING_WIDTH, vectorIndex: "binary" }))).toHaveLength(1);
    // The default is the full-precision index, and the one statement a migration that changes kind renders.
    expect(renderSearchMigration({ embeddingWidth: 1536, vectorIndex: "full" })).toBe(renderSearchMigration({ embeddingWidth: 1536 }));
    expect(renderVectorIndex({ embeddingWidth: 1536, vectorIndex: "half" })).toBe(index(renderSearchMigration({ embeddingWidth: 1536, vectorIndex: "half" }))[0]);
    expect(renderVectorIndex({ embeddingWidth: 3072 })).toBeUndefined();
    expect(VECTOR_INDEX_NAME).toEqual({
      full: "idx_search_entries_embedding",
      half: "idx_search_entries_embedding_half",
      binary: "idx_search_entries_embedding_binary",
    });
    expect(() => renderSearchMigration({ embeddingWidth: 8, vectorIndex: "quarter" as never })).toThrow(/vector index "quarter" is not full, half or binary/);
  });

  it("renders the switch of an app with entries to another kind as two no-transaction files: the concurrent build, then the concurrent drop", () => {
    const { build, drop } = renderVectorIndexSwitch({ embeddingWidth: 1536, vectorIndex: "binary", replacing: "half", schema: "finder" });
    for (const file of [build, drop]) expect(file.split("\n")[0]).toBe(NO_TRANSACTION_MARKER);
    // One statement each, safe to run again and holding no semicolon of its own, as the runner splits a file.
    expect(splitOnSemicolons(build)).toEqual([
      expect.stringMatching(
        /CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_search_entries_embedding_binary\n {2}ON finder\.search_entries USING hnsw \(\(public\.binary_quantize\(embedding\)::bit\(1536\)\) public\.bit_hamming_ops\)$/,
      ),
    ]);
    expect(splitOnSemicolons(drop)).toEqual([expect.stringMatching(/DROP INDEX CONCURRENTLY IF EXISTS finder\.idx_search_entries_embedding_half$/)]);
    expect(renderVectorIndexSwitch({ embeddingWidth: 1536, vectorIndex: "half", replacing: "full" }).build).toContain(
      "IF NOT EXISTS idx_search_entries_embedding_half\n  ON search.search_entries USING hnsw ((embedding::public.halfvec(1536)) public.halfvec_cosine_ops);",
    );
    // pgvector's names are in the schema the extension is installed in, so the build resolves under any search_path.
    expect(renderVectorIndexSwitch({ embeddingWidth: 8, vectorIndex: "full", replacing: "half", distance: "l2", vectorSchema: "extensions" }).build).toContain(
      "IF NOT EXISTS idx_search_entries_embedding\n  ON search.search_entries USING hnsw (embedding extensions.vector_l2_ops);",
    );
    expect(() => renderVectorIndexSwitch({ embeddingWidth: 8, vectorIndex: "half", replacing: "full", vectorSchema: "public; DROP SCHEMA x" })).toThrow(
      /lowercase identifier/,
    );
    // The first install keeps its plain build, on a table that is empty.
    expect(renderSearchMigration({ embeddingWidth: 1536 })).not.toMatch(/CONCURRENTLY|no-transaction/);
    // A width past the new kind's widest is refused, never rendered as an empty file; one kind cannot replace itself.
    expect(() => renderVectorIndexSwitch({ embeddingWidth: 3000, vectorIndex: "full", replacing: "half" })).toThrow(
      /a full precision vector index takes at most 2000 dimensions, and the embedding has 3000/,
    );
    expect(() => renderVectorIndexSwitch({ embeddingWidth: 4001, vectorIndex: "half", replacing: "binary" })).toThrow(/at most 4000 dimensions/);
    expect(() => renderVectorIndexSwitch({ embeddingWidth: 1536, vectorIndex: "half", replacing: "half" })).toThrow(/already "half"/);
    expect(() => renderVectorIndexSwitch({ embeddingWidth: 1536, replacing: "eighth" as never })).toThrow(/vector index "eighth"/);
    expect(() => renderVectorIndexSwitch({ embeddingWidth: 1536, vectorIndex: "half", replacing: "full", schema: "s; DROP SCHEMA x" })).toThrow(
      /lowercase identifier/,
    );
  });

  it("indexes what the embedding fill reads, admits the fill's update by its column grant, and empties an embedding whose card text changes", () => {
    const sql = renderSearchMigration({ embeddingWidth: 8 });
    expect(sql).toContain("CREATE INDEX idx_search_entries_model_id\n  ON search.search_entries (model_id, resource_type);");
    expect(sql).toContain(
      "CREATE POLICY search_entries_fill ON search.search_entries\n  FOR UPDATE\n" +
        "  USING (has_column_privilege(current_user, 'search.search_entries'::regclass, 'embedding', 'UPDATE'))\n" +
        "  WITH CHECK (has_column_privilege(current_user, 'search.search_entries'::regclass, 'embedding', 'UPDATE'));",
    );
    expect(sql).toContain("IF NEW.card_text IS DISTINCT FROM OLD.card_text THEN");
  });

  it("refuses a width that is no vector width and a name it would have to interpolate blindly", () => {
    for (const embeddingWidth of [0, -1, 1.5, Number.NaN, MAX_EMBEDDING_WIDTH + 1, "8; DROP TABLE t" as unknown as number]) {
      expect(() => renderSearchMigration({ embeddingWidth })).toThrow(/embedding width/);
    }
    expect(() => renderSearchMigration({ embeddingWidth: 8, schema: "search; DROP SCHEMA crm" })).toThrow(/lowercase identifier/);
    expect(() => renderSearchMigration({ embeddingWidth: 8, textSearchConfig: "simple'::regconfig" })).toThrow(/lowercase identifier/);
    expect(() => searchTables("Search")).toThrow(/lowercase identifier/);
  });
});

describe("searchTableGrants", () => {
  const contacts = { role: "contacts_runtime", resource_types: ["contacts.person", "contacts.firm"] };

  it("gives the search role the embedding fill's two columns only where the app binds an embedder", () => {
    const roles = { search: "search_runtime", domains: [contacts] };
    const writes = (grants: string[]): string[] => grants.filter((grant) => /\b(UPDATE|INSERT|DELETE)\b/.test(grant) && grant.endsWith(" TO search_runtime"));
    expect(writes(searchTableGrants(roles))).toEqual([]);
    const bound = searchTableGrants({ ...roles, embeddings: {} });
    expect(writes(bound)).toEqual(["GRANT UPDATE (embedding, model_id) ON TABLE search.search_entries TO search_runtime"]);
    // Nothing else changes: every other statement is the one rendered with no embedder, in the same order.
    expect(bound.filter((grant) => !grant.includes("(embedding, model_id)"))).toEqual(searchTableGrants(roles));
    // No domain role is granted either column, with or without an embedder.
    expect(bound.filter((grant) => grant.endsWith(" TO contacts_runtime") && /\b(embedding|model_id)\b/.test(grant))).toEqual([]);
    // The vector type's schema is granted once, where no grant above already names it.
    const usage = (grants: string[], schema: string): string[] => grants.filter((grant) => grant === `GRANT USAGE ON SCHEMA ${schema} TO search_runtime`);
    expect(usage(bound, "public")).toHaveLength(1);
    const elsewhere = searchTableGrants({ ...roles, embeddings: { vectorSchema: "extensions" } });
    expect(usage(elsewhere, "extensions")).toHaveLength(1);
    expect(usage(elsewhere, "public")).toHaveLength(1);
    expect(usage(searchTableGrants({ ...roles, trigramSchema: "extensions", embeddings: { vectorSchema: "extensions" } }), "extensions")).toHaveLength(1);
    expect(() => searchTableGrants({ ...roles, embeddings: { vectorSchema: "public; DROP SCHEMA crm" } })).toThrow(/lowercase identifier/);
  });

  it("gives the migration owner USAGE on the vector type's schema alone, where the index switch names pgvector's names", () => {
    const roles = { search: "search_runtime", domains: [contacts] };
    const toOwner = (grants: string[]): string[] => grants.filter((grant) => grant.endsWith(" TO migration_owner"));
    expect(toOwner(searchTableGrants({ ...roles, owner: "migration_owner" }))).toEqual(["GRANT USAGE ON SCHEMA public TO migration_owner"]);
    expect(toOwner(searchTableGrants({ ...roles, owner: "migration_owner", embeddings: { vectorSchema: "extensions" } }))).toEqual([
      "GRANT USAGE ON SCHEMA extensions TO migration_owner",
    ]);
    // The owner owns the search schema already; nothing else changes with it named.
    expect(toOwner(searchTableGrants({ ...roles, owner: "migration_owner", embeddings: { vectorSchema: "search" } }))).toEqual([]);
    expect(searchTableGrants({ ...roles, owner: "migration_owner" }).filter((grant) => !grant.endsWith(" TO migration_owner"))).toEqual(
      searchTableGrants(roles),
    );
    expect(() => searchTableGrants({ ...roles, owner: "search_runtime" })).toThrow(/distinct/);
    expect(() => searchTableGrants({ ...roles, owner: "owner; DROP SCHEMA crm" })).toThrow(/lowercase identifier/);
  });

  it("renders the grants by column where a column narrows them, then the owner of each resource type", () => {
    expect(searchTableGrants({ search: "search_runtime", domains: [contacts] })).toEqual([
      "GRANT USAGE ON SCHEMA search TO search_runtime",
      "GRANT USAGE ON SCHEMA search TO contacts_runtime",
      "GRANT USAGE ON SCHEMA public TO search_runtime",
      "GRANT SELECT ON TABLE search.resource_types TO search_runtime",
      "GRANT SELECT (resource_type, owner_role) ON TABLE search.resource_types TO contacts_runtime",
      "GRANT SELECT ON TABLE search.search_entries TO search_runtime",
      "GRANT SELECT ON TABLE search.shared_keys TO search_runtime",
      "GRANT SELECT ON TABLE search.search_entries_read TO search_runtime",
      "GRANT SELECT ON TABLE search.shared_keys_read TO search_runtime",
      "GRANT SELECT (id, resource_type, row_id, chunk) ON TABLE search.search_entries TO contacts_runtime",
      "GRANT INSERT (resource_type, row_id, chunk, governing_resource_type, governing_resource_id, data_class, title, card_text, render_data, deep_link, source_updated_at) ON TABLE search.search_entries TO contacts_runtime",
      "GRANT UPDATE (governing_resource_type, governing_resource_id, data_class, title, card_text, render_data, deep_link, source_updated_at, deleted_at) ON TABLE search.search_entries TO contacts_runtime",
      "GRANT DELETE ON TABLE search.search_entries TO contacts_runtime",
      "GRANT SELECT (search_entry_id) ON TABLE search.shared_keys TO contacts_runtime",
      "GRANT INSERT, DELETE ON TABLE search.shared_keys TO contacts_runtime",
      "DELETE FROM search.resource_types WHERE resource_type NOT IN ('contacts.person', 'contacts.firm')",
      "INSERT INTO search.resource_types (resource_type, owner_role) VALUES ('contacts.person', 'contacts_runtime') ON CONFLICT (resource_type) DO UPDATE SET owner_role = EXCLUDED.owner_role",
      "INSERT INTO search.resource_types (resource_type, owner_role) VALUES ('contacts.firm', 'contacts_runtime') ON CONFLICT (resource_type) DO UPDATE SET owner_role = EXCLUDED.owner_role",
    ]);
  });

  it("grants on the tables of another schema, to every domain, and empties the owner table when no type is named", () => {
    const grants = searchTableGrants(
      { search: "s", domains: [{ role: "a", resource_types: [] }, { role: "b", resource_types: [] }] },
      searchTables("finder"),
    );
    expect(grants.filter((grant) => grant.startsWith("GRANT USAGE"))).toEqual([
      "GRANT USAGE ON SCHEMA finder TO s",
      "GRANT USAGE ON SCHEMA finder TO a",
      "GRANT USAGE ON SCHEMA finder TO b",
      "GRANT USAGE ON SCHEMA public TO s",
    ]);
    expect(grants.filter((grant) => grant.endsWith(" TO b"))).toHaveLength(8);
    expect(grants.at(-1)).toBe("DELETE FROM finder.resource_types");
    expect(grants.every((grant) => !grant.includes("search."))).toBe(true);
  });

  it("gives the search role, and no domain role, USAGE on the schema pg_trgm is installed in, once", () => {
    const roles = { search: "search_runtime", domains: [contacts] };
    const usage = (grants: string[], schema: string) => grants.filter((grant) => grant.startsWith(`GRANT USAGE ON SCHEMA ${schema} `));
    expect(usage(searchTableGrants(roles), "public")).toEqual(["GRANT USAGE ON SCHEMA public TO search_runtime"]);
    const elsewhere = searchTableGrants({ ...roles, trigramSchema: "extensions" });
    expect(usage(elsewhere, "extensions")).toEqual(["GRANT USAGE ON SCHEMA extensions TO search_runtime"]);
    expect(usage(elsewhere, "public")).toEqual([]);
    // Where the extension shares the search schema, or a relationship table's, the role already holds it.
    expect(usage(searchTableGrants({ ...roles, trigramSchema: "search" }), "search")).toEqual([
      "GRANT USAGE ON SCHEMA search TO search_runtime",
      "GRANT USAGE ON SCHEMA search TO contacts_runtime",
    ]);
    const related = { table: "contacts.firm_members", resource_column: "firm_id", subject_column: "user_sub" };
    expect(usage(searchTableGrants({ ...roles, relationships: [related], trigramSchema: "contacts" }), "contacts")).toEqual([
      "GRANT USAGE ON SCHEMA contacts TO search_runtime",
    ]);
    expect(() => searchTableGrants({ ...roles, trigramSchema: "public; DROP SCHEMA crm" })).toThrow(/lowercase identifier/);
  });

  it("is a role split the conformance reader decides in full, beside a migration whose policies it reads", () => {
    const grants = searchTableGrants({ search: "search_runtime", domains: [contacts] });
    const model = readSql([
      { file: "0001_search.sql", sql: renderSearchMigration({ embeddingWidth: 8 }) },
      { file: "role-split.sql", sql: grants.map((statement) => `${statement};\n`).join("") },
    ]);
    expect(model.undecided).toEqual([]);
    expect(grants.every((statement) => !statement.includes(";"))).toBe(true);
  });

  it("refuses a name it would have to interpolate blindly, a role used twice and a resource type with two owners", () => {
    const domains = (role: string, ...resource_types: string[]) => [{ role, resource_types }];
    expect(() => searchTableGrants({ search: "s", domains: domains('x"; DROP TABLE t; --') })).toThrow(/lowercase identifier/);
    expect(() => searchTableGrants({ search: "s", domains: [...domains("a"), ...domains("s")] })).toThrow(/distinct/);
    expect(() => searchTableGrants({ search: "s", domains: [] }, { ...SEARCH_TABLES, shared_keys: "shared_keys" })).toThrow(/schema-qualified/);
    for (const type of ["contacts.person'; DELETE FROM x; --", "person", "Contacts.Person", "contacts.", ""]) {
      expect(() => searchTableGrants({ search: "s", domains: domains("a", type) })).toThrow(/resource type/);
    }
    expect(() =>
      searchTableGrants({ search: "s", domains: [...domains("a", "contacts.person"), ...domains("b", "contacts.person")] }),
    ).toThrow(/one owning role/);
  });
});

describe("project", () => {
  const sent: string[] = [];
  const search = createPgSearchProjection({
    handleOf: () => ({
      query: async (text) => {
        sent.push(text);
        return { rows: [] };
      },
    }),
  });
  const unit = {} as UnitOfWork;
  const entry: SearchProjection = {
    resource_type: "contacts.person",
    row_id: "p-1",
    data_class: "internal",
    title: "Ada Lovelace",
    card_text: "Ada Lovelace, London",
    deep_link: "/contacts/people/p-1",
    source_updated_at: new Date("2026-02-01T00:00:00Z"),
  };

  it("refuses an entry it cannot store before it sends a statement", async () => {
    const refused: [Partial<SearchProjection>, RegExp][] = [
      [{ row_id: "" }, /row_id/],
      [{ resource_type: "" }, /resource_type/],
      [{ data_class: "secret" as SearchProjection["data_class"] }, /data class/],
      [{ title: "" }, /title/],
      [{ card_text: "" }, /card_text/],
      [{ deep_link: "" }, /deep_link/],
      [{ chunks: ["one", ""] }, /chunk 1/],
      [{ governing_resource: { type: "contacts.firm", id: "" } }, /governing resource id/],
      [{ shared_keys: [{ key_kind: "Email", normalised_value: "a@b.example" }] }, /key kind/],
      [{ shared_keys: [{ key_kind: "email", normalised_value: "" }] }, /shared key "email" value/],
    ];
    for (const [over, message] of refused) {
      await expect(search.project(unit, { ...entry, ...over })).rejects.toThrow(message);
    }
    await expect(search.markDeleted(unit, { resource_type: "contacts.person", row_id: "" })).rejects.toThrow(/row_id/);
    await expect(search.remove(unit, { resource_type: "", row_id: "p-1" })).rejects.toThrow(/resource_type/);
    expect(sent).toEqual([]);
  });

  it("refuses table names it would have to interpolate blindly", () => {
    expect(() =>
      createPgSearchProjection({ handleOf: () => ({ query: async () => ({ rows: [] }) }), tables: { ...SEARCH_TABLES, search_entries: "search.entries; --" } }),
    ).toThrow(/schema-qualified/);
  });
});
