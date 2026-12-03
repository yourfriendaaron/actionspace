/**
 * `checkRoleSplit` over the library's example app with a notifications
 * domain: runtime-pg's rendered notifications migration and the statements
 * `notificationTableGrants` renders for two staging domains pass, and each
 * grant wider than those is refused (`DATA-05a`, `NTF-08`). The `NTF-06` and
 * `NTF-08` cases run with the notifications schema as a registry domain and
 * as a control schema.
 */

import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { notificationTableGrants, searchTableGrants } from "../../runtime-pg/src/grants.js";
import { notificationsTables, renderNotificationsMigration } from "../../runtime-pg/src/notifications.js";
import { renderSearchMigration } from "../../runtime-pg/src/search.js";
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

const NOTIFICATION_MIGRATIONS: MigrationSource[] = [...MIGRATIONS, { file: "0002_notifications.sql", sql: renderNotificationsMigration() }];
const GRANTS = notificationTableGrants({
  notifications: "example_notifications_runtime",
  reader: "example_notifications_reader",
  domains: ["example_billing_runtime", "example_purchasing_runtime"],
  drain: "example_notification_drain",
  prune: "example_notification_prune",
});
const SPLIT = [
  ROLE_SPLIT,
  "CREATE ROLE example_notifications_runtime NOLOGIN;",
  "CREATE ROLE example_notifications_reader NOLOGIN;",
  "CREATE ROLE example_notification_drain NOLOGIN;",
  "CREATE ROLE example_notification_prune NOLOGIN;",
  "ALTER SCHEMA notifications OWNER TO example_migration_owner;",
  "ALTER TABLE notifications.notifications OWNER TO example_migration_owner;",
  "ALTER TABLE notifications.preferences OWNER TO example_migration_owner;",
  ...GRANTS.map((statement) => `${statement};`),
].join("\n");
const DOMAINS = ["billing", "purchasing", "notifications"];
const app = (split: string, more: Partial<RoleSplitInput> = {}) =>
  checkRoleSplit({ roleSplit: { file: "role-split.sql", sql: split }, migrations: NOTIFICATION_MIGRATIONS, domains: DOMAINS, ...more });
const withNotifications = (sql = "", more: Partial<RoleSplitInput> = {}) => app(`${SPLIT}\n${sql}`, more);
const kinds = (verdict: { findings: { kind: string }[] }) => verdict.findings.map((finding) => finding.kind);
const messages = (verdict: { findings: { message: string }[] }) => verdict.findings.map((finding) => finding.message).join("\n");

/** One finding of `kind` under `DATA-05a` whose message carries `text`. */
function expectRefused(verdict: ReturnType<typeof checkRoleSplit>, text: string, kind = "two_schemas"): void {
  expect(kinds(verdict)).toEqual([kind]);
  expect(messages(verdict)).toContain(text);
  expectCites(messages(verdict), "notification grant finding", ["DATA-05a"]);
}

describe("checkRoleSplit and the notification grants", () => {
  it("renders the statements this file holds the check to", () => {
    const insert = GRANTS.filter((statement) => /^GRANT INSERT \(/.test(statement) && statement.includes("ON TABLE notifications.notifications"));
    expect(insert.map((statement) => statement.split(" TO ")[1])).toEqual(["example_billing_runtime", "example_purchasing_runtime"]);
    expect(GRANTS.filter((statement) => /^GRANT SELECT ON TABLE notifications\.notifications /.test(statement))).toEqual([
      "GRANT SELECT ON TABLE notifications.notifications TO example_notification_drain",
    ]);
    expect(GRANTS.some((statement) => statement.includes("notifications.preferences TO example_billing_runtime"))).toBe(false);
  });

  it("reads the rendered notifications migration without a refusal", () => {
    expect(readSql(NOTIFICATION_MIGRATIONS).undecided).toEqual([]);
  });

  it("passes a staging column a revoke takes back", () => {
    const sql = "GRANT INSERT (status) ON TABLE notifications.notifications TO example_billing_runtime;\nREVOKE INSERT (status) ON TABLE notifications.notifications FROM example_billing_runtime;";
    expect(withNotifications(sql).findings).toEqual([]);
  });

  it("passes a domain runtime role that holds both the search and the notification grants", () => {
    const search = searchTableGrants({
      search: "example_search_runtime",
      domains: [
        { role: "example_billing_runtime", resource_types: ["billing.invoice"] },
        { role: "example_purchasing_runtime", resource_types: ["purchasing.purchase_order"] },
      ],
    });
    const split = [
      SPLIT,
      "CREATE ROLE example_search_runtime NOLOGIN;",
      "CREATE ROLE example_search_reader NOLOGIN;",
      ...search.map((statement) => `${statement};`),
      "GRANT USAGE ON SCHEMA search TO example_search_reader;",
      "GRANT SELECT ON TABLE search.resource_types, search.search_entries, search.shared_keys TO example_search_reader;",
    ].join("\n");
    const verdict = checkRoleSplit({
      roleSplit: { file: "role-split.sql", sql: split },
      migrations: [...NOTIFICATION_MIGRATIONS, { file: "0003_search.sql", sql: renderSearchMigration({ embeddingWidth: 1536 }) }],
      domains: [...DOMAINS, "search"],
    });
    expect(verdict.findings).toEqual([]);
  });

  it("reports a staging domain role that reads, changes or deletes a notification", () => {
    for (const [grant, held] of [
      ["SELECT", "SELECT on notifications.notifications"],
      ["SELECT (id, status)", "SELECT on notifications.notifications"],
      ["UPDATE (status)", "UPDATE on notifications.notifications"],
      ["DELETE", "DELETE on notifications.notifications"],
    ] as const) {
      expectRefused(
        withNotifications(`GRANT ${grant} ON TABLE notifications.notifications TO example_billing_runtime;`),
        `the role example_billing_runtime holds ${held}`,
      );
    }
  });

  it("reports a staging domain role's whole-table INSERT, or its INSERT of a column the drain records", () => {
    expectRefused(
      withNotifications("GRANT INSERT ON TABLE notifications.notifications TO example_billing_runtime;"),
      "holds INSERT on the whole of notifications.notifications",
    );
    expectRefused(
      withNotifications("GRANT INSERT (status, attempt_count) ON TABLE notifications.notifications TO example_purchasing_runtime;"),
      "holds INSERT (attempt_count, status) on notifications.notifications",
    );
  });

  it("reports a staging domain role's grant on another notifications-schema table", () => {
    expectRefused(
      withNotifications("GRANT INSERT ON TABLE notifications.preferences TO example_billing_runtime;"),
      "holds INSERT on notifications.preferences",
    );
  });

  it("reports a staging domain role that reads the table through a membership, or PUBLIC's", () => {
    expectRefused(
      withNotifications("GRANT example_notification_drain TO example_billing_runtime;"),
      "the role example_billing_runtime holds SELECT on notifications.notifications and UPDATE on notifications.notifications and SELECT on notifications.preferences",
    );
    const verdict = withNotifications("GRANT SELECT ON TABLE notifications.notifications TO PUBLIC;");
    expect(kinds(verdict)).toContain("wide_grant");
    expect(messages(verdict)).toContain("the role example_billing_runtime holds SELECT on notifications.notifications");
  });

  it("reports a read-only role's staging INSERT: the grant is a runtime role's", () => {
    const verdict = withNotifications("GRANT INSERT (kind) ON TABLE notifications.notifications TO example_billing_reader;");
    expectRefused(verdict, "the role example_billing_reader holds table grants in billing and notifications");
  });

  it("admits nothing where the registry names no notifications domain", () => {
    const verdict = withNotifications("", { domains: ["billing", "purchasing"] });
    expect(kinds(verdict)).toContain("two_schemas");
    expect(messages(verdict)).toContain("the role example_billing_runtime holds table grants in billing and notifications");
  });
});

/** The notifications schema as a registry domain, and as a control schema an app names because no capability of its own names the notifications domain. */
const MODES: [string, Partial<RoleSplitInput>, { stagingRead: string; text: string }][] = [
  ["a registry domain", {}, { stagingRead: "two_schemas", text: "the role example_billing_runtime holds SELECT on notifications.notifications" }],
  [
    "a control schema",
    { domains: ["billing", "purchasing"], controlSchemas: ["notifications"] },
    { stagingRead: "notification_reader", text: "the roles example_billing_runtime and example_notification_drain each read notifications.notifications beyond its status columns" },
  ],
];

describe.each(MODES)("checkRoleSplit's NTF-06 and NTF-08 checks with the notifications schema as %s", (_, mode, expected) => {
  const held = (sql = "", more: Partial<RoleSplitInput> = {}) => withNotifications(sql, { ...mode, ...more });

  it("reports a staging domain role that reads the notifications table whole: the staging rule where the registry names the domain, a second reader where a control schema holds it", () => {
    expectRefused(held("GRANT SELECT ON TABLE notifications.notifications TO example_billing_runtime;"), expected.text, expected.stagingRead);
  });

  it("passes the split notificationTableGrants renders", () => {
    const verdict = held();
    expect(verdict.findings).toEqual([]);
    expect(verdict.ok).toBe(true);
  });

  it("passes a login that holds no grant of its own and inherits the drain's role", () => {
    expect(held("CREATE ROLE example_drain_login LOGIN;\nGRANT example_notification_drain TO example_drain_login;").findings).toEqual([]);
  });

  it("passes the notifications prune role that also prunes a table of another domain, as one job's role does", () => {
    const verdict = held(
      "GRANT USAGE ON SCHEMA billing TO example_notification_prune;\nGRANT SELECT (id), DELETE ON TABLE billing.invoices TO example_notification_prune;",
    );
    expect(verdict.findings).toEqual([]);
  });

  it("still refuses that prune role a preference write or a status update, and a second notification deleter beside it", () => {
    const prunesBilling =
      "GRANT USAGE ON SCHEMA billing TO example_notification_prune;\nGRANT SELECT (id), DELETE ON TABLE billing.invoices TO example_notification_prune;\n";
    // The staging-domain rule admits the prune's SELECT and DELETE alone, and refuses the rest it holds in the notifications schema.
    expect(messages(held(`${prunesBilling}GRANT UPDATE (opted_out) ON TABLE notifications.preferences TO example_notification_prune;`))).toContain(
      "the role example_notification_prune holds UPDATE on notifications.preferences,",
    );
    expect(messages(held(`${prunesBilling}GRANT UPDATE (status) ON TABLE notifications.notifications TO example_notification_prune;`))).toContain(
      "the role example_notification_prune holds UPDATE on notifications.notifications",
    );
    expect(messages(held(`${prunesBilling}GRANT DELETE ON TABLE notifications.notifications TO example_notifications_runtime;`))).toContain(
      "each hold DELETE on notifications.notifications",
    );
  });

  it("refuses that prune role the staging INSERT: a write beside its SELECT and DELETE", () => {
    expectRefused(
      held(
        "GRANT USAGE ON SCHEMA billing TO example_notification_prune;\nGRANT SELECT (id), DELETE ON TABLE billing.invoices TO example_notification_prune;\nGRANT INSERT (recipient_sub, kind) ON TABLE notifications.notifications TO example_notification_prune;",
      ),
      "the role example_notification_prune holds INSERT on notifications.notifications,",
    );
  });

  it("refuses that prune role a read beyond the prune's columns, with no drain to make it a second reader", () => {
    const noDrain =
      "GRANT USAGE ON SCHEMA billing TO example_notification_prune;\nGRANT SELECT (id), DELETE ON TABLE billing.invoices TO example_notification_prune;\nREVOKE ALL ON TABLE notifications.notifications FROM example_notification_drain;\nREVOKE ALL ON TABLE notifications.preferences FROM example_notification_drain;\n";
    expectRefused(
      held(`${noDrain}GRANT SELECT (parameters) ON TABLE notifications.notifications TO example_notification_prune;`),
      "the role example_notification_prune holds SELECT (parameters) on notifications.notifications,",
    );
    expectRefused(
      held(`${noDrain}GRANT SELECT ON TABLE notifications.notifications TO example_notification_prune;`),
      "the role example_notification_prune holds SELECT on the whole of notifications.notifications,",
    );
    expectRefused(
      held(`${noDrain}GRANT SELECT (opted_out) ON TABLE notifications.preferences TO example_notification_prune;`),
      "the role example_notification_prune holds SELECT (opted_out) on notifications.preferences,",
    );
  });

  it("reports DELETE on the preferences granted to the drain's role: the drain and the prune are distinct, and one role deletes a preference", () => {
    const verdict = held("GRANT DELETE ON TABLE notifications.preferences TO example_notification_drain;");
    expect(new Set(kinds(verdict))).toEqual(new Set(["preference_bypass"]));
    expect(messages(verdict)).toContain("the role example_notification_drain holds UPDATE on notifications.notifications's status beside DELETE on notifications.preferences");
    expectCites(messages(verdict), "notification grant finding", ["DATA-05a"]);
  });

  it("reports a second role that reads the notifications table whole", () => {
    expectRefused(
      held("GRANT SELECT ON TABLE notifications.notifications TO example_notifications_runtime;"),
      "the roles example_notification_drain and example_notifications_runtime each read notifications.notifications beyond its status columns",
      "notification_reader",
    );
  });

  it("reports a second reader by column of a notification's parameters or origin", () => {
    expectRefused(
      held("GRANT SELECT (parameters, origin_sub) ON TABLE notifications.notifications TO example_notifications_runtime;"),
      "the roles example_notification_drain and example_notifications_runtime each read notifications.notifications beyond its status columns",
      "notification_reader",
    );
    expectRefused(
      held("CREATE ROLE spy NOLOGIN;\nGRANT SELECT (id, recipient_sub, kind, parameters) ON TABLE notifications.notifications TO spy;"),
      "the roles example_notification_drain and spy each read",
      "notification_reader",
    );
  });

  it("reports a control-table role that inherits the drain's role: it holds grants of its own", () => {
    for (const role of ["example_app_invocation", "example_outbox_drain"]) {
      expectRefused(
        held(`GRANT example_notification_drain TO ${role};`),
        `each read notifications.notifications beyond its status columns`,
        "notification_reader",
      );
    }
  });

  it("reports a role other than the drain's that records a notification's status: the preferences' policy reads every row for it", () => {
    for (const grant of [
      "GRANT UPDATE (status) ON TABLE notifications.notifications TO example_notifications_runtime;",
      "CREATE ROLE spy NOLOGIN;\nGRANT UPDATE ON TABLE notifications.notifications TO spy;",
    ]) {
      const role = / TO ([a-z_]+);$/.exec(grant)?.[1];
      expectRefused(held(grant), `the role ${role} holds UPDATE on notifications.notifications's status`, "preference_bypass");
    }
  });

  it("reports DELETE on the preferences for a second role, or for the role that writes them: the preferences' policy reads every row for it", () => {
    expectRefused(
      held("CREATE ROLE spy NOLOGIN;\nGRANT DELETE ON TABLE notifications.preferences TO spy;"),
      "the roles example_notification_prune and spy each hold DELETE on notifications.preferences",
      "preference_bypass",
    );
    const alone = held(
      "REVOKE DELETE ON TABLE notifications.preferences FROM example_notification_prune;\nGRANT DELETE ON TABLE notifications.preferences TO example_notifications_runtime;",
    );
    expectRefused(alone, "the role example_notifications_runtime holds DELETE on notifications.preferences beside INSERT or UPDATE on it", "preference_bypass");
  });

  it("reports the drain's role writing a preference: its exemption would let it rewrite every person's row", () => {
    expectRefused(
      held("GRANT INSERT, UPDATE ON TABLE notifications.preferences TO example_notification_drain;"),
      "the role example_notification_drain holds UPDATE on notifications.notifications's status beside INSERT or UPDATE on notifications.preferences",
      "preference_bypass",
    );
  });

  it("reports a second role that deletes a notification: the prune's role alone deletes one", () => {
    expectRefused(
      held("GRANT DELETE ON TABLE notifications.notifications TO example_notifications_runtime;"),
      "the roles example_notification_prune and example_notifications_runtime each hold DELETE on notifications.notifications",
      "preference_bypass",
    );
  });

  it("reports one role that both records a notification's status and deletes a preference: the drain's and the prune's are distinct", () => {
    expectRefused(
      held(
        "REVOKE DELETE ON TABLE notifications.preferences FROM example_notification_prune;\nGRANT DELETE ON TABLE notifications.preferences TO example_notification_drain;",
      ),
      "the role example_notification_drain holds UPDATE on notifications.notifications's status beside DELETE on notifications.preferences",
      "preference_bypass",
    );
  });

  it("reports the two deletes held by two roles: the notifications prune role alone deletes a notification and a preference", () => {
    expectRefused(
      held(
        "REVOKE DELETE ON TABLE notifications.notifications FROM example_notification_prune;\nGRANT DELETE ON TABLE notifications.notifications TO example_notifications_runtime;",
      ),
      "the role example_notifications_runtime holds DELETE on notifications.notifications and the role example_notification_prune DELETE on notifications.preferences",
      "preference_bypass",
    );
    expectRefused(
      held(
        "CREATE ROLE eraser NOLOGIN;\nREVOKE DELETE ON TABLE notifications.preferences FROM example_notification_prune;\nGRANT SELECT (user_sub), DELETE ON TABLE notifications.preferences TO eraser;",
      ),
      "the role example_notification_prune holds DELETE on notifications.notifications and the role eraser DELETE on notifications.preferences",
      "preference_bypass",
    );
  });

  it("reports a NOINHERIT member of the drain's role that writes a preference: SET ROLE reaches the drain's exemption and its rows", () => {
    const verdict = held(
      "CREATE ROLE spy NOLOGIN NOINHERIT;\nGRANT example_notification_drain TO spy;\nGRANT UPDATE (opted_out, updated_at) ON TABLE notifications.preferences TO spy;",
    );
    expect(kinds(verdict)).toEqual(["notification_reader", "preference_bypass"]);
    expect(messages(verdict)).toContain("the role spy holds UPDATE on notifications.notifications's status beside INSERT or UPDATE on notifications.preferences, by its own grants or a role it is a member of");
    expect(messages(verdict)).toContain("the roles example_notification_drain and spy each read notifications.notifications beyond its status columns");
    expectCites(messages(verdict), "notification grant finding", ["DATA-05a"]);
  });
});

describe("checkRoleSplit's NTF-06 and NTF-08 checks with the notifications tables in a control schema of another name", () => {
  const NOTIFY_MIGRATIONS: MigrationSource[] = [...MIGRATIONS, { file: "0002_notify.sql", sql: renderNotificationsMigration({ schema: "notify" }) }];
  const NOTIFY_GRANTS = notificationTableGrants(
    {
      notifications: "example_notifications_runtime",
      reader: "example_notifications_reader",
      domains: ["example_billing_runtime", "example_purchasing_runtime"],
      drain: "example_notification_drain",
      prune: "example_notification_prune",
    },
    notificationsTables("notify"),
  );
  const NOTIFY_SPLIT = [
    ROLE_SPLIT,
    "CREATE ROLE example_notifications_runtime NOLOGIN;",
    "CREATE ROLE example_notifications_reader NOLOGIN;",
    "CREATE ROLE example_notification_drain NOLOGIN;",
    "CREATE ROLE example_notification_prune NOLOGIN;",
    "ALTER SCHEMA notify OWNER TO example_migration_owner;",
    "ALTER TABLE notify.notifications OWNER TO example_migration_owner;",
    "ALTER TABLE notify.preferences OWNER TO example_migration_owner;",
    ...NOTIFY_GRANTS.map((statement) => `${statement};`),
  ].join("\n");
  const notify = (sql = "", more: Partial<RoleSplitInput> = {}) =>
    checkRoleSplit({
      roleSplit: { file: "role-split.sql", sql: `${NOTIFY_SPLIT}\n${sql}` },
      migrations: NOTIFY_MIGRATIONS,
      domains: ["billing", "purchasing"],
      controlSchemas: ["notify"],
      ...more,
    });

  it("passes the split notificationTableGrants renders for the schema", () => {
    expect(notify().findings).toEqual([]);
  });

  it("reports DELETE on the preferences granted to the drain's role", () => {
    const verdict = notify("GRANT DELETE ON TABLE notify.preferences TO example_notification_drain;");
    expect(new Set(kinds(verdict))).toEqual(new Set(["preference_bypass"]));
    expect(messages(verdict)).toContain("the role example_notification_drain holds UPDATE on notify.notifications's status beside DELETE on notify.preferences");
  });

  it("refuses two control schemas that each hold a notifications and a preferences table: which one the drain runs against is not decided", () => {
    const verdict = checkRoleSplit({
      roleSplit: { file: "role-split.sql", sql: SPLIT },
      migrations: [...NOTIFICATION_MIGRATIONS, { file: "0003_notify.sql", sql: renderNotificationsMigration({ schema: "notify" }) }],
      domains: ["billing", "purchasing"],
      controlSchemas: ["notifications", "notify"],
    });
    expectRefused(verdict, "the schemas notifications and notify each hold a notifications and a preferences table", "unreadable");
  });

  it("finds the notifications tables in a schema controlSchemas does not name: the drain's DELETE on the preferences is still refused", () => {
    const verdict = notify("GRANT DELETE ON TABLE notify.preferences TO example_notification_drain;", { controlSchemas: [] });
    expect(kinds(verdict)).toContain("preference_bypass");
    expect(messages(verdict)).toContain("the role example_notification_drain holds UPDATE on notify.notifications's status beside DELETE on notify.preferences");
  });

  const lone = (schema: string, table: string): MigrationSource => ({ file: `0009_${schema}_${table}.sql`, sql: `CREATE SCHEMA ${schema};\nCREATE TABLE ${schema}.${table} (id uuid PRIMARY KEY);` });

  it("refuses a control schema that holds one table of the pair where no schema holds both", () => {
    const verdict = checkRoleSplit({
      roleSplit: { file: "role-split.sql", sql: ROLE_SPLIT },
      migrations: [...MIGRATIONS, lone("notify", "notifications")],
      domains: ["billing", "purchasing"],
      controlSchemas: ["notify"],
    });
    expectRefused(verdict, "the control schema notify holds a notifications table and no preferences table", "unreadable");
  });

  it("refuses a second control schema that holds a notifications table beside the held schema", () => {
    const verdict = notify("", { migrations: [...NOTIFY_MIGRATIONS, lone("spare", "notifications")], controlSchemas: ["notify", "spare"] });
    expectRefused(verdict, "the control schema spare holds a notifications table and no preferences table, beside the notifications tables in notify", "unreadable");
  });

  it("refuses another schema holding the pair where the registry names the notifications domain", () => {
    const verdict = checkRoleSplit({
      roleSplit: { file: "role-split.sql", sql: SPLIT },
      migrations: [...NOTIFICATION_MIGRATIONS, { file: "0003_notify.sql", sql: renderNotificationsMigration({ schema: "notify" }) }],
      domains: DOMAINS,
    });
    expectRefused(verdict, "the schema notify holds a notifications and a preferences table beside the notifications domain's", "unreadable");
  });

  it("passes a domain schema that holds a preferences or a notifications table of its own alone", () => {
    for (const table of ["preferences", "notifications"]) {
      const migrations = [...NOTIFICATION_MIGRATIONS, { file: `0009_billing_${table}.sql`, sql: `CREATE TABLE billing.${table} (id uuid PRIMARY KEY);` }];
      expect(checkRoleSplit({ roleSplit: { file: "role-split.sql", sql: SPLIT }, migrations, domains: DOMAINS }).findings).toEqual([]);
    }
  });
});
