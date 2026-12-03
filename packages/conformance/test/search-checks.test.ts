/**
 * `checkSearchProjection` and `checkSearchDeclarations` over a fixture app
 * and over the cross-domain-briefing example's own sources, snapshot and
 * declarations. Each check passes on the example as committed and is shown
 * to bite on it.
 */

import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createBriefing } from "../../capability/src/examples/cross-domain-briefing/app.js";
import { SEARCHABLE } from "../../capability/src/examples/cross-domain-briefing/capabilities/search/search.js";
import { checkSearchDeclarations, searchableResourceTypes } from "../src/search-declarations.js";
import { checkSearchProjection } from "../src/search-projection.js";
import { readSourceTree } from "../src/source-reach.js";

const EXAMPLE = readSourceTree(fileURLToPath(new URL("../../capability/src/examples/cross-domain-briefing/", import.meta.url)));

/** The example's registry snapshot. The search ports are never called: a snapshot reads declarations. */
const SNAPSHOT = createBriefing({
  projection: { project: async () => undefined, markDeleted: async () => 0, remove: async () => 0 },
  search: {
    legs: [{ name: "keyword", reasons: ["keyword", "trigram"], rank: () => undefined }],
    search: async () => ({ items: [], page: 1, page_size: 10, more: false }),
  },
}).registry.serialize();

const kinds = (verdict: { findings: { kind: string }[] }) => verdict.findings.map((finding) => finding.kind);

/** The example's sources with one file's text changed; the change must take. */
function edited(file: string, from: string, to: string): Map<string, string> {
  const text = EXAMPLE.get(file);
  if (text === undefined || !text.includes(from)) throw new Error(`${file} does not hold "${from}"`);
  return new Map([...EXAMPLE, [file, text.replace(from, to)]]);
}

const SEARCH_ROW = {
  name: "search_records",
  side_effects: ["read"],
  resource_type: "search.search_entry",
  search: {
    resource_types: [
      { resource_type: "crm.firm", read_scope: "crm:firm.read", data_class: "internal", external_text: null, key_kinds: ["email_domain"], visibility: null },
    ],
    ranking_legs: [{ name: "keyword", reasons: ["keyword"] }],
  },
};
const row = (name: string, side_effects: string[], resource_type = "crm.firm") => ({ name, side_effects, resource_type, search: null });

/** A fixture app: one capability file whose handler bodies the cases give. */
const fixture = (handlers: Record<string, string>): Map<string, string> =>
  new Map([
    [
      "capabilities/crm/firm.ts",
      [
        'import { firmStore } from "../../db/crm/firms.js";',
        "export const firm = searchResourceType({ resource_type: 'crm.firm' });",
        ...Object.entries(handlers).map(
          ([name, body]) => `export const ${name} = registry.define({ name: "${name}", handler: async (input, ctx) => { ${body} } });`,
        ),
      ].join("\n"),
    ],
    ["db/crm/firms.ts", "export function firmStore(db) { return { insert: async (row) => row, rename: async (id) => id }; }"],
  ]);

/** One capability whose handler has the body given, beside whatever else the file declares. */
const one = (body: string, more = "", name = "rename_firm"): Map<string, string> =>
  new Map([["capabilities/crm/firm.ts", `${more}\nexport const ${name} = registry.define({ name: "${name}", handler: async (input, ctx) => { ${body} } });`]]);
const WRITE = [SEARCH_ROW, row("rename_firm", ["write"])];
const ERASE = [SEARCH_ROW, row("erase_firm", ["destructive"])];
const found = (files: Map<string, string>, snapshot: unknown[] = WRITE) =>
  checkSearchProjection({ files, snapshot }).findings.map((finding) => [finding.capability, finding.kind]);
const PROJECT = "projection.project({ handle: ctx.db }, firm.entry(saved))";

describe("checkSearchProjection", () => {
  it("fails a write on a searchable resource type that never calls project", () => {
    const verdict = checkSearchProjection({
      files: fixture({ rename_firm: "return firmStore(ctx.db).rename(input.firm_id);" }),
      snapshot: [SEARCH_ROW, row("rename_firm", ["write"])],
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.capabilities).toEqual(["rename_firm"]);
    expect(kinds(verdict)).toEqual(["no_search_write"]);
    expect(verdict.report).toContain("rename_firm writes the searchable resource type crm.firm and its handler in capabilities/crm/firm.ts reaches no project, markDeleted or remove");
    expect(verdict.report).toContain("list it in notOwed with the reason");
    expect(verdict.report).toContain("DATA-01 (");
    expect(verdict.report).toContain("DATA-14 (");
  });

  it("passes the same write once it awaits project on its own unit, in the handler or in a function it calls by name", () => {
    expect(found(one(`const saved = await firmStore(ctx.db).rename(input.firm_id); await ${PROJECT}; return saved;`))).toEqual([]);
    expect(found(one(`return ${PROJECT};`))).toEqual([]);
    const concise = new Map([["capabilities/crm/firm.ts", `export const a = registry.define({ name: "rename_firm", handler: (saved, ctx) => ${PROJECT} });`]]);
    expect(found(concise)).toEqual([]);
    const helper = "async function reproject(db, saved) { await projection.project({ handle: db }, firm.entry(saved)); return saved; }";
    expect(found(one("return reproject(ctx.db, await firmStore(ctx.db).rename(input.firm_id));", helper))).toEqual([]);
  });

  describe("a search write whose failure does not reach the handler's caller fails", () => {
    const cases: [string, string, string][] = [
      ["a bare statement", `const saved = await store(ctx.db).rename(input); ${PROJECT}; return saved;`, "neither awaited nor returned"],
      ["void", `const saved = await store(ctx.db).rename(input); void ${PROJECT}; return saved;`, "neither awaited nor returned"],
      ["a timer", `setTimeout(() => { void ${PROJECT}; }, 1000); return saved;`, "in a callback nothing awaits"],
      ["a callback scheduled later", `queueMicrotask(async () => { await ${PROJECT}; }); return saved;`, "in a callback nothing awaits"],
      ["forEach", `rows.forEach(async (saved) => { await ${PROJECT}; });`, "in a callback nothing awaits"],
      ["a chained catch", `await ${PROJECT}.catch(() => undefined); return saved;`, "neither awaited nor returned"],
      ["a try whose catch is empty", `try { await ${PROJECT}; } catch {} return saved;`, "in a try whose catch does not end in a throw"],
      ["a try whose catch logs", `try { await ${PROJECT}; } catch (error) { log(error); } return saved;`, "in a try whose catch does not end in a throw"],
      ["a try whose catch swallows a returned write", `try { return ${PROJECT}; } catch { return saved; }`, "in a try whose catch does not end in a throw"],
      ["a helper that is not awaited", `reproject(ctx.db, input); return input;`, "neither awaited nor returned"],
    ];
    const helper = "async function reproject(db, saved) { await projection.project({ handle: db }, firm.entry(saved)); }";
    it.each(cases)("%s", (_name, body, why) => {
      const verdict = checkSearchProjection({ files: one(body, helper), snapshot: WRITE });
      expect(kinds(verdict)).toEqual(["not_awaited"]);
      expect(verdict.report).toContain(why);
      expect(verdict.report).toContain("DATA-14 (");
    });

    it("and so does a delete's removal in each shape", () => {
      for (const call of ["remove", "markDeleted"]) {
        const removal = `projection.${call}({ handle: ctx.db }, firm.record(input))`;
        for (const body of [`${removal};`, `void ${removal};`, `await ${removal}.catch(() => undefined);`, `try { await ${removal}; } catch {}`]) {
          expect(found(one(body, "", "erase_firm"), ERASE), body).toEqual([["erase_firm", "not_awaited"]]);
        }
      }
    });

    it("while a try whose catch rethrows, a Promise.all and a mapped Promise.all pass", () => {
      expect(found(one(`try { await ${PROJECT}; } catch (error) { if (isUnique(error)) throw new Conflict(); throw error; }`))).toEqual([]);
      expect(found(one(`try { return ${PROJECT}; } catch (error) { throw error; }`))).toEqual([]);
      expect(found(one(`try { await ${PROJECT}; } finally { done(); }`))).toEqual([]);
      expect(found(one(`await Promise.all([${PROJECT}, audit(input)]);`))).toEqual([]);
      expect(found(one(`await Promise.all(rows.map((saved) => ${PROJECT}));`))).toEqual([]);
      expect(found(one(`await Promise.all(rows.map(async (saved) => { await ${PROJECT}; }));`))).toEqual([]);
      expect(found(one(`if ((await projection.markDeleted({ handle: ctx.db }, firm.record(input))) === 0) throw new Error("gone");`))).toEqual([]);
      expect(found(one(`Promise.all(rows.map((saved) => ${PROJECT}));`))).toEqual([["rename_firm", "not_awaited"]]);
    });
  });

  describe("a search write the handler never reaches credits nothing", () => {
    it("a sibling member of an object literal", () => {
      const handlers = `const handlers = { rename: async (input, ctx) => store(ctx.db).rename(input), create: async (saved, ctx) => { await ${PROJECT}; } };`;
      expect(found(one("return handlers.rename(input, ctx);", handlers))).toEqual([["rename_firm", "no_search_write"]]);
      expect(found(one("return handlers.create(input, ctx);", handlers))).toEqual([]);
    });

    it("a sibling method of a class", () => {
      const writes = `class FirmWrites { constructor(ctx) { this.ctx = ctx; } async rename(input) { return 1; } async create(saved) { const ctx = this.ctx; await ${PROJECT}; } }`;
      expect(found(one("return new FirmWrites(ctx).rename(input);", writes))).toEqual([["rename_firm", "no_search_write"]]);
    });

    it("a local of the same name in another capability's handler", () => {
      const files = one("const index = input.position; return store(ctx.db).rename(input, index);");
      const text = files.get("capabilities/crm/firm.ts") ?? "";
      files.set(
        "capabilities/crm/firm.ts",
        `${text}\nexport const record_firm = registry.define({ name: "record_firm", handler: async (input, ctx) => { const index = async (saved) => { await ${PROJECT}; }; await index(input); } });`,
      );
      expect(found(files, [...WRITE, row("record_firm", ["write"])])).toEqual([["rename_firm", "no_search_write"]]);
    });

    it("a second define block of the same name in another file, which is itself a finding", () => {
      const files = one("return store(ctx.db).rename(input);");
      files.set("capabilities/crm/other.ts", `registry.define({ name: "rename_firm", handler: async (input, ctx) => { await ${PROJECT}; } });`);
      const verdict = checkSearchProjection({ files, snapshot: WRITE });
      expect(kinds(verdict)).toEqual(["defined_twice", "no_search_write"]);
      expect(verdict.report).toContain("2 define blocks carry this name (capabilities/crm/firm.ts, capabilities/crm/other.ts)");
    });

    it("a function declared and never called, and another capability it composes", () => {
      expect(found(one(`const index = async (saved) => { await ${PROJECT}; }; return store(ctx.db).rename(input);`))).toEqual([["rename_firm", "no_search_write"]]);
      const files = fixture({
        record_firm: "await projection.project({ handle: ctx.db }, firm.entry(input));",
        merge_firm: "await ctx.invoke(record_firm, input); return firmStore(ctx.db).rename(input.firm_id);",
      });
      expect(found(files, [SEARCH_ROW, row("record_firm", ["write"]), row("merge_firm", ["write"])])).toEqual([["merge_firm", "no_search_write"]]);
    });
  });

  describe("the handle is the handler's own unit", () => {
    it.each([
      ["a pool", "pool"],
      ["another object's db", "secondPool.db"],
      ["this.db", "this.db"],
      ["a second connection bound to the name db", "db"],
      ["a member of the context that is not db", "ctx.pool"],
      ["the unit read through two members", "ctx.unit.db"],
    ])("fails %s", (_name, handle) => {
      const verdict = checkSearchProjection({ files: one(`const db = await pool.connect(); await projection.project({ handle: ${handle} }, firm.entry(input));`), snapshot: WRITE });
      expect(kinds(verdict)).toEqual(["another_unit"]);
      expect(verdict.report).toContain(`with the handle ${handle}, which the walk cannot read as the handler's own unit`);
    });

    it("fails a name bound twice or reassigned, and a helper handed something else", () => {
      expect(found(one(`let handle = ctx.db; handle = pool; await projection.project({ handle }, firm.entry(input));`))).toEqual([["rename_firm", "another_unit"]]);
      const helper = "async function write(tx, input) { await projection.project({ handle: tx }, firm.entry(input)); }";
      expect(found(one("return write(pool, input);", helper))).toEqual([["rename_firm", "another_unit"]]);
    });

    it("passes the context under another name, and every binding of its db", () => {
      const named = new Map([["capabilities/crm/firm.ts", `export const a = registry.define({ name: "rename_firm", handler: async (input, context) => { await projection.project({ handle: context.db }, firm.entry(input)); } });`]]);
      expect(found(named)).toEqual([]);
      const destructured = new Map([["capabilities/crm/firm.ts", `export const a = registry.define({ name: "rename_firm", async handler(input, { db }) { await projection.project({ handle: db }, firm.entry(input)); } });`]]);
      expect(found(destructured)).toEqual([]);
      for (const body of [
        "const unit = { handle: ctx.db }; await projection.project(unit, firm.entry(1));",
        "const handle = ctx.db; await projection.project({ handle }, firm.entry(1));",
        "const { project } = projection; await project({ handle: ctx.db }, firm.entry(1));",
        "await projection.project({ handle: ctx.db as Unit }, firm.entry(1));",
        "const { db: tx } = ctx; await projection.project({ handle: tx }, firm.entry(1));",
        "await ctx.search.project({ handle: ctx.db }, firm.entry(1));",
        "return write(ctx.db, input);",
        "return send({ handle: ctx.db }, input);",
        "return firmWrites(ctx.db).rename(input);",
        "return new Writes().rename(ctx.db, input);",
        "return writes.rename(input, ctx);",
      ]) {
        const more = [
          "async function write(tx, input) { await projection.project({ handle: tx }, firm.entry(input)); }",
          "const send = async (unit, input) => { await projection.project(unit, firm.entry(input)); };",
          "function firmWrites(tx) { return { rename: async (input) => { await projection.project({ handle: tx }, firm.entry(input)); } }; }",
          "class Writes { async rename(tx, input) { await projection.project({ handle: tx }, firm.entry(input)); } }",
          "const writes = { async rename(input, context) { await projection.project({ handle: context.db }, firm.entry(input)); } };",
        ].join("\n");
        expect(found(one(body, more)), body).toEqual([]);
      }
    });

    it("follows a helper through a relative import, a namespace import and a re-export", () => {
      const files = one("return write(ctx.db, input);", 'import { write } from "./writes.js";');
      files.set("capabilities/crm/writes.ts", 'export { write } from "../../db/crm/project.js";');
      files.set("db/crm/project.ts", "export async function write(tx, input) { await projection.project({ handle: tx }, firm.entry(input)); }");
      expect(found(files)).toEqual([]);
      const spaced = one("return writes.write(ctx.db, input);", 'import * as writes from "../../db/crm/project.js";');
      spaced.set("db/crm/project.ts", files.get("db/crm/project.ts") ?? "");
      expect(found(spaced)).toEqual([]);
      const packaged = one("return write(ctx.db, input);", 'import { write } from "@app/search";');
      expect(found(packaged)).toEqual([["rename_firm", "no_search_write"]]);
    });
  });

  it("holds a delete to markDeleted or remove, and its every search write to the unit, project included", () => {
    const projected = checkSearchProjection({ files: one("await projection.project({ handle: ctx.db }, firm.entry(input));", "", "erase_firm"), snapshot: ERASE });
    expect(kinds(projected)).toEqual(["no_removal"]);
    expect(projected.report).toContain("erase_firm deletes a record of the searchable resource type crm.firm");
    for (const call of ["remove", "markDeleted"]) {
      expect(found(one(`await projection.${call}({ handle: ctx.db }, firm.record(input));`, "", "erase_firm"), ERASE), call).toEqual([]);
    }
    const elsewhere = one("await projection.project({ handle: pool }, e); await projection.remove({ handle: ctx.db }, r);", "", "erase_firm");
    expect(found(elsewhere, ERASE)).toEqual([["erase_firm", "another_unit"]]);
  });

  it("reads no member of another shape as a search write", () => {
    expect(found(one("names.remove(input.firm_id); await map.project(input); return firmStore(ctx.db).rename(input.firm_id);"))).toEqual([
      ["rename_firm", "no_search_write"],
    ]);
  });

  describe("notOwed", () => {
    /** `merge_firm` projects through a helper of another package, which the walk cannot read. */
    const composing = fixture({
      record_firm: "await projection.project({ handle: ctx.db }, firm.entry(input));",
      merge_firm: "return reproject(ctx.db, input);",
    });
    composing.set("capabilities/crm/firm.ts", `import { reproject } from "@acme/search-helpers";\n${composing.get("capabilities/crm/firm.ts") ?? ""}`);
    const snapshot = [SEARCH_ROW, row("record_firm", ["write"]), row("merge_firm", ["write"]), row("open_book", ["write"], "crm.book")];
    const reason = "it projects through reproject of @acme/search-helpers, which the walk cannot read";

    it("exempts a capability whose search write the walk cannot read, and lists the entry in the verdict", () => {
      expect(found(composing, snapshot)).toEqual([["merge_firm", "no_search_write"]]);
      const verdict = checkSearchProjection({ files: composing, snapshot, notOwed: [{ capability: "merge_firm", reason }] });
      expect(verdict.findings).toEqual([]);
      expect(verdict.exempt).toEqual([{ capability: "merge_firm", reason }]);
      expect(verdict.report).toContain(`but merge_firm (${reason})`);
    });

    it("refuses an entry with no reason, one naming no write on a searchable type, and one whose search write is read", () => {
      const refused = (notOwed: { capability: string; reason: string }[]) => {
        const verdict = checkSearchProjection({ files: composing, snapshot, notOwed });
        return [verdict.findings.map((finding) => [finding.capability, finding.kind]), verdict.exempt.length, verdict.report] as const;
      };
      const [blank, kept] = refused([{ capability: "merge_firm", reason: " " }]);
      expect(blank).toEqual([["merge_firm", "exemption_refused"], ["merge_firm", "no_search_write"]]);
      expect(kept).toBe(0);
      for (const capability of ["open_book", "search_records", "no_such"]) {
        expect(refused([{ capability, reason }])[0], capability).toEqual([[capability, "exemption_refused"], ["merge_firm", "no_search_write"]]);
      }
      const [seen, , report] = refused([{ capability: "merge_firm", reason }, { capability: "record_firm", reason: "it is fine" }]);
      expect(seen).toEqual([["record_firm", "exemption_refused"]]);
      expect(report).toContain("makes a search write the walk reads, so the entry exempts nothing");
    });
  });

  describe("a declaration in the handler (ctx.searchWriteNotOwed)", () => {
    const record = "await projection.project({ handle: ctx.db }, firm.entry(input));";
    const declaring = (merge: string) => fixture({ record_firm: record, merge_firm: merge });
    const snapshot = [SEARCH_ROW, row("record_firm", ["write"]), row("merge_firm", ["write"])];
    const composed = 'const out = await ctx.invoke(record_firm, input); ctx.searchWriteNotOwed("written_by_record_firm"); return out;';

    it("fails a capability whose record another writes through ctx.invoke until it declares so, as the pipeline refuses it", () => {
      expect(found(declaring("return ctx.invoke(record_firm, input);"), snapshot)).toEqual([["merge_firm", "no_search_write"]]);
      const verdict = checkSearchProjection({ files: declaring(composed), snapshot });
      expect(verdict.findings).toEqual([]);
      expect(verdict.exempt).toEqual([{ capability: "merge_firm", reason: "written_by_record_firm" }]);
      expect(verdict.report).toContain("but merge_firm (written_by_record_firm)");
      expect(checkSearchProjection({ files: declaring("return ctx.invoke(record_firm, input);"), snapshot }).report).toContain(
        "call ctx.searchWriteNotOwed(reason) in the handler",
      );
    });

    it("reads the declaration on the handler's context under any name and in a function it calls, and on no other receiver", () => {
      const named = new Map([["capabilities/crm/firm.ts", 'export const a = registry.define({ name: "rename_firm", handler: async (input, context) => { context.searchWriteNotOwed("note_only"); } });']]);
      expect(found(named)).toEqual([]);
      const helper = 'function skip(c) { c.searchWriteNotOwed("note_only"); }';
      expect(found(one("skip(ctx); return input;", helper))).toEqual([]);
      expect(found(one('other.searchWriteNotOwed("note_only"); return input;'))).toEqual([["rename_firm", "no_search_write"]]);
      expect(found(one('const { searchWriteNotOwed } = ctx; searchWriteNotOwed("note_only"); return input;'))).toEqual([["rename_firm", "no_search_write"]]);
    });

    it("leaves a handler that both writes and declares held to its write, and exempts a delete that declares", () => {
      const both = one(`if (input.name) { await ${PROJECT}; } else { ctx.searchWriteNotOwed("note_only"); } return input;`);
      const verdict = checkSearchProjection({ files: both, snapshot: WRITE });
      expect(verdict.findings).toEqual([]);
      expect(verdict.exempt).toEqual([]);
      expect(found(one(`ctx.searchWriteNotOwed("note_only"); await projection.project({ handle: pool }, firm.entry(input));`))).toEqual([["rename_firm", "another_unit"]]);
      expect(found(one('ctx.searchWriteNotOwed("already_gone"); return input;', "", "erase_firm"), ERASE)).toEqual([]);
    });

    it("refuses a declaration with no reason, and a notOwed entry for a capability that declares", () => {
      expect(found(one("ctx.searchWriteNotOwed(); return input;"))).toEqual([["rename_firm", "exemption_refused"], ["rename_firm", "no_search_write"]]);
      expect(found(one('ctx.searchWriteNotOwed(" "); return input;'))).toEqual([["rename_firm", "exemption_refused"], ["rename_firm", "no_search_write"]]);
      const verdict = checkSearchProjection({ files: declaring(composed), snapshot, notOwed: [{ capability: "merge_firm", reason: "it composes record_firm" }] });
      expect(verdict.findings.map((finding) => [finding.capability, finding.kind])).toEqual([["merge_firm", "exemption_refused"]]);
      expect(verdict.report).toContain("declares the search write not owed in the handler, so the entry exempts nothing");
    });
  });

  it("holds no read, no write on a type search does not name, and nothing where the app defines no search", () => {
    const files = fixture({ get_firm: "return input;", open_book: "return input;" });
    const verdict = checkSearchProjection({
      files,
      snapshot: [SEARCH_ROW, row("get_firm", ["read"]), row("open_book", ["write"], "crm.book")],
    });
    expect(verdict.capabilities).toEqual([]);
    expect(verdict.ok).toBe(true);
    const unsearched = checkSearchProjection({ files, snapshot: [row("rename_firm", ["write"])] });
    expect(unsearched.capabilities).toEqual([]);
    expect(unsearched.ok).toBe(true);
    // The row's declared type is the scope: the same non-projecting write under a type search does not name is never read.
    const renamed = checkSearchProjection({ files: one("return store(ctx.db).rename(input);"), snapshot: [SEARCH_ROW, row("rename_firm", ["write"], "crm.firm_note")] });
    expect(renamed).toMatchObject({ ok: true, capabilities: [] });
  });

  it("fails a row in scope whose define block the walk cannot read, and a snapshot that is no registry", () => {
    const missing = checkSearchProjection({ files: fixture({}), snapshot: [SEARCH_ROW, row("rename_firm", ["write"])] });
    expect(kinds(missing)).toEqual(["no_define_block"]);
    const computed = new Map([["capabilities/crm/firm.ts", "export const a = registry.define({ name: nameOf('firm'), handler: async () => undefined });"]]);
    const unresolved = checkSearchProjection({ files: computed, snapshot: [SEARCH_ROW, row("rename_firm", ["write"])] });
    expect(kinds(unresolved)).toEqual(["unresolved_name", "no_define_block"]);
    const listed = checkSearchProjection({ files: computed, snapshot: WRITE, factories: { "capabilities/crm/firm.ts nameOf('firm')": ["rename_firm"] } });
    expect(kinds(listed)).toEqual(["no_search_write"]);
    expect(kinds(checkSearchProjection({ files: fixture({}), snapshot: "not json" }))).toEqual(["not_a_registry"]);
  });

  describe("on the cross-domain-briefing example", () => {
    it("passes every write of its three record-holding domains, the ingested enquiry's among them", () => {
      const verdict = checkSearchProjection({ files: EXAMPLE, snapshot: SNAPSHOT });
      expect(verdict.findings).toEqual([]);
      expect(verdict.capabilities).toEqual(["archive_firm", "close_site", "erase_person", "record_enquiry", "record_firm", "record_person", "record_site", "record_sponsor"]);
      expect(verdict.ok).toBe(true);
    });

    it("fails once record_person stops projecting", () => {
      const files = edited("capabilities/contacts/person.ts", "await projection.project({ handle: ctx.db }, person.entry(row));", "");
      const verdict = checkSearchProjection({ files, snapshot: SNAPSHOT });
      expect(verdict.findings.map((finding) => [finding.capability, finding.kind])).toEqual([["record_person", "no_search_write"]]);
    });

    it("fails once erase_person projects where it removed, and once archive_firm marks its entry on another unit", () => {
      const erased = edited("capabilities/contacts/person.ts", "projection.remove({ handle: ctx.db }, person.record(row))", "projection.project({ handle: ctx.db }, person.entry(row))");
      expect(checkSearchProjection({ files: erased, snapshot: SNAPSHOT }).findings.map((finding) => [finding.capability, finding.kind])).toEqual([
        ["erase_person", "no_removal"],
      ]);
      const elsewhere = edited("capabilities/investors/firm.ts", "projection.markDeleted({ handle: ctx.db }", "projection.markDeleted({ handle: other }");
      expect(checkSearchProjection({ files: elsewhere, snapshot: SNAPSHOT }).findings.map((finding) => [finding.capability, finding.kind])).toEqual([
        ["archive_firm", "another_unit"],
      ]);
    });
  });
});

describe("checkSearchDeclarations", () => {
  const [firm, person, site, enquiry, sponsor] = SEARCHABLE;

  it("passes the example's declarations against its snapshot", () => {
    const verdict = checkSearchDeclarations({ snapshot: SNAPSHOT, declarations: SEARCHABLE });
    expect(verdict.findings).toEqual([]);
    expect(verdict.resource_types).toEqual(["clinical.site", "clinical.sponsor", "contacts.person", "investors.enquiry", "investors.firm"]);
    expect(searchableResourceTypes(SNAPSHOT)?.map((type) => type.resource_type)).toEqual(verdict.resource_types);
  });

  it("fails a resource type with no card renderer", () => {
    const { card: _card, ...bare } = firm;
    const verdict = checkSearchDeclarations({ snapshot: SNAPSHOT, declarations: [bare, person, site, enquiry, sponsor] });
    expect(verdict.findings.map((finding) => [finding.resource_type, finding.kind])).toEqual([["investors.firm", "no_card_renderer"]]);
    expect(verdict.report).toContain("investors.firm: its declaration has no card renderer");
    expect(verdict.report).toContain("CAP-14 (");
    expect(verdict.report).not.toContain("CAP-20");
  });

  it("fails a resource type with no deep link", () => {
    const verdict = checkSearchDeclarations({ snapshot: SNAPSHOT, declarations: [firm, person, { ...site, deep_link: undefined }, enquiry, sponsor] });
    expect(verdict.findings.map((finding) => [finding.resource_type, finding.kind])).toEqual([["clinical.site", "no_deep_link"]]);
    expect(verdict.report).toContain("clinical.site: its declaration has no deep link");
  });

  it("fails a type declared outside the builder, though it names a renderer and a link", () => {
    const hand = { resource_type: "investors.firm", read_scope: firm.read_scope, data_class: firm.data_class, shared_keys: firm.shared_keys, card: firm.card, deep_link: firm.deep_link };
    expect(kinds(checkSearchDeclarations({ snapshot: SNAPSHOT, declarations: [hand, person, site, enquiry, sponsor] }))).toEqual(["outside_the_builder"]);
  });

  it("fails a type the snapshot names with no declaration, as a stale snapshot leaves it", () => {
    const verdict = checkSearchDeclarations({ snapshot: SNAPSHOT, declarations: [firm, person, enquiry, sponsor] });
    expect(verdict.findings.map((finding) => [finding.resource_type, finding.kind])).toEqual([["clinical.site", "undeclared"]]);
    expect(verdict.report).toContain("CAP-14 (");
  });

  it("fails a declaration the snapshot does not name, and one named twice", () => {
    const trimmed = SNAPSHOT.map((capability) =>
      capability.search === null
        ? capability
        : { ...capability, search: { ...capability.search, resource_types: capability.search.resource_types.filter((type) => type.resource_type !== "clinical.site") } },
    );
    expect(checkSearchDeclarations({ snapshot: trimmed, declarations: SEARCHABLE }).findings.map((finding) => [finding.resource_type, finding.kind])).toEqual([
      ["clinical.site", "not_in_snapshot"],
    ]);
    expect(kinds(checkSearchDeclarations({ snapshot: SNAPSHOT, declarations: [...SEARCHABLE, firm] }))).toEqual(["declared_twice"]);
  });

  it("fails a snapshot with a second search, citing the rule that an app defines at most one", () => {
    const second = [...SNAPSHOT, { ...SNAPSHOT.find((capability) => capability.search !== null), name: "search_notes" }];
    const verdict = checkSearchDeclarations({ snapshot: second, declarations: SEARCHABLE });
    expect(verdict.findings.map((finding) => finding.kind)).toContain("second_search");
    const message = verdict.findings.find((finding) => finding.kind === "second_search")?.message ?? "";
    expect(message).toContain("2 capabilities that declare search (search_records, search_notes)");
    expect(message).toContain("CAP-20 (");
    // Only the second search cites CAP-20: no other finding claims that rule.
    expect(verdict.findings.filter((finding) => finding.kind !== "second_search").every((finding) => !finding.message.includes("CAP-20"))).toBe(true);
  });

  it("fails a snapshot edited by hand: a fact that differs from the declaration", () => {
    const widened = SNAPSHOT.map((capability) =>
      capability.search === null
        ? capability
        : {
            ...capability,
            search: {
              ...capability.search,
              resource_types: capability.search.resource_types.map((type) =>
                type.resource_type === "clinical.site"
                  ? { ...type, read_scope: "briefing:firm.read", data_class: "internal" as const }
                  : type.resource_type === "contacts.person"
                    ? { ...type, visibility: null, key_kinds: ["email"] }
                    : type,
              ),
            },
          },
    );
    const verdict = checkSearchDeclarations({ snapshot: widened, declarations: SEARCHABLE });
    expect(new Set(kinds(verdict))).toEqual(new Set(["fact_differs"]));
    expect(verdict.findings).toHaveLength(4);
    expect(verdict.report).toContain('clinical.site: its declaration gives read_scope "briefing:site.read" and the snapshot records "briefing:firm.read"');
    expect(verdict.report).toContain("contacts.person: its declaration gives visibility \"contacts.book\" and the snapshot records null");
  });

  it("fails declarations handed in beside a snapshot that defines no search, and a snapshot that is no registry", () => {
    const unsearched = SNAPSHOT.filter((capability) => capability.search === null);
    expect(kinds(checkSearchDeclarations({ snapshot: unsearched, declarations: SEARCHABLE }))).toEqual(["no_search"]);
    expect(checkSearchDeclarations({ snapshot: unsearched, declarations: [] }).ok).toBe(true);
    expect(kinds(checkSearchDeclarations({ snapshot: "not json", declarations: [] }))).toEqual(["not_a_registry"]);
  });
});
