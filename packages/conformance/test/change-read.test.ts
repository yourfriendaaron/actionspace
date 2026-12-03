/**
 * An adopter of the change read (`CAP-29`, `DATA-24`) passes every repository
 * check. The repository is built in memory from the reference adoption,
 * `packages/kernel-fixture`: its own registry (`defineListChanges` beside its
 * list and writes) serialized as the snapshot and matrix, its capability
 * source for the walk, the PostgreSQL example app's migrations with
 * runtime-pg's rendered change-marks migration and the fixture's own, and a
 * role split carrying the statements `changeMarksTableGrants` renders. So the
 * reference adoption cannot regress against the pack, nor the pack against it.
 * The same adopter with a search over its invoices (`CAP-20`), `defineSearch`
 * on the fixture's registry with runtime-pg's search migration and
 * `searchTableGrants`, passes too, visibility activated or not.
 */

import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { defineSearch, searchResourceType } from "@yourfriendaaron/capability";
import {
  createInvoicesRegistry,
  INVOICE_RESOURCE_TYPE,
  INVOICES_READ_SCOPE,
} from "../../kernel-fixture/src/capabilities/invoices/invoices.js";
import { renderChangeMarksMigration } from "../../runtime-pg/src/change-marks.js";
import { changeMarksTableGrants, searchTableGrants } from "../../runtime-pg/src/grants.js";
import { renderSearchMigration } from "../../runtime-pg/src/search.js";
import { checkRepository, repositoryTree } from "../src/index.js";

const root = new URL("../../../", import.meta.url);
const example = new URL("packages/capability/src/examples/postgresql-app/", root);
const fixture = new URL("packages/kernel-fixture/", root);
const sqlIn = (dir: URL): [string, string][] =>
  readdirSync(dir)
    .filter((file) => file.endsWith(".sql"))
    .sort()
    .map((file) => [file, readFileSync(new URL(file, dir), "utf8")]);

const registry = createInvoicesRegistry({ read: async () => ({ cursor: "0", changed: [] }) });

const APP = "apps/invoices";
/**
 * A finding of any check but `checkAppsDeclared`: this tree holds one app and
 * no kernel, so it writes no declarations (`ARCH-26`), and an adopter's
 * warn-first read reports that one as a warning (`WF-19a`).
 */
const declared = (finding: { check: string }): boolean => finding.check !== "checkAppsDeclared";
const files: Record<string, string> = {
  "pnpm-workspace.yaml": 'packages:\n  - "apps/*"\n  - "packages/*"\n',
  [`${APP}/capability-snapshot.json`]: JSON.stringify(registry.serialize(), null, 2),
  [`${APP}/surface-matrix.json`]: JSON.stringify(registry.surfaceMatrix(), null, 2),
  [`${APP}/README.md`]: [
    "# invoices",
    "",
    ...["list_invoices", "create_invoice", "list_invoice_audit", "record_invoice_audit"].map(
      (name) => `- \`${name}\` is off mcp, job and cli: CAP-15 (a), the fixture's one screen calls it over rest.`,
    ),
    "- `list_changes` is off mcp, job and cli: CAP-15 (d), the design system's live layer polls it over rest.",
    "",
  ].join("\n"),
  [`${APP}/SECURITY.md`]: [
    "# Security addendum: invoices",
    "## Data classification",
    "Invoice amounts and purchase-order references.",
    "## Deletion procedure",
    "Invoices are kept for the retention period, then removed.",
    "## Restore test",
    "No production database.",
    "",
  ].join("\n\n"),
};
for (const [file, sql] of sqlIn(new URL("migrations/", example))) files[`${APP}/migrations/${file}`] = sql;
files[`${APP}/migrations/0002_change_marks.sql`] = renderChangeMarksMigration();
for (const [file, sql] of sqlIn(new URL("migrations/", fixture))) files[`${APP}/migrations/${file}`] = sql;
// `access.ts` declares the kernel's capability into the kernel's registry, not this app's.
const SOURCE = "src/capabilities/invoices/invoices.ts";
files[`${APP}/${SOURCE}`] = readFileSync(new URL(SOURCE, fixture), "utf8");
files[`${APP}/migrations/role-split.sql`] = [
  readFileSync(new URL("role-split.sql", example), "utf8"),
  "CREATE ROLE example_changes_runtime NOLOGIN;",
  "CREATE ROLE example_change_mark_prune NOLOGIN;",
  "ALTER SCHEMA changes OWNER TO example_migration_owner;",
  "ALTER TABLE changes.change_marks OWNER TO example_migration_owner;",
  "ALTER TABLE changes.change_mark_watermark OWNER TO example_migration_owner;",
  ...changeMarksTableGrants({
    // The writes are billing's; purchasing is no domain of this registry.
    writers: ["example_billing_runtime"],
    reader: "example_changes_runtime",
    prune: "example_change_mark_prune",
  }).map((statement) => `${statement};`),
  "",
].join("\n");

describe("an adopter of the change read, as kernel-fixture adopts it", () => {
  it("passes every repository check", async () => {
    const verdict = await checkRepository(repositoryTree(files), { today: "2026-10-11" });
    expect(verdict.findings.filter(declared)).toEqual([]);
  });

  it("passes with visibility activated, where the change read alone declares none (CAP-19, CAP-29)", async () => {
    // Every other row attests an opt-out, which activates visibility; the registry refuses the change read one.
    const optOut = { none: true, reason: "every invoice is visible to every signed-in member", reattest_by: "2027-01-01" };
    const rows = (registry.serialize() as unknown as Record<string, unknown>[]).map((row) => (row["watch"] === null ? { ...row, visibility: optOut } : row));
    expect(rows.filter((row) => row["visibility"] === null).map((row) => row["name"])).toEqual(["list_changes"]);
    const activated = { ...files, [`${APP}/capability-snapshot.json`]: JSON.stringify(rows, null, 2) };
    const verdict = await checkRepository(repositoryTree(activated), { today: "2026-10-11" });
    expect(verdict.findings.filter(declared)).toEqual([]);
  });
});

// The same adopter with the app's search over its invoices (`CAP-20`): `defineSearch` registers it on the
// fixture's registry, runtime-pg renders its migration and the grants `searchTableGrants` gives billing's writer.
const searched = createInvoicesRegistry({ read: async () => ({ cursor: "0", changed: [] }) });
const invoiceSearch = searchResourceType<{ id: string; reference: string; updated_at: Date }>({
  resource_type: INVOICE_RESOURCE_TYPE,
  read_scope: INVOICES_READ_SCOPE,
  data_class: "internal",
  row_id: (record) => record.id,
  updated_at: (record) => record.updated_at,
  card: (record) => ({ title: record.reference, card_text: record.reference, render_data: {} }),
  deep_link: (record) => `/invoices/${record.id}`,
});
const searchOptions = {
  today: "2026-10-11",
  apps: {
    invoices: {
      searchDeclarations: [invoiceSearch],
      searchProjection: {
        // The fixture's source is read as committed, and the fixture defines no search, so its writer projects nothing.
        notOwed: [{ capability: "create_invoice", reason: "kernel-fixture defines no search; this adopter adds one over its invoices to read the search row" }],
      },
    },
  },
};
defineSearch({
  resource_types: [invoiceSearch],
  search: {
    legs: [{ name: "keyword", reasons: ["keyword"], rank: () => undefined }],
    search: async (_tx, input) => ({ items: [], page: input.page ?? 1, page_size: input.page_size ?? 10, more: false }),
  },
  registry: searched,
});
const searchRow = (searched.serialize() as unknown as Record<string, unknown>[]).find((row) => row["search"] !== null);
const searchFiles: Record<string, string> = {
  ...files,
  [`${APP}/capability-snapshot.json`]: JSON.stringify(searched.serialize(), null, 2),
  [`${APP}/surface-matrix.json`]: JSON.stringify(searched.surfaceMatrix(), null, 2),
  [`${APP}/migrations/0004_search.sql`]: renderSearchMigration({ embeddingWidth: 1536 }),
  [`${APP}/migrations/role-split.sql`]: [
    files[`${APP}/migrations/role-split.sql`],
    "CREATE ROLE example_search_runtime NOLOGIN;",
    "CREATE ROLE example_search_reader NOLOGIN;",
    "ALTER SCHEMA search OWNER TO example_migration_owner;",
    "ALTER TABLE search.resource_types OWNER TO example_migration_owner;",
    "ALTER TABLE search.search_entries OWNER TO example_migration_owner;",
    "ALTER TABLE search.shared_keys OWNER TO example_migration_owner;",
    ...searchTableGrants({
      search: "example_search_runtime",
      domains: [{ role: "example_billing_runtime", resource_types: [INVOICE_RESOURCE_TYPE] }],
    }).map((statement) => `${statement};`),
    "GRANT USAGE ON SCHEMA search TO example_search_reader;",
    "GRANT SELECT ON TABLE search.resource_types, search.search_entries, search.shared_keys TO example_search_reader;",
    "",
  ].join("\n"),
};

describe("an adopter of the change read and the search, as kernel-fixture adopts the one beside the other", () => {
  it("registers the search as defineSearch builds it", () => {
    expect(searchRow).toMatchObject({ name: "search_records", visibility: null, side_effects: ["read"] });
  });

  it("passes every repository check", async () => {
    const verdict = await checkRepository(repositoryTree(searchFiles), searchOptions);
    expect(verdict.findings.filter(declared)).toEqual([]);
  });

  it("passes with visibility activated, where the change read and the search alone declare none (CAP-19, CAP-20, CAP-29)", async () => {
    const optOut = { none: true, reason: "every invoice is visible to every signed-in member", reattest_by: "2027-01-01" };
    // Every row the app's own source defines attests an opt-out; the registry refuses the change read and the search one.
    const rows = (searched.serialize() as unknown as Record<string, unknown>[]).map((row) =>
      row["watch"] === null && row["search"] === null ? { ...row, visibility: optOut } : row,
    );
    expect(rows.filter((row) => row["visibility"] === null).map((row) => row["name"])).toEqual(["list_changes", "search_records"]);
    const activated = { ...searchFiles, [`${APP}/capability-snapshot.json`]: JSON.stringify(rows, null, 2) };
    const verdict = await checkRepository(repositoryTree(activated), searchOptions);
    expect(verdict.findings.filter(declared)).toEqual([]);

    // The same row without its search declaration is an ordinary capability: it owes a visibility and a define block.
    const plain = rows.map((row) => (row["name"] === "search_records" ? { ...row, search: null } : row));
    const refused = await checkRepository(
      repositoryTree({ ...activated, [`${APP}/capability-snapshot.json`]: JSON.stringify(plain, null, 2) }),
      { ...searchOptions, apps: { invoices: { ...searchOptions.apps.invoices, searchDeclarations: [] } } },
    );
    const named = refused.findings.filter((finding) => finding.message.includes("search_records"));
    expect(named.map((finding) => finding.check).sort()).toEqual(["checkSourceReach", "checkVisibilityOption"]);
  });
});
