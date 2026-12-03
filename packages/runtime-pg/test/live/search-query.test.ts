/**
 * The search read path on a real server, as the search domain's runtime role
 * under `searchTableGrants`: the order, the permission inside the statement
 * against live relationship rows, the candidate ceiling after it, and what the
 * role can read of another domain.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestContext } from "vitest";
import type { UnitHandle, UnitOfWork } from "@yourfriendaaron/capability";
import {
  applyMigrations,
  assertIdentifier,
  createPgDomainHandles,
  createPgSearch,
  createPgSearchProjection,
  createPgVisibilitySession,
  forwardGroup,
  keywordLeg,
  pgHandleOf,
  renderSearchMigration,
  SEARCH_CANDIDATE_CEILING,
  searchTableGrants,
} from "../../src/index.js";
import type {
  PgSearch,
  Queryable,
  RankingLeg,
  SearchCaller,
  SearchInput,
  SearchPage,
  SearchProjection,
  SearchReadableType,
  SearchRelationship,
} from "../../src/index.js";
import { SCORED_CANDIDATE_CUT } from "../../src/search-query.js";
import type { IsolatedDatabase } from "../../src/test-support/index.js";
import { canManageRoles, createPooledDb, NEEDS_SUPERUSER, queryAs } from "./support.js";

const suffix = randomBytes(4).toString("hex");
const ROLES = {
  contacts: `query_contacts_${suffix}`,
  clinical: `query_clinical_${suffix}`,
  search: `query_search_${suffix}`,
};
/**
 * `contacts.firms` is the visibility-bearing table (`DATA-21`): its policy
 * reads the settings the pipeline's visibility session writes, and binds the
 * search role's read of the owner column like any other.
 */
const DOMAIN_DDL = [
  "CREATE SCHEMA contacts",
  "CREATE TABLE contacts.firms (id text PRIMARY KEY, name text NOT NULL, owner_sub text NOT NULL, notes text)",
  "CREATE INDEX idx_firms_owner_sub ON contacts.firms (owner_sub)",
  "ALTER TABLE contacts.firms ENABLE ROW LEVEL SECURITY",
  `CREATE POLICY firms_visible ON contacts.firms
     USING (owner_sub = current_setting('app.effective_sub', true) OR current_setting('app.visibility_bypass', true) = 'on')`,
  `CREATE TABLE contacts.firm_members (
     firm_id text NOT NULL REFERENCES contacts.firms (id) ON DELETE CASCADE,
     user_sub text NOT NULL,
     invited_by text,
     PRIMARY KEY (firm_id, user_sub)
   )`,
  "CREATE INDEX idx_firm_members_user_sub ON contacts.firm_members (user_sub)",
  `CREATE TABLE contacts.relationships (
     resource_type text NOT NULL,
     resource_id text NOT NULL,
     relation text NOT NULL,
     subject_sub text NOT NULL,
     ended_at timestamptz,
     note text,
     PRIMARY KEY (resource_type, resource_id, relation, subject_sub)
   )`,
  "CREATE INDEX idx_relationships_subject_sub ON contacts.relationships (subject_sub)",
  `CREATE TABLE contacts.uuid_members (
     firm_id text NOT NULL REFERENCES contacts.firms (id) ON DELETE CASCADE,
     user_id uuid NOT NULL,
     PRIMARY KEY (firm_id, user_id)
   )`,
  "CREATE INDEX idx_uuid_members_user_id ON contacts.uuid_members (user_id)",
  "CREATE SCHEMA clinical",
  "CREATE TABLE clinical.sites (id text PRIMARY KEY, name text NOT NULL)",
];
const DENIED = /permission denied/;

const MEMBERS: SearchRelationship = { table: "contacts.firm_members", resource_column: "firm_id", subject_column: "user_sub" };
const OWNER: SearchRelationship = { table: "contacts.firms", resource_column: "id", subject_column: "owner_sub" };
const VIEWERS: SearchRelationship = {
  table: "contacts.relationships",
  resource_column: "resource_id",
  subject_column: "subject_sub",
  where: { resource_type: ["contacts.firm"], relation: ["viewer"] },
  revoked_column: "ended_at",
};
const PERSON: SearchReadableType = {
  resource_type: "contacts.person",
  visibility: { resource: "contacts.firm", relationships: [MEMBERS, OWNER, VIEWERS] },
};
const UUID_MEMBERS: SearchRelationship = {
  table: "contacts.uuid_members",
  resource_column: "firm_id",
  subject_column: "user_id",
  subject_type: "uuid",
};
const DEAL: SearchReadableType = {
  resource_type: "contacts.deal",
  visibility: { resource: "contacts.firm", relationships: [UUID_MEMBERS] },
};
const SITE: SearchReadableType = { resource_type: "clinical.site" };

let db: IsolatedDatabase;
let dir: string;
let rolesMade = false;

beforeAll(async () => {
  db = await createPooledDb(4, DOMAIN_DDL);
  dir = mkdtempSync(join(tmpdir(), "actionspace-search-query-"));
  writeFileSync(join(dir, "0001_search.sql"), renderSearchMigration({ embeddingWidth: 4 }));
  rolesMade = await canManageRoles(db.raw);
  if (!rolesMade) return;
  for (const name of Object.values(ROLES)) {
    const role = assertIdentifier(name, "role");
    await db.raw(`CREATE ROLE ${role} NOLOGIN`);
  }
  const grants = searchTableGrants({
    search: ROLES.search,
    domains: [
      { role: ROLES.contacts, resource_types: ["contacts.person", "contacts.deal"] },
      { role: ROLES.clinical, resource_types: ["clinical.site"] },
    ],
    relationships: [MEMBERS, OWNER, VIEWERS, UUID_MEMBERS],
  });
  // As an app's role split leaves it: `public`, where pg_trgm is installed, closed to `PUBLIC`.
  const split = ["REVOKE ALL ON SCHEMA public FROM PUBLIC", ...grants];
  writeFileSync(join(dir, "role-split.sql"), split.map((statement) => `${statement};\n`).join(""));
  await applyMigrations(db.client, { app: "fixture", dir, roleSplit: true });
});

afterAll(async () => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  await db?.close({ dropRoles: rolesMade ? Object.values(ROLES) : [] });
});

function needsRoles(ctx: TestContext): void {
  if (!rolesMade) ctx.skip(NEEDS_SUPERUSER);
}

const handles = createPgDomainHandles({
  connect: () => db.connect(),
  roleFor: ({ domain }) => ROLES[domain as keyof typeof ROLES],
});
const projection = createPgSearchProjection({ handleOf: pgHandleOf });
const session = createPgVisibilitySession({ handleOf: pgHandleOf });

/** The last statement the search sent, for reading its plan. */
let sent: { text: string; values: readonly unknown[] } | undefined;
const record = (session: Queryable): Queryable => ({
  query: (text, values) => {
    sent = { text, values: values ?? [] };
    return session.query(text, values);
  },
});
/** The unit's handle, recording; it forwards the unit's group, so the search's settings stay with its statement. */
const recording = (unit: UnitHandle) => {
  const handle = pgHandleOf(unit);
  return forwardGroup(record(handle), handle, record);
};
const search = createPgSearch({ handleOf: recording });

function caller(sub: string, over: Partial<SearchCaller> = {}): SearchCaller {
  return { effective_sub: sub, bypass: false, readable: [PERSON, SITE], ...over };
}

/** A read-only unit as the search role, the visibility settings written first as the pipeline writes them. */
async function asSearch<T>(who: SearchCaller, work: (unit: UnitOfWork) => Promise<T>): Promise<T> {
  const unit = await handles.begin({ domain: "search", read_only: true });
  try {
    await session.begin({ effectiveSub: who.effective_sub, bypass: who.bypass, unit });
    return await work(unit);
  } finally {
    await unit.rollback();
  }
}

function run(input: SearchInput, who: SearchCaller, engine: PgSearch = search): Promise<SearchPage> {
  return asSearch(who, (unit) => engine.search(unit, input, who));
}

const ids = (page: SearchPage): string[] => page.items.map((item) => item.row_id);

async function firm(id: string, owner: string, members: readonly string[] = []): Promise<void> {
  await db.raw("INSERT INTO contacts.firms (id, name, owner_sub, notes) VALUES ($1, $1, $2, 'private')", [id, owner]);
  for (const member of members) {
    await db.raw("INSERT INTO contacts.firm_members (firm_id, user_sub, invited_by) VALUES ($1, $2, 'someone')", [id, member]);
  }
}

async function person(id: string, firmId: string | undefined, over: Partial<SearchProjection> = {}): Promise<void> {
  const unit = await handles.begin({ domain: "contacts", read_only: false });
  await projection.project(unit, {
    resource_type: "contacts.person",
    row_id: id,
    ...(firmId === undefined ? {} : { governing_resource: { type: "contacts.firm", id: firmId } }),
    data_class: "confidential",
    title: "Marta Reis",
    card_text: "Marta Reis, analyst",
    render_data: { id },
    deep_link: `/contacts/people/${id}`,
    source_updated_at: new Date("2026-06-01T00:00:00Z"),
    ...over,
  });
  await unit.commit();
}

async function site(id: string, over: Partial<SearchProjection> = {}): Promise<void> {
  const unit = await handles.begin({ domain: "clinical", read_only: false });
  await projection.project(unit, {
    resource_type: "clinical.site",
    row_id: id,
    data_class: "restricted",
    title: "Trial site",
    card_text: "Trial site",
    deep_link: `/clinical/sites/${id}`,
    source_updated_at: new Date("2026-06-01T00:00:00Z"),
    ...over,
  });
  await unit.commit();
}

describe("the order", () => {
  it("puts an exact shared-key match first, then keyword rank with recency decay, then the record id, the same on repeat", async (ctx) => {
    needsRoles(ctx);
    await firm("firm-q", "u-q-owner", ["u-q"]);
    const old = new Date("2025-01-01T00:00:00Z");
    // Written out of id order, so the tiebreak is the record's id and not the entry's.
    await person("q-old-b", "firm-q", { card_text: "Rui Costa, analyst at quillon", source_updated_at: old });
    await person("q-old-a", "firm-q", { card_text: "Rui Costa, analyst at quillon", source_updated_at: old });
    await person("q-new", "firm-q", { card_text: "Ana Pires, analyst at quillon" });
    await person("q-strong", "firm-q", { title: "Quillon Partners", card_text: "Quillon Partners, an investor in Porto" });
    await person("q-key", "firm-q", {
      title: "Harbour Holdings",
      card_text: "Harbour Holdings, Lisbon",
      shared_keys: [{ key_kind: "email_domain", normalised_value: "quillon.example" }],
      source_updated_at: new Date("2020-01-01T00:00:00Z"),
    });
    const input: SearchInput = {
      text: "quillon",
      shared_keys: [{ key_kind: "email_domain", normalised_value: "quillon.example" }],
    };
    const who = caller("u-q", { readable: [PERSON] });

    const first = await run(input, who);
    expect(ids(first)).toEqual(["q-key", "q-strong", "q-new", "q-old-a", "q-old-b"]);
    expect(first.items.map((item) => item.match_reason)).toEqual(["shared_key", "keyword", "keyword", "keyword", "keyword"]);
    expect(first).toMatchObject({ page: 1, page_size: 10, more: false });
    expect(first.items[1]).toEqual({
      resource_type: "contacts.person",
      row_id: "q-strong",
      title: "Quillon Partners",
      card_text: "Quillon Partners, an investor in Porto",
      render_data: { id: "q-strong" },
      deep_link: "/contacts/people/q-strong",
      data_class: "confidential",
      match_reason: "keyword",
      shared_keys: [],
      source_updated_at: new Date("2026-06-01T00:00:00Z"),
    });
    // Each card carries its record's shared keys and its last change.
    expect(first.items[0]).toMatchObject({
      row_id: "q-key",
      shared_keys: [{ key_kind: "email_domain", normalised_value: "quillon.example" }],
      source_updated_at: new Date("2020-01-01T00:00:00Z"),
    });
    expect(await run(input, who)).toEqual(first);
    // Without the key asked for, the same record matches nothing.
    expect(ids(await run({ text: "quillon" }, who))).toEqual(["q-strong", "q-new", "q-old-a", "q-old-b"]);
    // The key alone finds it.
    expect(ids(await run({ text: "", shared_keys: input.shared_keys ?? [] }, who))).toEqual(["q-key"]);
  });

  it("finds a title typed inexactly by trigram, and says so", async (ctx) => {
    needsRoles(ctx);
    await firm("firm-l", "u-l-owner", ["u-l"]);
    await person("l-1", "firm-l", { title: "Lovelace", card_text: "Lovelace, engines" });
    const who = caller("u-l");
    expect((await run({ text: "Lovelase" }, who)).items.map((item) => [item.row_id, item.match_reason])).toEqual([["l-1", "trigram"]]);
    expect((await run({ text: "lovelace" }, who)).items.map((item) => [item.row_id, item.match_reason])).toEqual([["l-1", "keyword"]]);
    expect(ids(await run({ text: "   " }, who))).toEqual([]);
  });

  it("ranks a title match above a body-only match whatever their age: exact, then start, then a word's start, then inside the title", async (ctx) => {
    needsRoles(ctx);
    await firm("firm-ar", "u-ar-owner", ["u-ar"]);
    const at = (year: number) => new Date(`${year}-01-01T00:00:00Z`);
    await person("ar-card", "firm-ar", { title: "Meeting notes", card_text: "Notes on the arch fund", source_updated_at: at(2026) });
    await person("ar-inside", "firm-ar", { title: "Monarch Partners", card_text: "Monarch Partners", source_updated_at: at(2025) });
    await person("ar-word", "firm-ar", { title: "North Arch Fund", card_text: "North Arch Fund", source_updated_at: at(2020) });
    await person("ar-start", "firm-ar", { title: "Archway Capital", card_text: "Archway Capital", source_updated_at: at(2020) });
    await person("ar-exact", "firm-ar", { title: "Arch", card_text: "Arch", source_updated_at: at(2010) });
    const who = caller("u-ar");
    expect(ids(await run({ text: "arch" }, who))).toEqual(["ar-exact", "ar-start", "ar-word", "ar-inside", "ar-card"]);
    expect(ids(await run({ text: "ARCH" }, who))).toEqual(["ar-exact", "ar-start", "ar-word", "ar-inside", "ar-card"]);
  });

  it("puts a firm named exactly above a newer activity that mentions it, and finds a title by every word in any order", async (ctx) => {
    needsRoles(ctx);
    await firm("firm-dp", "u-dp-owner", ["u-dp"]);
    await person("dp-firm", "firm-dp", { title: "Double Point Ventures", card_text: "Double Point Ventures, Lisbon", source_updated_at: new Date("2019-01-01T00:00:00Z") });
    await person("dp-call", "firm-dp", { title: "Call with the fund", card_text: "Call with Double Point Ventures about the fund" });
    const who = caller("u-dp");
    expect(ids(await run({ text: "Double Point Ventures" }, who))).toEqual(["dp-firm", "dp-call"]);
    expect(ids(await run({ text: "ventures double" }, who))).toEqual(["dp-firm", "dp-call"]);
    // Fragments of the title's words, in any order, find it; the activity holds no such fragment in its title.
    expect(ids(await run({ text: "ven doub" }, who))).toEqual(["dp-firm"]);
  });

  it("finds a title by a mistyped word of it, a contact by a mistyped last name", async (ctx) => {
    needsRoles(ctx);
    await firm("firm-ty", "u-ty-owner", ["u-ty"]);
    await person("ty-firm", "firm-ty", { title: "Double Point Ventures", card_text: "Double Point Ventures, Lisbon" });
    await person("ty-person", "firm-ty", { title: "Thessaly Brandreth", card_text: "Thessaly Brandreth, partner" });
    const who = caller("u-ty");
    expect((await run({ text: "venturs" }, who)).items.map((item) => [item.row_id, item.match_reason])).toEqual([["ty-firm", "trigram"]]);
    expect((await run({ text: "brandeth" }, who)).items.map((item) => [item.row_id, item.match_reason])).toEqual([["ty-person", "trigram"]]);
    expect(ids(await run({ text: "Thesaly" }, who))).toEqual(["ty-person"]);
    // A record carrying the key and lying near the text stays above one carrying the key alone.
    const key = [{ key_kind: "email_domain", normalised_value: "ty.example" }];
    await person("ty-key-only", "firm-ty", { title: "Ilse Marlow", card_text: "Ilse Marlow, Porto", shared_keys: key });
    await person("ty-key-near", "firm-ty", { title: "Rosendale Maritime", card_text: "Rosendale Maritime, Porto", shared_keys: key, source_updated_at: new Date("2019-01-01T00:00:00Z") });
    expect(ids(await run({ text: "Rosendale Maritme", shared_keys: key }, who))).toEqual(["ty-key-near", "ty-key-only"]);
    // A card holding every word typed stays above a title that only lies near the text.
    await person("ty-partner", "firm-ty", { title: "Kester Wyndhall", card_text: "Kester Wyndhall, partner at Tasselby Ventures" });
    await person("ty-tasselby", "firm-ty", { title: "Tasselby Ventures", card_text: "Tasselby Ventures, Lisbon" });
    expect((await run({ text: "partner Tasselby" }, who)).items.map((item) => [item.row_id, item.match_reason])).toEqual([
      ["ty-partner", "keyword"],
      ["ty-tasselby", "trigram"],
    ]);
  });

  it("reads a pattern character in the text as itself", async (ctx) => {
    needsRoles(ctx);
    await firm("firm-lk", "u-lk-owner", ["u-lk"]);
    await person("lk-plain", "firm-lk", { title: "Abcxdef Holdings", card_text: "Abcxdef Holdings" });
    await person("lk-mark", "firm-lk", { title: "Abc_def Partners", card_text: "Abc_def Partners" });
    const who = caller("u-lk");
    expect(ids(await run({ text: "abc_def" }, who))).toEqual(["lk-mark"]);
    // Read as a pattern, % would hold "Abcxdef"; read as itself it holds no title, and that record's words are not the text's.
    expect(ids(await run({ text: "abc%def" }, who))).not.toContain("lk-plain");
    await person("lk-slash", "firm-lk", { title: "Abc\\def Group", card_text: "Abc\\def Group" });
    expect(ids(await run({ text: "abc\\def" }, who))).toContain("lk-slash");
    // Text with no letter or digit matches nothing, and a title pattern needs three of them in a row.
    for (const text of ["!!!", "%%%", "___"]) expect(ids(await run({ text }, who))).toEqual([]);
  });

  it("finds a record by the start of its last word on a typing-ahead call, the words before it whole, whatever is typed", async (ctx) => {
    needsRoles(ctx);
    await firm("firm-ta", "u-ta-owner", ["u-ta"]);
    await person("ta-1", "firm-ta", { title: "Thessaly Brandreth", card_text: "Thessaly Brandreth, cold-chain analyst" });
    await person("ta-2", "firm-ta", { title: "Thessaly Okafor", card_text: "Thessaly Okafor, partner" });
    const who = caller("u-ta");
    const typed = (text: string) => run({ text, typing_ahead: true }, who);
    const byKeyword = (page: SearchPage): string[] => page.items.filter((item) => item.match_reason === "keyword").map((item) => item.row_id).sort();

    expect(byKeyword(await typed("thess"))).toEqual(["ta-1", "ta-2"]);
    expect(byKeyword(await typed("Th"))).toEqual(["ta-1", "ta-2"]);
    expect(byKeyword(await typed("analy"))).toEqual(["ta-1"]);
    expect(byKeyword(await typed("cold-ch"))).toEqual(["ta-1"]);
    expect((await typed("Thessaly Bra")).items[0]).toMatchObject({ row_id: "ta-1", match_reason: "keyword" });
    // Only the last word is a prefix: the words before it are whole words, as in any search.
    expect(byKeyword(await typed("analyst thess"))).toEqual(["ta-1"]);
    expect(byKeyword(await typed("analy thessaly"))).toEqual([]);
    // On any other call the fragment is no word of the keyword vector, and the titles holding it still match it.
    expect(byKeyword(await run({ text: "thess" }, who))).toEqual(["ta-1", "ta-2"]);
    expect(byKeyword(await run({ text: "analy" }, who))).toEqual([]);
    // The trigram match stands: a title typed inexactly is still found.
    expect((await typed("Thesaly Brandret")).items.map((item) => [item.row_id, item.match_reason])).toContainEqual(["ta-1", "trigram"]);
    // Nothing typed is read as an operator, so nothing typed raises.
    for (const text of ["'", "\\", "a' | b", "x:*", "!(", "a <-> b", "a\\", "&", "''", "o'br", "thess &", "(thess", "thess:*", "th\\ess"]) {
      await expect(typed(text), text).resolves.toMatchObject({ page: 1 });
    }
    expect(byKeyword(await typed("thess &"))).toEqual(["ta-1", "ta-2"]);
  });

  it("ranks by text as the search role with public closed to PUBLIC, on the grants searchTableGrants renders alone", async (ctx) => {
    needsRoles(ctx);
    const usage = async (role: string): Promise<unknown> =>
      (await db.raw("SELECT has_schema_privilege($1, 'public', 'USAGE') AS held", [role])).rows[0]?.["held"];
    // The search role holds it by its own grant; a domain role, which names nothing there, does not.
    expect(await usage(ROLES.search)).toBe(true);
    expect(await usage(ROLES.contacts)).toBe(false);
    await firm("firm-zz", "u-zz-owner", ["u-zz"]);
    await person("zz-1", "firm-zz", { title: "Gwithian", card_text: "Gwithian, a ledger" });
    const who = caller("u-zz");
    expect((await run({ text: "gwithian ledger" }, who)).items.map((item) => [item.row_id, item.match_reason])).toEqual([["zz-1", "keyword"]]);
    expect((await run({ text: "Gwithien" }, who)).items.map((item) => [item.row_id, item.match_reason])).toEqual([["zz-1", "trigram"]]);
    // Without the grant the same read is refused, so this file fails where the grant is not rendered.
    await db.raw(`REVOKE USAGE ON SCHEMA public FROM ${assertIdentifier(ROLES.search, "role")}`);
    try {
      await expect(run({ text: "gwithian" }, who)).rejects.toThrow(/permission denied for schema public/);
    } finally {
      await db.raw(`GRANT USAGE ON SCHEMA public TO ${assertIdentifier(ROLES.search, "role")}`);
    }
  });

  it("returns a record with several chunk entries once, as its best-ranked chunk", async (ctx) => {
    needsRoles(ctx);
    await firm("firm-t", "u-t-owner", ["u-t"]);
    await person("t-1", "firm-t", {
      card_text: "Long memo",
      chunks: ["treen is named once here", "treen treen treen: the valley, at length", "nothing of it"],
    });
    const found = await run({ text: "treen" }, caller("u-t"));
    expect(ids(found)).toEqual(["t-1"]);
    expect(found.items[0]?.card_text).toBe("Long memo\n\ntreen treen treen: the valley, at length");
  });

  it("returns a chunked record's shared keys with whichever chunk ranked best, in one order", async (ctx) => {
    needsRoles(ctx);
    await firm("firm-sc", "u-sc-owner", ["u-sc"]);
    await person("sc-1", "firm-sc", {
      card_text: "Long memo",
      chunks: ["nothing of it", "sancreed sancreed: the cove, at length"],
      shared_keys: [
        { key_kind: "email_domain", normalised_value: "sancreed.example" },
        { key_kind: "email", normalised_value: "ana@sancreed.example" },
      ],
      source_updated_at: new Date("2026-02-03T04:05:06Z"),
    });
    const found = await run({ text: "sancreed" }, caller("u-sc"));
    expect(found.items[0]?.card_text).toBe("Long memo\n\nsancreed sancreed: the cove, at length");
    expect(found.items[0]?.shared_keys).toEqual([
      { key_kind: "email", normalised_value: "ana@sancreed.example" },
      { key_kind: "email_domain", normalised_value: "sancreed.example" },
    ]);
    expect(found.items[0]?.source_updated_at).toEqual(new Date("2026-02-03T04:05:06Z"));
  });

  it("pages inside the ceiling and says more exactly while another permitted record remains", async (ctx) => {
    needsRoles(ctx);
    await firm("firm-m", "u-m-owner", ["u-m"]);
    for (const n of [1, 2, 3, 4, 5]) await person(`m-${n}`, "firm-m", { card_text: "Morvah fund note" });
    const who = caller("u-m");
    const pages = [];
    for (const page of [1, 2, 3, 4]) pages.push(await run({ text: "morvah", page, page_size: 2 }, who));
    expect(pages.map(ids)).toEqual([["m-1", "m-2"], ["m-3", "m-4"], ["m-5"], []]);
    expect(pages.map((page) => page.more)).toEqual([true, true, false, false]);
    expect(pages[1]).toMatchObject({ page: 2, page_size: 2 });
    expect(await run({ text: "morvah", page_size: 5 }, who)).toMatchObject({ more: false });
  });

  it("accepts a second ranking leg, which changes the order by its tier and stays inside the permission", async (ctx) => {
    needsRoles(ctx);
    await firm("firm-c", "u-c-owner", ["u-c"]);
    await person("c-title", "firm-c", { title: "Carbis Capital", card_text: "Carbis Capital, a fund" });
    await person("c-card", "firm-c", { card_text: "Ana Pires, analyst at carbis" });
    const pinned: RankingLeg = {
      name: "pinned",
      reasons: ["pinned"],
      rank: ({ entry, bind }) => ({ match: `${entry}.row_id = ${bind("c-card")}`, score: "1", reason: "'pinned'" }),
    };
    const who = caller("u-c");
    expect(ids(await run({ text: "carbis" }, who))).toEqual(["c-title", "c-card"]);
    // A leg with no tier orders inside the keyword leg's tiers: a card-only match stays under the title match.
    const untiered = await run({ text: "carbis" }, who, createPgSearch({ handleOf: pgHandleOf, legs: [keywordLeg(), pinned] }));
    expect(ids(untiered)).toEqual(["c-title", "c-card"]);
    const lifting: RankingLeg = {
      ...pinned,
      rank: ({ entry, bind }) => ({ match: `${entry}.row_id = ${bind("c-card")}`, score: "1", reason: "'pinned'", tier: "9" }),
    };
    const both = createPgSearch({ handleOf: pgHandleOf, legs: [keywordLeg(), lifting] });
    const fused = await run({ text: "carbis" }, who, both);
    expect(fused.items.map((item) => [item.row_id, item.match_reason])).toEqual([
      ["c-card", "pinned"],
      ["c-title", "keyword"],
    ]);
    // The leg matches the record whatever the text; the permission still decides who reads it.
    expect(ids(await run({ text: "unrelated" }, who, both))).toEqual(["c-card"]);
    expect(ids(await run({ text: "unrelated" }, caller("u-stranger"), both))).toEqual([]);
    expect(ids(await run({ text: "unrelated" }, caller("u-c", { readable: [SITE] }), both))).toEqual([]);
  });

  it("keeps the permission over a leg whose match is an OR, and ranks a NULL score last", async (ctx) => {
    needsRoles(ctx);
    await firm("firm-y", "u-y-owner", ["u-y"]);
    await person("y-own", "firm-y", { card_text: "Yarvel note" });
    await person("y-null", "firm-y", { card_text: "Yarvel memo" });
    const either: RankingLeg = {
      name: "either",
      reasons: ["either"],
      rank: ({ entry, bind }) => ({
        match: `${entry}.row_id = ${bind("y-own")} OR ${entry}.row_id = ${bind("y-null")}`,
        score: `CASE WHEN ${entry}.row_id = ${bind("y-null")} THEN NULL ELSE 1 END`,
        reason: "'either'",
        tier: "9",
      }),
    };
    const legs = createPgSearch({ handleOf: pgHandleOf, legs: [keywordLeg(), either] });
    expect(ids(await run({ text: "unrelated" }, caller("u-y"), legs))).toEqual(["y-own", "y-null"]);
    expect(ids(await run({ text: "unrelated" }, caller("u-stranger"), legs))).toEqual([]);

    // A strong match with a top-level OR stays inside the permission too.
    const strongEither: RankingLeg = {
      name: "strong-either",
      reasons: ["either"],
      rank: ({ entry, bind }) => ({
        match: "true",
        score: "1",
        reason: "'either'",
        strong: [`${entry}.row_id = ${bind("y-own")} OR ${entry}.row_id = ${bind("y-null")}`],
      }),
    };
    const strongLegs = createPgSearch({ handleOf: pgHandleOf, legs: [keywordLeg(), strongEither] });
    expect(ids(await run({ text: "unrelated" }, caller("u-y"), strongLegs)).sort()).toEqual(["y-null", "y-own"]);
    expect(ids(await run({ text: "unrelated" }, caller("u-stranger"), strongLegs))).toEqual([]);

    // So does an ordered leg's among.
    const nearEither: RankingLeg = {
      name: "near-either",
      reasons: ["either"],
      rank: ({ entry, bind }) => ({
        among: `${entry}.row_id = ${bind("y-own")} OR ${entry}.row_id = ${bind("y-null")}`,
        distance: "0",
        reason: "'either'",
      }),
    };
    const orderedLegs = createPgSearch({ handleOf: pgHandleOf, legs: [keywordLeg(), nearEither] });
    expect(ids(await run({ text: "unrelated" }, caller("u-y"), orderedLegs)).sort()).toEqual(["y-null", "y-own"]);
    expect(ids(await run({ text: "unrelated" }, caller("u-stranger"), orderedLegs))).toEqual([]);
  });
});

describe("who sees what", () => {
  it("returns nothing of a resource type whose read scope the caller lacks, by text or by shared key", async (ctx) => {
    needsRoles(ctx);
    await firm("firm-o", "u-o-owner", ["u-o"]);
    const place = [{ key_kind: "place", normalised_value: "cz-osr" }];
    await person("o-person", "firm-o", { card_text: "Ana Pires, analyst in Ostrava" });
    await site("o-site", { card_text: "Trial site in Ostrava", shared_keys: place });
    const input: SearchInput = { text: "ostrava", shared_keys: place };

    expect(ids(await run(input, caller("u-o")))).toEqual(["o-site", "o-person"]);
    expect(ids(await run(input, caller("u-o", { readable: [PERSON] })))).toEqual(["o-person"]);
    expect(ids(await run(input, caller("u-o", { readable: [SITE] })))).toEqual(["o-site"]);
    expect(ids(await run(input, caller("u-o", { readable: [] })))).toEqual([]);
    // The bypass is over visibility, never over a scope.
    expect(ids(await run(input, caller("u-o", { readable: [PERSON], bypass: true })))).toEqual(["o-person"]);
    // Asking for a type narrows; it never widens past what the caller reads.
    expect(ids(await run({ ...input, resource_types: ["clinical.site"] }, caller("u-o")))).toEqual(["o-site"]);
    expect(ids(await run({ ...input, resource_types: ["clinical.site"] }, caller("u-o", { readable: [PERSON] })))).toEqual([]);
  });

  it("admits by the start of a word only what the scopes and live relationships of the caller admit", async (ctx) => {
    needsRoles(ctx);
    await firm("firm-v", "u-v-owner", ["u-v"]);
    await firm("firm-w", "u-w-owner", ["u-w"]);
    await person("v-person", "firm-v", { title: "Vasiliki Ardent", card_text: "Vasiliki Ardent, analyst in Zvolenice" });
    await person("w-person", "firm-w", { title: "Vasilis Corbet", card_text: "Vasilis Corbet, analyst in Zvolenice" });
    await site("v-site", { title: "Zvolenice Unit", card_text: "Trial site in Zvolenice" });
    await person("v-gone", "firm-v", { title: "Vasil Former", card_text: "Vasil Former, analyst in Zvolenice" });
    const unit = await handles.begin({ domain: "contacts", read_only: false });
    expect(await projection.markDeleted(unit, { resource_type: "contacts.person", row_id: "v-gone" })).toBe(1);
    await unit.commit();
    const typed = (text: string, who: SearchCaller) => run({ text, typing_ahead: true }, who).then((page) => ids(page).sort());

    const cases = [
      { text: "zvol", member: ["v-person", "v-site"], nobody: ["v-site"] },
      { text: "vasil", member: ["v-person"], nobody: [] },
      { text: "analyst zv", member: ["v-person"], nobody: [] },
    ];
    for (const { text, member, nobody } of cases) {
      // Another firm's person, and the deleted one, come back to no member by any fragment.
      expect(await typed(text, caller("u-v")), text).toEqual(member);
      expect(await typed(text, caller("u-w", { readable: [PERSON] })), text).toEqual(["w-person"]);
      expect(await typed(text, caller("u-nobody")), text).toEqual(nobody);
      expect(await typed(text, caller("u-v", { readable: [] })), text).toEqual([]);
    }
    // A type the caller lacks the scope for is not found by its prefix, and the bypass is over visibility alone.
    expect(await typed("zvol", caller("u-v", { readable: [PERSON] }))).toEqual(["v-person"]);
    expect(await typed("zvol", caller("u-nobody", { readable: [PERSON], bypass: true }))).toEqual(["v-person", "w-person"]);
    expect(await run({ text: "zvol", typing_ahead: true, resource_types: ["clinical.site"] }, caller("u-v", { readable: [PERSON] }))).toMatchObject({ items: [] });
  });

  it("returns a record's shared keys and last change only with a card the caller may see", async (ctx) => {
    needsRoles(ctx);
    await firm("firm-mv", "u-mv-owner", ["u-mv"]);
    await firm("firm-mw", "u-mw-owner", ["u-mw"]);
    const morvah = { key_kind: "email_domain", normalised_value: "morvah.example" };
    await person("mv-seen", "firm-mv", { card_text: "Ana Pires, analyst at morvah", shared_keys: [morvah, { key_kind: "email", normalised_value: "ana@morvah.example" }] });
    await person("mw-hidden", "firm-mw", {
      card_text: "Rui Costa, analyst at morvah",
      shared_keys: [morvah, { key_kind: "email", normalised_value: "rui@morvah.example" }],
      source_updated_at: new Date("2026-07-07T00:00:00Z"),
    });
    await site("mv-site", { card_text: "Trial site at morvah", shared_keys: [{ key_kind: "place", normalised_value: "gb-mor" }] });

    // A member of one firm, by text and by the key both records carry: the other firm's record, its keys and its date stay unread.
    for (const input of [{ text: "morvah" }, { text: "", shared_keys: [morvah] }]) {
      const page = await run(input, caller("u-mv", { readable: [PERSON] }));
      expect(ids(page)).toEqual(["mv-seen"]);
      expect(page.items[0]?.shared_keys).toEqual([
        { key_kind: "email", normalised_value: "ana@morvah.example" },
        morvah,
      ]);
      expect(JSON.stringify(page)).not.toMatch(/rui@morvah|gb-mor|2026-07-07/);
    }
    // Without the site's read scope its key is not returned either; with it, it is.
    const withSite = await run({ text: "morvah" }, caller("u-mv"));
    expect(withSite.items.find((item) => item.row_id === "mv-site")?.shared_keys).toEqual([{ key_kind: "place", normalised_value: "gb-mor" }]);
    // The other firm's member sees the other record's keys and date, and not this one's.
    const other = await run({ text: "morvah" }, caller("u-mw", { readable: [PERSON] }));
    expect(ids(other)).toEqual(["mw-hidden"]);
    expect(other.items[0]).toMatchObject({ shared_keys: [{ key_kind: "email", normalised_value: "rui@morvah.example" }, morvah], source_updated_at: new Date("2026-07-07T00:00:00Z") });
  });

  it("checks live relationship rows: a removed membership hides entries on the next call with no reindex, and a bypass holder sees them", async (ctx) => {
    needsRoles(ctx);
    await firm("firm-za", "u-za-owner", ["u-za"]);
    await firm("firm-zb", "u-zb-owner", ["u-zb"]);
    const key = [{ key_kind: "email", normalised_value: "zb@zennor.example" }];
    await person("z-a", "firm-za", { card_text: "Ana Pires, analyst at zennor" });
    await person("z-b", "firm-zb", { card_text: "Rui Costa, analyst at zennor", shared_keys: key });
    await person("z-ungoverned", undefined, { card_text: "Nobody's record at zennor" });
    const input: SearchInput = { text: "zennor" };

    expect(ids(await run(input, caller("u-za")))).toEqual(["z-a"]);
    expect(ids(await run(input, caller("u-zb")))).toEqual(["z-b"]);
    // The owner column of the resource's own table is a relation like the membership table.
    expect(ids(await run(input, caller("u-zb-owner")))).toEqual(["z-b"]);
    expect(ids(await run(input, caller("u-stranger")))).toEqual([]);
    expect(ids(await run({ text: "", shared_keys: key }, caller("u-zb")))).toEqual(["z-b"]);
    expect(ids(await run({ text: "", shared_keys: key }, caller("u-za")))).toEqual([]);
    expect(ids(await run(input, caller("u-stranger", { bypass: true })))).toEqual(["z-a", "z-b", "z-ungoverned"]);

    const entries = () =>
      db.raw("SELECT id, xmin::text AS version, updated_at FROM search.search_entries WHERE row_id LIKE 'z-%' ORDER BY id");
    const before = (await entries()).rows;
    await db.raw("DELETE FROM contacts.firm_members WHERE firm_id = 'firm-zb' AND user_sub = 'u-zb'");
    expect(ids(await run(input, caller("u-zb")))).toEqual([]);
    expect(ids(await run({ text: "", shared_keys: key }, caller("u-zb")))).toEqual([]);
    expect((await entries()).rows).toEqual(before);
    expect(ids(await run(input, caller("u-zb", { bypass: true })))).toEqual(["z-a", "z-b", "z-ungoverned"]);
    await db.raw("INSERT INTO contacts.firm_members (firm_id, user_sub) VALUES ('firm-zb', 'u-zb')");
    expect(ids(await run(input, caller("u-zb")))).toEqual(["z-b"]);
  });

  it("reads a generic relationships table by the relations named, and an ended row admits nobody", async (ctx) => {
    needsRoles(ctx);
    await firm("firm-g", "u-g-owner");
    await person("g-1", "firm-g", { card_text: "Ana Pires, analyst at gurnard" });
    const relate = (relation: string, sub: string, type = "contacts.firm") =>
      db.raw(
        "INSERT INTO contacts.relationships (resource_type, resource_id, relation, subject_sub, note) VALUES ($1, 'firm-g', $2, $3, 'private')",
        [type, relation, sub],
      );
    await relate("viewer", "u-g-viewer");
    await relate("blocked", "u-g-blocked");
    await relate("viewer", "u-g-other-type", "contacts.deal");
    await relate("viewer", "u-g-ended");
    await db.raw("UPDATE contacts.relationships SET ended_at = now() WHERE subject_sub = 'u-g-ended'");
    const input: SearchInput = { text: "gurnard" };
    expect(ids(await run(input, caller("u-g-viewer")))).toEqual(["g-1"]);
    for (const sub of ["u-g-blocked", "u-g-other-type", "u-g-ended"]) {
      expect(ids(await run(input, caller(sub)))).toEqual([]);
    }
    // A type under visibility with no relation named is a bypass holder's alone.
    const unrelated: SearchReadableType = { resource_type: "contacts.person", visibility: { resource: "contacts.firm", relationships: [] } };
    expect(ids(await run(input, caller("u-g-viewer", { readable: [unrelated] })))).toEqual([]);
    expect(ids(await run(input, caller("u-g-viewer", { readable: [unrelated], bypass: true })))).toEqual(["g-1"]);
  });

  it("admits no row of a relationship whose subject type the caller's sub cannot be, and still answers from the open types", async (ctx) => {
    needsRoles(ctx);
    const member = "0b8f6f3e-6c1d-4b53-9a52-2f1c8f0f7a11";
    const other = "7d0e0c52-93a4-4d0e-8b0a-5a1f3f6f2c90";
    await firm("firm-x", "u-x-owner");
    await db.raw("INSERT INTO contacts.uuid_members (firm_id, user_id) VALUES ('firm-x', $1)", [member]);
    await person("x-deal", "firm-x", { resource_type: "contacts.deal", card_text: "A deal in xenolith" });
    await site("x-site", { card_text: "Trial site at xenolith" });
    const input: SearchInput = { text: "xenolith" };
    const both = [DEAL, SITE];

    // A service principal's sub is no uuid: nothing of the governed type, everything of the open one, and no error.
    for (const sub of ["svc:reporter", "svc_editor_agent", "0b8f6f3e"]) {
      expect(ids(await run(input, caller(sub, { readable: both })))).toEqual(["x-site"]);
      expect(await run(input, caller(sub, { readable: [DEAL] }))).toMatchObject({ items: [], more: false });
    }
    expect(ids(await run(input, caller(member, { readable: both })))).toEqual(["x-site", "x-deal"]);
    expect(ids(await run(input, caller(member.toUpperCase(), { readable: [DEAL] })))).toEqual(["x-deal"]);
    expect(ids(await run(input, caller(other, { readable: both })))).toEqual(["x-site"]);
    expect(ids(await run(input, caller("svc:reporter", { readable: both, bypass: true })))).toEqual(["x-site", "x-deal"]);
  });

  it("never returns a soft-deleted entry, by text or by shared key, to anyone", async (ctx) => {
    needsRoles(ctx);
    await firm("firm-p", "u-p-owner", ["u-p"]);
    const key = [{ key_kind: "email", normalised_value: "ana@pendeen.example" }];
    await person("p-1", "firm-p", { title: "Pendeen", card_text: "Pendeen mining", shared_keys: key });
    const who = caller("u-p");
    const inputs: SearchInput[] = [{ text: "pendeen" }, { text: "Pendean" }, { text: "", shared_keys: key }, { text: "pendeen", shared_keys: key }];
    for (const input of inputs) expect(ids(await run(input, who))).toEqual(["p-1"]);

    const unit = await handles.begin({ domain: "contacts", read_only: false });
    expect(await projection.markDeleted(unit, { resource_type: "contacts.person", row_id: "p-1" })).toBe(1);
    await unit.commit();
    const kept = await db.raw(
      "SELECT count(*)::int AS keys FROM search.shared_keys k JOIN search.search_entries e ON e.id = k.search_entry_id WHERE e.row_id = 'p-1'",
    );
    expect(kept.rows[0]?.["keys"]).toBe(1);
    for (const input of inputs) {
      expect(ids(await run(input, who))).toEqual([]);
      expect(ids(await run(input, caller("u-p", { bypass: true })))).toEqual([]);
    }
  });
});

describe("the search role", () => {
  it("reads the relationship columns it is granted and no other column or table of a domain", async (ctx) => {
    needsRoles(ctx);
    const reader = queryAs(() => db.connect(), ROLES.search);
    await expect(reader.query("SELECT firm_id, user_sub FROM contacts.firm_members")).resolves.toBeDefined();
    await expect(reader.query("SELECT id, owner_sub FROM contacts.firms")).resolves.toBeDefined();
    await expect(
      reader.query("SELECT resource_type, resource_id, relation, subject_sub, ended_at FROM contacts.relationships"),
    ).resolves.toBeDefined();
    for (const statement of [
      "SELECT invited_by FROM contacts.firm_members",
      "SELECT * FROM contacts.firm_members",
      "SELECT name FROM contacts.firms",
      "SELECT notes FROM contacts.firms",
      "SELECT note FROM contacts.relationships",
      "SELECT id FROM clinical.sites",
      "INSERT INTO contacts.firm_members (firm_id, user_sub) VALUES ('firm-q', 'u-intruder')",
      "DELETE FROM contacts.firm_members",
      "UPDATE contacts.firms SET owner_sub = 'u-intruder'",
      "UPDATE search.search_entries SET deleted_at = NULL",
    ]) {
      await expect(reader.query(statement), statement).rejects.toThrow(DENIED);
    }
    // The read views carry no row-level security, so no domain role holds them.
    for (const role of [ROLES.contacts, ROLES.clinical]) {
      const domain = queryAs(() => db.connect(), role);
      await expect(domain.query("SELECT id FROM search.search_entries_read")).rejects.toThrow(DENIED);
      await expect(domain.query("SELECT key_kind FROM search.shared_keys_read")).rejects.toThrow(DENIED);
    }
    const held = await db.raw(
      `SELECT table_schema || '.' || table_name || '.' || column_name AS granted
         FROM information_schema.column_privileges
        WHERE grantee = $1 AND table_schema IN ('contacts', 'clinical')
        ORDER BY 1`,
      [ROLES.search],
    );
    expect(held.rows.map((row) => row["granted"])).toEqual([
      "contacts.firm_members.firm_id",
      "contacts.firm_members.user_sub",
      "contacts.firms.id",
      "contacts.firms.owner_sub",
      "contacts.relationships.ended_at",
      "contacts.relationships.relation",
      "contacts.relationships.resource_id",
      "contacts.relationships.resource_type",
      "contacts.relationships.subject_sub",
      "contacts.uuid_members.firm_id",
      "contacts.uuid_members.user_id",
    ]);
  });
});

describe("the candidate ceiling", () => {
  const TOTAL = 100_000;
  const FIRMS = 1000;
  /** The caller's firms: 5 of 1,000, so 500 of 100,000 entries. */
  const OWN = 5;

  it(
    "applies after the permission: a caller who may see under 1% of 100,000 entries gets a full, ordered first page",
    async (ctx) => {
      needsRoles(ctx);
      // Every entry matches the text. The caller's are the weakest matches, so no cut taken before the permission holds one.
      await db.raw(
        `INSERT INTO contacts.firms (id, name, owner_sub) SELECT 'bulk-' || g, 'bulk', 'u-bulk-owner' FROM generate_series(0, $1::int - 1) g`,
        [FIRMS],
      );
      await db.raw(
        `INSERT INTO contacts.firm_members (firm_id, user_sub) SELECT 'bulk-' || g, 'u-narrow' FROM generate_series(0, $1::int - 1) g`,
        [OWN],
      );
      await db.raw(
        `INSERT INTO search.search_entries
                (resource_type, row_id, governing_resource_type, governing_resource_id, data_class, title, card_text,
                 deep_link, source_updated_at)
         SELECT 'contacts.person', 'bulk-' || g, 'contacts.firm', 'bulk-' || (g % $2::int), 'internal',
                CASE WHEN g % $2::int < $3::int THEN 'Ledger entry' ELSE 'Wheal ledger' END,
                'wheal ledger entry ' || g, '/contacts/people/bulk-' || g,
                timestamptz '2025-01-01T00:00:00Z' + g * interval '1 minute'
           FROM generate_series(1, $1::int) g`,
        [TOTAL, FIRMS, OWN],
      );
      // As autovacuum leaves a table this size: statistics gathered and the indexes' pending entries merged.
      await db.raw("VACUUM (ANALYZE) search.search_entries");
      await db.raw("ANALYZE contacts.firm_members");
      await db.raw("ANALYZE contacts.firms");

      // The caller's entries tie on keyword rank, so the newest come first: the highest numbers.
      const own = Array.from({ length: TOTAL }, (_, index) => index + 1)
        .filter((g) => g % FIRMS < OWN)
        .reverse();
      expect(own).toHaveLength(500);
      const narrow = caller("u-narrow", { readable: [PERSON] });

      // real time: the case times a real read against its latency budget.
      const started = performance.now();
      const first = await run({ text: "wheal" }, narrow);
      const elapsed = performance.now() - started;
      expect(first).toMatchObject({ page: 1, page_size: 10, more: true });
      expect(ids(first)).toEqual(own.slice(0, 10).map((g) => `bulk-${g}`));
      expect(await run({ text: "wheal" }, narrow)).toEqual(first);
      // Generous: the tolerance's own measurement is another slice's.
      expect(elapsed).toBeLessThan(5000);

      /** The plan of the statement the search just sent, run again as the same caller. */
      const planFor = (who: SearchCaller): Promise<string> => {
        const statement = sent;
        if (statement === undefined) throw new Error("the search sent no statement");
        return asSearch(who, async (unit) => {
          const explain = `EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) ${statement.text}`;
          const explained = await pgHandleOf(unit).query(explain, statement.values);
          return explained.rows.map((row) => String(row["QUERY PLAN"])).join("\n");
        });
      };
      // The narrow caller's read starts from its relationship rows: no pass over the whole table.
      const narrowPlan = await planFor(narrow);
      expect(narrowPlan).toMatch(/idx_search_entries_governing_resource/);
      expect(narrowPlan).not.toMatch(/Seq Scan on search_entries/);

      // The ceiling's last page is full and ends it; the page after is empty.
      const last = await run({ text: "wheal", page: 4, page_size: 50 }, narrow);
      expect(ids(last)).toEqual(own.slice(150, SEARCH_CANDIDATE_CEILING).map((g) => `bulk-${g}`));
      expect(last.more).toBe(false);
      expect(await run({ text: "wheal", page: 5, page_size: 50 }, narrow)).toMatchObject({ items: [], more: false });
      expect(await run({ text: "wheal", page: Number.MAX_SAFE_INTEGER, page_size: 50 }, narrow)).toMatchObject({ items: [], more: false });

      // A rare word asked by a caller who sees everything is answered from the keyword index: the read view
      // puts no policy test before the operator.
      const everything = caller("u-wide", { readable: [PERSON], bypass: true });
      expect(ids(await run({ text: "77777" }, everything))).toEqual(["bulk-77777"]);
      const rarePlan = await planFor(everything);
      expect(rarePlan).toMatch(/idx_search_entries_keyword_vector/);
      expect(rarePlan).not.toMatch(/Seq Scan on search_entries/);

      // Letters newer than the server's character tables (CJK Extension J, Unicode 17) pass this process's
      // letter test and hold no trigram on the server: its own guard drops the trigram arms before the title
      // index is read, so no read takes every entry.
      const newer = String.fromCodePoint(0x323b0, 0x323b1, 0x323b2);
      expect(ids(await run({ text: newer }, everything))).toEqual([]);
      const newerPlan = await planFor(everything);
      expect(newerPlan).not.toMatch(/idx_search_entries_title/);
      expect(newerPlan).not.toMatch(/Seq Scan on search_entries/);

      // A fragment on a typing-ahead call is answered the same two ways. The narrow caller's read starts from its
      // relationship rows, and its order is the whole word's.
      expect(ids(await run({ text: "whe", typing_ahead: true }, narrow))).toEqual(own.slice(0, 10).map((g) => `bulk-${g}`));
      const narrowPrefixPlan = await planFor(narrow);
      expect(narrowPrefixPlan).toMatch(/idx_search_entries_governing_resource/);
      expect(narrowPrefixPlan).not.toMatch(/Seq Scan on search_entries/);
      // A rare fragment asked by a caller who sees everything is a partial match in the keyword index: the
      // eleven entries whose number starts with it, and no pass over the table.
      const fragment = await run({ text: "7777", typing_ahead: true }, everything);
      expect(fragment.more).toBe(true);
      expect(ids(fragment).every((id) => /^bulk-7777\d?$/.test(id))).toBe(true);
      expect(new Set([...ids(fragment), ...ids(await run({ text: "7777", typing_ahead: true, page: 2 }, everything))]).size).toBe(11);
      const prefixPlan = await planFor(everything);
      expect(prefixPlan).toMatch(/idx_search_entries_keyword_vector/);
      expect(prefixPlan).not.toMatch(/Seq Scan on search_entries/);

      // A caller who sees everything is shown none of the narrow caller's entries on the first page.
      const wide = await run({ text: "wheal" }, everything);
      expect(wide.items).toHaveLength(10);
      expect(wide.items.every((item) => item.title === "Wheal ledger")).toBe(true);
      // A caller with no relationship sees none of the 100,000.
      expect(await run({ text: "wheal" }, caller("u-stranger", { readable: [PERSON] }))).toMatchObject({ items: [], more: false });

      // A word in more cards than the keyword leg scores: an older record that carries it in its title is still
      // scored, and placed above the newer records that carry it in their cards alone.
      await db.raw(
        `INSERT INTO search.search_entries
                (resource_type, row_id, governing_resource_type, governing_resource_id, data_class, title, card_text,
                 deep_link, source_updated_at)
         SELECT 'contacts.person', 'verj-' || g, 'contacts.firm', 'bulk-' || (g % $2::int), 'internal', 'Ledger entry',
                'verjuice ledger entry ' || g, '/contacts/people/verj-' || g, timestamptz '2026-01-01T00:00:00Z' + g * interval '1 minute'
           FROM generate_series(1, $1::int) g
         UNION ALL
         SELECT 'contacts.person', 'verj-old', 'contacts.firm', 'bulk-7', 'internal', 'Verjuice', 'verjuice', '/contacts/people/verj-old',
                timestamptz '2024-01-01T00:00:00Z'`,
        [SCORED_CANDIDATE_CUT + 500, FIRMS],
      );
      expect(ids(await run({ text: "verjuice" }, everything))[0]).toBe("verj-old");
    },
    180_000,
  );
});
