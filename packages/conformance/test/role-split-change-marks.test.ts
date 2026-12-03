/**
 * `checkRoleSplit` over the library's example app with a changes domain:
 * runtime-pg's rendered change-marks migration and the statements
 * `changeMarksTableGrants` renders for two writing domains, the change read's
 * role and the prune's pass, and each grant wider than those is refused
 * (`DATA-05a`, `CAP-29`).
 */

import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderChangeMarksMigration } from "../../runtime-pg/src/change-marks.js";
import { changeMarksTableGrants, notificationTableGrants } from "../../runtime-pg/src/grants.js";
import { renderNotificationsMigration } from "../../runtime-pg/src/notifications.js";
import type { MigrationSource } from "../src/migrations.js";
import { checkRoleSplit, readSql } from "../src/role-split.js";
import type { RoleSplitInput } from "../src/role-split.js";
import { expectCites } from "./corpus.js";

const root = new URL("../../../", import.meta.url);
const example = new URL("packages/capability/src/examples/postgresql-app/", root);
const MIGRATIONS: MigrationSource[] = readdirSync(new URL("migrations/", example))
  .filter((file) => file.endsWith(".sql"))
  .sort()
  .map((file) => ({ file, sql: readFileSync(new URL(`migrations/${file}`, example), "utf8") }));
const ROLE_SPLIT = readFileSync(new URL("role-split.sql", example), "utf8");

const CHANGE_MIGRATIONS: MigrationSource[] = [...MIGRATIONS, { file: "0002_change_marks.sql", sql: renderChangeMarksMigration() }];
const GRANTS = changeMarksTableGrants({
  writers: ["example_billing_runtime", "example_purchasing_runtime"],
  reader: "example_changes_runtime",
  prune: "example_change_mark_prune",
});
const SPLIT = [
  ROLE_SPLIT,
  "CREATE ROLE example_changes_runtime NOLOGIN;",
  "CREATE ROLE example_change_mark_prune NOLOGIN;",
  "ALTER SCHEMA changes OWNER TO example_migration_owner;",
  "ALTER TABLE changes.change_marks OWNER TO example_migration_owner;",
  "ALTER TABLE changes.change_mark_watermark OWNER TO example_migration_owner;",
  ...GRANTS.map((statement) => `${statement};`),
].join("\n");
const DOMAINS = ["billing", "purchasing", "changes"];
const app = (split: string, more: Partial<RoleSplitInput> = {}) =>
  checkRoleSplit({ roleSplit: { file: "role-split.sql", sql: split }, migrations: CHANGE_MIGRATIONS, domains: DOMAINS, ...more });
const withChanges = (sql = "", more: Partial<RoleSplitInput> = {}) => app(`${SPLIT}\n${sql}`, more);
const kinds = (verdict: { findings: { kind: string }[] }) => verdict.findings.map((finding) => finding.kind);
const messages = (verdict: { findings: { message: string }[] }) => verdict.findings.map((finding) => finding.message).join("\n");

/** The app with a notifications domain beside the changes domain, rendered by notificationTableGrants, plus `sql`. */
function withNotifications(sql = ""): ReturnType<typeof checkRoleSplit> {
  const notifications = notificationTableGrants({
    notifications: "example_notifications_runtime",
    reader: "example_notifications_reader",
    domains: ["example_billing_runtime", "example_purchasing_runtime"],
    drain: "example_notification_drain",
    prune: "example_notification_prune",
  });
  const split = [
    SPLIT,
    "CREATE ROLE example_notifications_runtime NOLOGIN;",
    "CREATE ROLE example_notifications_reader NOLOGIN;",
    "CREATE ROLE example_notification_drain NOLOGIN;",
    "CREATE ROLE example_notification_prune NOLOGIN;",
    "ALTER SCHEMA notifications OWNER TO example_migration_owner;",
    "ALTER TABLE notifications.notifications OWNER TO example_migration_owner;",
    "ALTER TABLE notifications.preferences OWNER TO example_migration_owner;",
    ...notifications.map((statement) => `${statement};`),
    sql,
  ].join("\n");
  return checkRoleSplit({
    roleSplit: { file: "role-split.sql", sql: split },
    migrations: [...CHANGE_MIGRATIONS, { file: "0003_notifications.sql", sql: renderNotificationsMigration() }],
    domains: [...DOMAINS, "notifications"],
  });
}

/** One finding of `kind` under `DATA-05a` whose message carries `text`. */
function expectRefused(verdict: ReturnType<typeof checkRoleSplit>, text: string, kind = "two_schemas"): void {
  expect(kinds(verdict)).toEqual([kind]);
  expect(messages(verdict)).toContain(text);
  expectCites(messages(verdict), "change-mark grant finding", ["DATA-05a"]);
}

describe("checkRoleSplit and the change-mark grants", () => {
  it("renders the statements this file holds the check to", () => {
    expect(GRANTS.filter((statement) => statement.includes("TO example_billing_runtime"))).toEqual([
      "GRANT USAGE ON SCHEMA changes TO example_billing_runtime",
      "GRANT USAGE ON SEQUENCE changes.change_marks_id_seq TO example_billing_runtime",
      "GRANT INSERT (resource_type) ON TABLE changes.change_marks TO example_billing_runtime",
    ]);
  });

  it("reads the rendered change-marks migration without a refusal", () => {
    expect(readSql(CHANGE_MIGRATIONS).undecided).toEqual([]);
  });

  it("passes two writing domains' INSERT (resource_type), the change read's column SELECT and the prune's", () => {
    const verdict = withChanges();
    expect(verdict.findings).toEqual([]);
    expect(verdict.ok).toBe(true);
  });

  it("passes a domain runtime role that holds both the notification and the change-mark grants", () => {
    expect(withNotifications().findings).toEqual([]);
  });

  // The bug: the change-mark rule counted no write in the notifications schema, so the notifications runtime role, whose set_notification_preference leaves a mark, was refused for the mark INSERT.
  it("passes the notifications runtime role's mark INSERT: its preference writes are a domain's writes", () => {
    const marks = changeMarksTableGrants({ writers: ["example_notifications_runtime"], reader: "example_changes_runtime", prune: "example_change_mark_prune" })
      .filter((statement) => statement.includes("TO example_notifications_runtime"))
      .map((statement) => `${statement};`);
    expect(marks).toContain("GRANT INSERT (resource_type) ON TABLE changes.change_marks TO example_notifications_runtime;");
    expect(withNotifications(marks.join("\n")).findings).toEqual([]);
  });

  it("reports the notifications read-only role's mark INSERT: it writes no domain", () => {
    expectRefused(
      withNotifications("GRANT INSERT (resource_type) ON TABLE changes.change_marks TO example_notifications_reader;"),
      "the role example_notifications_reader holds table grants in changes and notifications",
    );
  });

  // Catches the drain or the prune, which write no preference and run outside the pipeline, passing with a mark grant.
  it("reports the notification drain's and prune's mark INSERT: they write no preference", () => {
    for (const role of ["example_notification_drain", "example_notification_prune"]) {
      expectRefused(
        withNotifications(`GRANT INSERT (resource_type) ON TABLE changes.change_marks TO ${role};`),
        `the role ${role} holds table grants in changes and notifications`,
      );
    }
  });

  it("reports a writing domain role that reads or deletes a mark, or touches the watermark", () => {
    for (const [grant, held] of [
      ["SELECT ON TABLE changes.change_marks", "SELECT on changes.change_marks"],
      ["SELECT (resource_type, xid) ON TABLE changes.change_marks", "SELECT on changes.change_marks"],
      ["DELETE ON TABLE changes.change_marks", "DELETE on changes.change_marks"],
      ["UPDATE (resource_type) ON TABLE changes.change_marks", "UPDATE on changes.change_marks"],
      ["SELECT (pruned_below), UPDATE (pruned_below) ON TABLE changes.change_mark_watermark", "SELECT, UPDATE on changes.change_mark_watermark"],
    ] as const) {
      expectRefused(withChanges(`GRANT ${grant} TO example_billing_runtime;`), `the role example_billing_runtime holds ${held}`);
    }
  });

  it("reports a writing domain role's whole-table INSERT, or its INSERT of a column the table fills", () => {
    expectRefused(
      withChanges("GRANT INSERT ON TABLE changes.change_marks TO example_billing_runtime;"),
      "holds INSERT on the whole of changes.change_marks",
    );
    expectRefused(
      withChanges("GRANT INSERT (xid, at) ON TABLE changes.change_marks TO example_purchasing_runtime;"),
      "holds INSERT (at, xid) on changes.change_marks",
    );
  });

  it("reports a writing domain role that reaches the prune's grants through a membership", () => {
    expectRefused(
      withChanges("GRANT example_change_mark_prune TO example_billing_runtime;"),
      "the role example_billing_runtime holds DELETE on changes.change_marks and SELECT on changes.change_marks",
    );
  });

  it("reports a read-only role's mark INSERT: the grant is a writing runtime role's", () => {
    expectRefused(
      withChanges("GRANT INSERT (resource_type) ON TABLE changes.change_marks TO example_billing_reader;"),
      "the role example_billing_reader holds table grants in billing and changes",
    );
  });

  it("reports the change read's role or the prune's holding a grant in a domain beside the marks", () => {
    // A reported role is no role of the changes domain, so the prune's absence is reported too.
    const prune = withChanges("GRANT SELECT, INSERT ON TABLE billing.invoices TO example_change_mark_prune;");
    expect(kinds(prune)).toEqual(["two_schemas", "domain_role_missing"]);
    expect(messages(prune)).toContain("the role example_change_mark_prune holds DELETE on changes.change_marks");
    expect(messages(prune)).toContain('the domain "changes" has one role');
    expectRefused(
      withChanges("GRANT SELECT ON TABLE billing.invoices TO example_changes_runtime;"),
      "the role example_changes_runtime holds table grants in billing and changes",
    );
  });

  it("admits nothing where the registry names no changes domain", () => {
    const verdict = withChanges("", { domains: ["billing", "purchasing"] });
    expect(kinds(verdict)).toContain("two_schemas");
    expect(messages(verdict)).toContain("the role example_billing_runtime holds table grants in billing and changes");
  });
});
