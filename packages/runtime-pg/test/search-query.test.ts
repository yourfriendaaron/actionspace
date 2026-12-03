/**
 * The search read path's pure side: what it refuses before it sends a
 * statement, what it never sends a statement for, that every value it is
 * given is bound, and the relationship grants as text.
 */
import { describe, expect, it } from "vitest";
import { Registry, defineSearch, searchResourceType } from "@yourfriendaaron/capability";
import type { KeywordScorer, SearchPort, SearchProjectionPort, UnitOfWork } from "@yourfriendaaron/capability";
import { createPgSearch, createPgSearchProjection, keywordLeg, pgHandleOf, SEARCH_TABLES, searchTableGrants } from "../src/index.js";
import type { SearchCaller, SearchInput, SearchReadableType, SearchRelationship, SearchSubjectType } from "../src/index.js";
import { prefixQueryText, SCORED_CANDIDATE_CUT } from "../src/search-query.js";

const MEMBERS: SearchRelationship = { table: "contacts.firm_members", resource_column: "firm_id", subject_column: "user_sub" };
const PERSON: SearchReadableType = {
  resource_type: "contacts.person",
  visibility: { resource: "contacts.firm", relationships: [MEMBERS] },
};
const SITE: SearchReadableType = { resource_type: "clinical.site" };

const sent: { text: string; values: readonly unknown[] }[] = [];
const search = createPgSearch({
  handleOf: () => ({
    query: async (text, values) => {
      sent.push({ text, values: values ?? [] });
      return { rows: [] };
    },
  }),
});
const unit = {} as UnitOfWork;
const caller = (over: Partial<SearchCaller> = {}): SearchCaller => ({
  effective_sub: "u-1",
  bypass: false,
  readable: [PERSON, SITE],
  ...over,
});

describe("search", () => {
  it("refuses what it cannot run before it sends a statement", async () => {
    const refused: [SearchInput, SearchCaller, RegExp][] = [
      [{ text: 7 as unknown as string }, caller(), /text must be a string/],
      [{ text: "a", page: 0 }, caller(), /page "0"/],
      [{ text: "a", page: 1.5 }, caller(), /page "1.5"/],
      [{ text: "a", page_size: 0 }, caller(), /page_size "0"/],
      [{ text: "a", page_size: 201 }, caller(), /page_size "201"/],
      [{ text: "a", resource_types: [""] }, caller(), /resource type/],
      [{ text: "a", shared_keys: [{ key_kind: "Email", normalised_value: "a@b.example" }] }, caller(), /key kind/],
      [{ text: "a" }, caller({ effective_sub: "" }), /effective principal/],
      [{ text: "a" }, caller({ bypass: "on" as unknown as boolean }), /bypass must be a boolean/],
      [{ text: "a" }, caller({ readable: [SITE, SITE] }), /named twice/],
    ];
    const names: [Partial<SearchRelationship>, RegExp][] = [
      [{ table: "firm_members" }, /schema-qualified/],
      [{ table: "contacts.firm_members; DROP TABLE x" }, /schema-qualified/],
      [{ resource_column: "firm_id) OR true --" }, /resource column/],
      [{ subject_column: "User_Sub" }, /subject column/],
      [{ where: { "relation = 'x' OR true": ["member"] } }, /filter column/],
      [{ where: { relation: [] } }, /at least one string value/],
      [{ revoked_column: "ended at" }, /revoked column/],
      [{ subject_type: "uuid; --" as SearchSubjectType }, /subject type/],
    ];
    for (const [over, message] of names) {
      const type = { ...PERSON, visibility: { resource: "contacts.firm", relationships: [{ ...MEMBERS, ...over }] } };
      refused.push([{ text: "a" }, caller({ readable: [type] }), message]);
    }
    for (const [input, who, message] of refused) {
      await expect(search.search(unit, input, who)).rejects.toThrow(message);
    }
    expect(sent).toEqual([]);
  });

  it("refuses a table, a configuration and a half-life it would have to interpolate blindly", () => {
    const handleOf = () => ({ query: async () => ({ rows: [] }) });
    expect(() => createPgSearch({ handleOf, tables: { ...SEARCH_TABLES, shared_keys_read: "shared_keys_read; --" } })).toThrow(/schema-qualified/);
    expect(() => createPgSearch({ handleOf, recencyHalfLifeDays: 0 })).toThrow(/half-life/);
    expect(() => keywordLeg({ textSearchConfig: "simple'::regconfig" })).toThrow(/lowercase identifier/);
    expect(() => keywordLeg({ trigramSchema: "public.x" })).toThrow(/lowercase identifier/);
  });

  it("refuses a scoring leg's strong matches that are not a list of expressions, before it sends a statement", async () => {
    const before = sent.length;
    for (const strong of ["e.title = 'x'", [""], [7]]) {
      const leg = { name: "odd", reasons: ["odd"], rank: () => ({ match: "true", score: "1", reason: "'odd'", strong }) } as unknown as KeywordScorer;
      const odd = createPgSearch({ handleOf: () => ({ query: async () => ({ rows: [] }) }), legs: [leg] });
      await expect(odd.search(unit, { text: "a" }, caller())).rejects.toThrow(/strong matches/);
    }
    expect(sent.length).toBe(before);
  });

  it("sends no statement for a caller who reads nothing asked for, or a call that names nothing to match", async () => {
    const nothing = { items: [], page: 1, page_size: 10, more: false };
    expect(await search.search(unit, { text: "ada" }, caller({ readable: [] }))).toEqual(nothing);
    expect(await search.search(unit, { text: "ada", resource_types: ["billing.invoice"] }, caller())).toEqual(nothing);
    expect(await search.search(unit, { text: "  " }, caller())).toEqual(nothing);
    // Text with no letter or digit holds no word and no trigram: an index read for it would read every entry.
    expect(await search.search(unit, { text: "!!! %%% ___" }, caller())).toEqual(nothing);
    const unrelated = { ...PERSON, visibility: { resource: "contacts.firm", relationships: [] } };
    expect(await search.search(unit, { text: "ada" }, caller({ readable: [unrelated] }))).toEqual(nothing);
    // A sub that cannot be the subject column's type has no row to ask for.
    const typed = (subject_type: SearchSubjectType) => ({
      ...PERSON,
      visibility: { resource: "contacts.firm", relationships: [{ ...MEMBERS, subject_type }] },
    });
    expect(await search.search(unit, { text: "ada" }, caller({ effective_sub: "svc:reporter", readable: [typed("uuid")] }))).toEqual(nothing);
    expect(await search.search(unit, { text: "ada" }, caller({ effective_sub: "12x", readable: [typed("bigint")] }))).toEqual(nothing);
    expect(sent).toEqual([]);
  });

  it("compares the sub as the subject column's declared type", async () => {
    const typed = (subject_type: SearchSubjectType) => ({
      ...PERSON,
      visibility: { resource: "contacts.firm", relationships: [{ ...MEMBERS, subject_type }] },
    });
    const before = sent.length;
    await search.search(unit, { text: "ada" }, caller({ effective_sub: "0b8f6f3e-6c1d-4b53-9a52-2f1c8f0f7a11", readable: [typed("uuid")] }));
    await search.search(unit, { text: "ada" }, caller({ effective_sub: "42", readable: [typed("bigint")] }));
    await search.search(unit, { text: "ada" }, caller({ effective_sub: "svc:reporter", readable: [PERSON] }));
    expect(sent.slice(before).map((statement) => /r\.user_sub = \$\d+::(\w+)/.exec(statement.text)?.[1])).toEqual(["uuid", "bigint", "text"]);
    sent.length = before;
  });

  it("binds every value it is given and interpolates none", async () => {
    const hostile = "x'; DROP TABLE search.search_entries; --";
    const page = await search.search(
      unit,
      {
        text: hostile,
        resource_types: ["contacts.person", "clinical.site"],
        shared_keys: [{ key_kind: "email", normalised_value: hostile }],
        page: 3,
        page_size: 20,
      },
      caller({ effective_sub: hostile }),
    );
    expect(page).toEqual({ items: [], page: 3, page_size: 20, more: false });
    expect(sent).toHaveLength(1);
    const statement = sent[0];
    expect(statement?.text).not.toContain("DROP TABLE");
    expect(statement?.text).not.toContain("contacts.person");
    expect(statement?.values).toEqual(
      expect.arrayContaining([hostile, "contacts.person", "contacts.firm", ["clinical.site"], ["email"], [hostile], 40, 21]),
    );
    // The permission stands in every read of the search table but two: the one that fetches the placed rows by id,
    // and the one that reads a placed record's own entries for the keys hung off them.
    const reads = statement?.text.match(/FROM search\.search_entries_read e WHERE e\.deleted_at IS NULL AND/g) ?? [];
    expect(reads).toHaveLength(8);
    expect(statement?.text.match(/search\.search_entries_read/g)).toHaveLength(10);
    // The keyword leg's reads, per branch its newest matches and the newest of each kind of title match: the
    // permission, the order and the limit in one SELECT, so the limit counts permitted entries alone.
    const cuts =
      statement?.text.match(
        new RegExp(
          `FROM search\\.search_entries_read e WHERE e\\.deleted_at IS NULL AND [^\\n]*? AND (?:e\\.resource_type = \\(\\$\\d+::text\\[\\]\\)\\[1\\]|e\\.resource_type = \\$\\d+::text AND e\\.governing_resource_type = \\$\\d+::text AND e\\.governing_resource_id IN \\([^\\n]*\\)) ORDER BY e\\.source_updated_at DESC, e\\.id DESC LIMIT ${SCORED_CANDIDATE_CUT}\\) e`,
          "g",
        ),
      ) ?? [];
    expect(cuts).toHaveLength(6);
    expect(statement?.text).toMatch(/WHERE x\.resource_type = placed\.resource_type AND x\.row_id = placed\.row_id/);
    // Neither table is read but through its view.
    expect(statement?.text).not.toMatch(/search\.(?:search_entries|shared_keys)(?!_read)/);
    // Shared keys are read inside such a read, once for each of the two branches of the permission, and once more
    // for the keys of a placed record.
    expect(statement?.text.match(/search\.shared_keys_read/g)).toHaveLength(3);
  });
});

describe("typing-ahead", () => {
  it("writes the last word typed as the start of a word and the others whole, each a quoted operand", () => {
    expect(prefixQueryText("ver")).toBe("'ver':*");
    expect(prefixQueryText("Verrowmere Cap")).toBe("'Verrowmere' & 'Cap':*");
    expect(prefixQueryText("  cold-chain\tcar  ")).toBe("'cold-chain' & 'car':*");
    // Nothing typed is an operator: quotes and backslashes are doubled inside the operand.
    expect(prefixQueryText("o'brien")).toBe("'o''brien':*");
    expect(prefixQueryText("a\\b c'")).toBe("'a\\\\b' & 'c''':*");
    expect(prefixQueryText("ada:* | !(x) <-> y&z")).toBe("'ada:*' & '!(x)' & 'y&z':*");
    // A word holding no letter and no digit gives no lexeme, so it is no operand.
    expect(prefixQueryText("ada - '")).toBe("'ada':*");
    expect(prefixQueryText("' & | ! :* ()")).toBeUndefined();
    expect(prefixQueryText("")).toBeUndefined();
  });

  it("matches by a bound prefix query in place of the whole-word one, under the same permission reads", async () => {
    sent.length = 0;
    const hostile = "ada'); DROP TABLE search.search_entries; -- lov";
    await search.search(unit, { text: hostile, typing_ahead: true }, caller());
    await search.search(unit, { text: hostile }, caller());
    expect(sent).toHaveLength(2);
    const [typing, whole] = sent;
    expect(typing?.text).toContain("to_tsquery('simple'::regconfig, $");
    expect(typing?.text).not.toContain("websearch_to_tsquery");
    expect(typing?.text).not.toContain("DROP TABLE");
    expect(typing?.values).toEqual(expect.arrayContaining([hostile, "'ada'');' & 'DROP' & 'TABLE' & 'search.search_entries;' & 'lov':*"]));
    expect(typing?.text).toContain("OPERATOR(public.%)");
    expect(whole?.text).toContain("websearch_to_tsquery('simple'::regconfig, $");
    // Nothing else differs: the same reads of the search table, each with the permission, and the same ceiling.
    const shape = (text: string | undefined): string =>
      (text ?? "").replace(/(?:websearch_)?to_tsquery\('simple'::regconfig, \$\d+::text\)/g, "QUERY").replace(/\$\d+/g, "$n");
    expect(shape(typing?.text)).toBe(shape(whole?.text));
    expect(shape(typing?.text)).toContain("QUERY");
    sent.length = 0;
  });

  it("matches text of number signs or digits past ASCII by its words alone, with no trigram operand, which would read every entry", async () => {
    for (const text of ["²", "①②③", "٣٤٥"]) {
      sent.length = 0;
      await search.search(unit, { text }, caller());
      expect(sent[0]?.text, text).toContain("websearch_to_tsquery");
      expect(sent[0]?.text, text).not.toMatch(/OPERATOR\([a-z_]+\.<?%\)|similarity\(|ILIKE/);
    }
    sent.length = 0;
    await search.search(unit, { text: "①②", typing_ahead: true }, caller());
    expect(sent[0]?.text).not.toMatch(/OPERATOR\([a-z_]+\.<?%\)|similarity\(|ILIKE/);
    sent.length = 0;
  });

  it("binds a title pattern only for text holding three letters or digits in a row, which the trigram index can read", async () => {
    const patterns = async (text: string): Promise<unknown[]> => {
      sent.length = 0;
      await search.search(unit, { text }, caller());
      return (sent[0]?.values ?? []).filter((value) => typeof value === "string" && value.includes("%"));
    };
    expect(await patterns("a!! b?")).toEqual([]);
    expect(await patterns("ab")).toEqual([]);
    expect(await patterns("x①②")).toEqual([]);
    expect(await patterns("٣٤٥")).toEqual([]);
    expect(await patterns("abc")).toEqual(["%abc%", "abc%", "% abc%"]);
    expect(await patterns("ab cde")).toEqual(["%ab cde%", "ab cde%", "% ab cde%"]);
  });

  it("sends no statement for a fragment that holds no word, and refuses a mode that is no boolean", async () => {
    sent.length = 0;
    expect(await search.search(unit, { text: " -- ' ", typing_ahead: true }, caller())).toEqual({ items: [], page: 1, page_size: 10, more: false });
    await expect(search.search(unit, { text: "ada", typing_ahead: "yes" as unknown as boolean }, caller())).rejects.toThrow(/typing_ahead must be a boolean/);
    expect(sent).toEqual([]);
  });
});

describe("searchTableGrants with relationships", () => {
  it("grants the search role the relationship columns and nothing wider", () => {
    const owner: SearchRelationship = { table: "contacts.firms", resource_column: "id", subject_column: "owner_sub" };
    const viewers: SearchRelationship = {
      table: "crm.relationships",
      resource_column: "resource_id",
      subject_column: "subject_sub",
      where: { relation: ["viewer"] },
      revoked_column: "ended_at",
    };
    const editors: SearchRelationship = { ...viewers, where: { relation: ["editor"], resource_type: ["crm.deal"] } };
    const grants = searchTableGrants({
      search: "search_runtime",
      domains: [{ role: "contacts_runtime", resource_types: ["contacts.person"] }],
      relationships: [MEMBERS, owner, viewers, editors],
    });
    const outside = grants.filter((grant) => /\b(?:contacts|crm)\b/.test(grant) && !grant.includes("resource_types"));
    expect(outside).toEqual([
      "GRANT USAGE ON SCHEMA contacts TO search_runtime",
      "GRANT USAGE ON SCHEMA crm TO search_runtime",
      "GRANT SELECT (firm_id, user_sub) ON TABLE contacts.firm_members TO search_runtime",
      "GRANT SELECT (id, owner_sub) ON TABLE contacts.firms TO search_runtime",
      "GRANT SELECT (resource_id, subject_sub, relation, ended_at, resource_type) ON TABLE crm.relationships TO search_runtime",
    ]);
    expect(() =>
      searchTableGrants({ search: "s", domains: [], relationships: [{ ...MEMBERS, table: "firm_members" }] }),
    ).toThrow(/schema-qualified/);
  });
});

describe("the capability package's search ports", () => {
  it("are bound by this package: the keyword leg is the keyword scorer, and the query and the projection are the ports", () => {
    const scorer: KeywordScorer = keywordLeg();
    const port: SearchPort = createPgSearch({ handleOf: pgHandleOf, legs: [scorer] });
    const projection: SearchProjectionPort = createPgSearchProjection({ handleOf: pgHandleOf });
    expect(port.legs).toEqual([scorer]);
    expect(typeof projection.project).toBe("function");

    const capability = defineSearch({
      registry: new Registry(),
      search: port,
      resource_types: [
        searchResourceType<{ id: string; name: string }>({
          resource_type: "contacts.person",
          read_scope: "desk:person.read",
          data_class: "internal",
          row_id: (record) => record.id,
          updated_at: () => new Date(0),
          card: (record) => ({ title: record.name, card_text: record.name }),
          deep_link: (record) => `/people/${record.id}`,
        }),
      ],
    });
    expect(capability.side_effects).toEqual(["read"]);
    expect(capability.search?.ranking_legs).toEqual([{ name: "keyword", reasons: ["keyword", "trigram"] }]);
  });
});
