/**
 * The cross-domain-briefing example held to the checks an adopter's app is:
 * `checkRoleSplit` with its search runtime role and relationship tables named
 * (`DATA-05a`, `DATA-01a`), `checkRowLevelSecurity` over its registry
 * (`DATA-21a`), `checkMigrations` over its committed files, the rendered
 * search migration among them, and `briefingTypesVerdict` and
 * `playbookCallsVerdict` over its playbooks. Each check is also shown to bite
 * on this app.
 */

import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createBriefing } from "../../capability/src/examples/cross-domain-briefing/app.js";
import { BOOK_RELATIONSHIPS } from "../../capability/src/examples/cross-domain-briefing/authz/visibility.js";
import { ROLES } from "../../capability/src/examples/cross-domain-briefing/db/roles.js";
import { checkMigrations } from "../src/migrations.js";
import { briefingTypesVerdict, playbookCallsVerdict } from "../src/playbooks.js";
import type { MigrationSource } from "../src/migrations.js";
import { checkRoleSplit, registryDomains } from "../src/role-split.js";
import type { RoleSplitInput } from "../src/role-split.js";
import { checkRowLevelSecurity } from "../src/row-level-security.js";

const example = new URL("../../capability/src/examples/cross-domain-briefing/", import.meta.url);
const MIGRATIONS: MigrationSource[] = readdirSync(new URL("migrations/", example))
  .filter((file) => file.endsWith(".sql"))
  .sort()
  .map((file) => ({ file, sql: readFileSync(new URL(`migrations/${file}`, example), "utf8") }));
const ROLE_SPLIT = readFileSync(new URL("role-split.sql", example), "utf8");

/** The app's registry snapshot. The search ports are never called: a snapshot reads declarations. */
const BRIEFING = createBriefing({
  projection: { project: async () => undefined, markDeleted: async () => 0, remove: async () => 0 },
  search: {
    legs: [{ name: "keyword", reasons: ["keyword", "trigram"], rank: () => undefined }],
    search: async () => ({ items: [], page: 1, page_size: 10, more: false }),
  },
});
const SNAPSHOT = BRIEFING.registry.serialize();
const PLAYBOOKS = BRIEFING.playbooks.serialize();
const DOMAINS = registryDomains(SNAPSHOT);
const RELATIONSHIP_TABLES = [...new Set(BOOK_RELATIONSHIPS.map((relation) => relation.table))];

const roleSplit = (sql = ROLE_SPLIT, more: Partial<RoleSplitInput> = {}) =>
  checkRoleSplit({
    roleSplit: { file: "role-split.sql", sql },
    migrations: MIGRATIONS,
    domains: DOMAINS,
    relationshipTables: RELATIONSHIP_TABLES,
    searchRuntimeRole: ROLES.search,
    ...more,
  });
const rowLevelSecurity = (migrations: readonly MigrationSource[] = MIGRATIONS) =>
  checkRowLevelSecurity({ snapshot: SNAPSHOT, roleSplit: { file: "role-split.sql", sql: ROLE_SPLIT }, migrations });
const kinds = (verdict: { findings: { kind: string }[] }) => verdict.findings.map((finding) => finding.kind);

describe("the cross-domain-briefing example", () => {
  it("names its five domains and its two relationship tables from its own declarations", () => {
    expect(DOMAINS).toEqual(["briefings", "clinical", "contacts", "investors", "search"]);
    expect(RELATIONSHIP_TABLES.sort()).toEqual(["contacts.book_members", "contacts.books"]);
  });

  it("passes checkRoleSplit with its real role split, its search runtime role and its relationship tables", () => {
    const verdict = roleSplit();
    expect(verdict.findings).toEqual([]);
    expect(verdict.ok).toBe(true);
  });

  it("passes checkRoleSplit with runtime-pg's control tables beside its own", () => {
    const controlDir = new URL("../../runtime-pg/migrations/", import.meta.url);
    const control = readdirSync(controlDir)
      .filter((file) => file.endsWith(".sql"))
      .sort()
      .map((file) => ({ file: `runtime/${file}`, sql: readFileSync(new URL(file, controlDir), "utf8") }));
    expect(roleSplit(ROLE_SPLIT, { migrations: [...control, ...MIGRATIONS] }).findings).toEqual([]);
  });

  it("fails the role split once the search runtime role reads a domain table that holds no relationship", () => {
    const wider = roleSplit(`${ROLE_SPLIT}\nGRANT SELECT ON TABLE contacts.people TO ${ROLES.search};`);
    expect(kinds(wider)).toEqual(["two_schemas"]);
    const unnamed = roleSplit(ROLE_SPLIT, { relationshipTables: ["contacts.book_members"] });
    expect(new Set(kinds(unnamed))).toEqual(new Set(["two_schemas"]));
    const another = roleSplit(`${ROLE_SPLIT}\nGRANT SELECT ON TABLE clinical.sites TO ${ROLES.investors};`);
    expect(kinds(another)).toContain("two_schemas");
  });

  it("passes checkRowLevelSecurity: the book a capability declares visibility for is under a policy that binds every granted role", () => {
    const verdict = rowLevelSecurity();
    // A staged draft is its owner's: the second resource type a capability declares visibility for.
    expect(verdict.resources).toEqual(["briefings.draft", "contacts.book"]);
    expect(verdict.findings).toEqual([]);
    expect(verdict.ok).toBe(true);
  });

  it("fails row-level security once the book's table loses it", () => {
    const [initial, ...rest] = MIGRATIONS;
    if (initial === undefined) throw new Error("the example has no migration");
    const disabled = { ...initial, sql: initial.sql.replace("ALTER TABLE contacts.books ENABLE ROW LEVEL SECURITY;", "") };
    expect(disabled.sql).not.toBe(initial.sql);
    expect(kinds(rowLevelSecurity([disabled, ...rest]))).toEqual(["not_enabled"]);
  });

  it("fails row-level security once the drafts table loses it", () => {
    const disabled = MIGRATIONS.map((source) => ({ ...source, sql: source.sql.replace("ALTER TABLE briefings.drafts ENABLE ROW LEVEL SECURITY;", "") }));
    expect(disabled.some((source, index) => source.sql !== MIGRATIONS[index]?.sql)).toBe(true);
    expect(kinds(rowLevelSecurity(disabled))).toEqual(["not_enabled"]);
  });

  it("passes checkMigrations on its committed files, the rendered search migration among them", () => {
    expect(MIGRATIONS.map((source) => source.file)).toEqual(["0000_initial.sql", "0001_search.sql", "0002_filters_and_links.sql", "0003_playbooks.sql", "0004_briefings.sql", "0005_sender_email_normalised.sql"]);
    const verdict = checkMigrations(MIGRATIONS, { others: readdirSync(new URL("migrations/", example)) });
    expect(verdict.findings).toEqual([]);
    expect(checkMigrations(MIGRATIONS.slice(1)).findings).toEqual([]);
  });

  it("passes briefingTypesVerdict: each briefing type has its one playbook", () => {
    const verdict = briefingTypesVerdict({ briefing_types: BRIEFING.playbooks.briefing_types, playbooks: PLAYBOOKS });
    expect(verdict.findings).toEqual([]);
    expect(verdict.table).toEqual([
      { briefing_type: "investor_enquiry", playbooks: 1 },
      { briefing_type: "first_contact", playbooks: 1 },
    ]);
  });

  it("fails a briefing type the app adds with no playbook", () => {
    const verdict = briefingTypesVerdict({ briefing_types: [...BRIEFING.playbooks.briefing_types, "press_request"], playbooks: PLAYBOOKS });
    expect(verdict.ok).toBe(false);
    expect(verdict.findings.map((finding) => [finding.briefing_type, finding.kind])).toEqual([["press_request", "no_playbook"]]);
  });

  it("passes playbookCallsVerdict: each key kind a playbook starts from is filtered on by a capability in its domains", () => {
    const verdict = playbookCallsVerdict({ snapshot: SNAPSHOT, playbooks: PLAYBOOKS });
    expect(verdict.findings).toEqual([]);
    expect(verdict.calls.filter((row) => row.briefing_type === "investor_enquiry")).toEqual([
      { briefing_type: "investor_enquiry", key_kind: "city", capabilities: ["list_firms", "list_people", "list_sites"] },
      { briefing_type: "investor_enquiry", key_kind: "country", capabilities: ["list_firms", "list_people", "list_sites"] },
      { briefing_type: "investor_enquiry", key_kind: "email", capabilities: ["list_enquiries", "list_people"] },
      { briefing_type: "investor_enquiry", key_kind: "email_domain", capabilities: ["list_firms", "list_people"] },
    ]);
  });

  it("fails a playbook that names a key kind no capability in its domains filters on, or a domain the registry lacks", () => {
    const [enquiry, contact] = PLAYBOOKS;
    if (enquiry === undefined || contact === undefined) throw new Error("the example declares two playbooks");
    // A registry id is a key kind no list of the app filters on.
    const unfiltered = playbookCallsVerdict({ snapshot: SNAPSHOT, playbooks: [{ ...enquiry, starts_from: [...enquiry.starts_from, "registry_id"] }, contact] });
    expect(unfiltered.findings.map((finding) => [finding.briefing_type, finding.kind])).toEqual([["investor_enquiry", "key_kind_unfiltered"]]);
    // An address is filtered on in contacts and investors: with the clinical domain alone in scope, it starts no call.
    const narrowed = playbookCallsVerdict({ snapshot: SNAPSHOT, playbooks: [{ ...enquiry, domains: ["clinical"], starts_from: ["city", "email"] }] });
    expect(narrowed.findings.map((finding) => finding.message)).toEqual([
      expect.stringContaining('starts from the key kind "email", and no read capability in its domains (clinical) filters on it'),
    ]);
    // An enquiry is ingested text in the investors domain: a playbook with that domain in scope owes its budget.
    const unbudgeted = playbookCallsVerdict({ snapshot: SNAPSHOT, playbooks: [{ ...contact, ingested_budget: null }] });
    expect(unbudgeted.findings.map((finding) => [finding.briefing_type, finding.kind])).toEqual([["first_contact", "no_ingested_budget"]]);
    expect(unbudgeted.report).toContain("investors.enquiry");
    const unknown = playbookCallsVerdict({ snapshot: SNAPSHOT, playbooks: [{ ...contact, domains: [...contact.domains, "billing"] }] });
    expect(unknown.findings.map((finding) => [finding.briefing_type, finding.kind])).toEqual([["first_contact", "unknown_domain"]]);
  });

  it("fails checkMigrations once a foreign key of its own loses its index", () => {
    const [initial, ...rest] = MIGRATIONS;
    if (initial === undefined) throw new Error("the example has no migration");
    const bare = { ...initial, sql: initial.sql.replace(/CREATE (UNIQUE )?INDEX idx_people_book_id[^;]*;/g, "") };
    expect(checkMigrations([bare, ...rest]).findings.length).toBeGreaterThan(0);
  });
});
