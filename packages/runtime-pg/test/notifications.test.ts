/** Server-free checks of the notifications domain: the rendered migration and its upgrade, its grants, and the refusals before any statement. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkMigrations } from "../../conformance/src/migrations.js";
import {
  createPgNotificationPreferences,
  createPgNotificationStaging,
  eraseNotificationSubject,
  NOTIFICATION_FINAL_STATUSES,
  notificationTableGrants,
  notificationsTables,
  pruneNotifications,
  renderNotificationsEnvelopeMigration,
  renderNotificationsMigration,
} from "../src/index.js";
import type { Queryable } from "../src/index.js";
import { z } from "zod";
import { defineNotificationKind } from "@yourfriendaaron/capability";
import { openUnitWatches } from "../../capability/src/unit-watch.js";

const unreachable: Queryable = { query: () => Promise.reject(new Error("no database should be reached")) };

describe("renderNotificationsMigration", () => {
  it("names the schema it is given everywhere and leaves no parameter", () => {
    const sql = renderNotificationsMigration({ schema: "ntf" });
    expect(sql).toContain("CREATE TABLE ntf.notifications");
    expect(sql).toContain("CREATE TABLE ntf.preferences");
    expect(sql).not.toContain("notifications.notifications");
    for (const status of NOTIFICATION_FINAL_STATUSES) expect(sql).toContain(`'${status}'`);
  });

  it("refuses a schema it would interpolate blindly", () => {
    expect(() => notificationsTables("Bad")).toThrow(/lowercase identifier/);
  });
});

describe("renderNotificationsEnvelopeMigration", () => {
  /** The statements alone: comment lines and blank lines dropped. */
  const statements = (sql: string) =>
    sql
      .split("\n")
      .filter((line) => line.trim() !== "" && !/^\s*--(?!>)/.test(line))
      .join("\n");

  it("passes checkMigrations after the pre-4.0 template's render", () => {
    const before = readFileSync(fileURLToPath(new URL("./live/fixtures/notifications-3.25.sql", import.meta.url)), "utf8").replaceAll(
      "__SCHEMA__",
      "notifications",
    );
    const sql = renderNotificationsEnvelopeMigration();
    expect(
      checkMigrations([
        { file: "0002_notifications.sql", sql: before },
        { file: "0004_notification_envelopes.sql", sql },
      ]).findings,
    ).toEqual([]);
  });

  it("runs the statements the metrics example's committed 0004 runs, which stays as merged (DATA-04)", () => {
    const committed = readFileSync(
      fileURLToPath(new URL("../../capability/src/examples/metrics/migrations/0004_notification_envelopes.sql", import.meta.url)),
      "utf8",
    );
    expect(statements(renderNotificationsEnvelopeMigration())).toBe(statements(committed));
  });
});

describe("notificationTableGrants", () => {
  const grants = notificationTableGrants({ notifications: "ntf", reader: "ntf_ro", domains: ["billing", "crm"], drain: "drain", prune: "prune" });

  it("gives a staging domain INSERT on the staging columns and nothing else", () => {
    const billing = grants.filter((statement) => statement.endsWith(" TO billing"));
    expect(billing).toEqual([
      "GRANT USAGE ON SCHEMA notifications TO billing",
      expect.stringMatching(/^GRANT INSERT \([a-z_, ]+\) ON TABLE notifications\.notifications TO billing$/),
    ]);
    expect(billing[1]).not.toMatch(/\b(status|outcome_at|attempt_count|next_attempt_at)\b/);
  });

  it("gives whole-row SELECT on notifications to the drain alone", () => {
    expect(grants.filter((statement) => statement.startsWith("GRANT SELECT ON TABLE notifications.notifications"))).toEqual([
      "GRANT SELECT ON TABLE notifications.notifications TO drain",
    ]);
    const columns = grants.filter((statement) => /^GRANT SELECT \(/.test(statement)).join("\n");
    expect(columns).not.toMatch(/parameters|origin_sub|correlation_id/);
  });

  it("gives the read-only role SELECT alone: the status columns and preferences", () => {
    expect(grants.filter((statement) => statement.endsWith(" TO ntf_ro"))).toEqual([
      "GRANT USAGE ON SCHEMA notifications TO ntf_ro",
      expect.stringMatching(/^GRANT SELECT \(id, kind, [a-z_, ]+\) ON TABLE notifications\.notifications TO ntf_ro$/),
      "GRANT SELECT ON TABLE notifications.preferences TO ntf_ro",
    ]);
  });

  it("gives the notifications role no DELETE and preference UPDATE by column, and the prune role alone deletes a preference", () => {
    expect(grants.filter((statement) => statement.endsWith(" TO ntf"))).toEqual([
      "GRANT USAGE ON SCHEMA notifications TO ntf",
      expect.stringMatching(/^GRANT SELECT \(id, kind, [a-z_, ]+\) ON TABLE notifications\.notifications TO ntf$/),
      "GRANT SELECT, INSERT ON TABLE notifications.preferences TO ntf",
      "GRANT UPDATE (opted_out, updated_at) ON TABLE notifications.preferences TO ntf",
    ]);
    expect(grants.filter((statement) => /DELETE ON TABLE notifications\.preferences/.test(statement))).toEqual([
      "GRANT DELETE ON TABLE notifications.preferences TO prune",
    ]);
  });

  it("refuses a role name it would interpolate blindly, and a role used twice", () => {
    const roles = { notifications: "n", reader: "ro", domains: ["d"], drain: "r", prune: "p" };
    expect(() => notificationTableGrants({ ...roles, drain: 'x"; DROP TABLE t; --' })).toThrow(/lowercase identifier/);
    expect(() => notificationTableGrants({ ...roles, prune: "r" })).toThrow(/distinct/);
    expect(() => notificationTableGrants({ ...roles, domains: ["n"] })).toThrow(/distinct/);
  });
});

describe("refusals before any statement", () => {
  it("a preference names a kind and a caller", async () => {
    const preferences = createPgNotificationPreferences({ handleOf: () => unreachable });
    const unit = { handle: {} };
    await expect(preferences.set(unit, { acting_for: { sub: "" } }, { kind: "a.b", opted_out: true })).rejects.toThrow(
      /acting_for\.sub/,
    );
    await expect(preferences.set(unit, { acting_for: { sub: "usr_a" } }, { kind: "nodot", opted_out: true })).rejects.toThrow(
      /notification kind name/,
    );
  });

  it("an erasure names the prune role it deletes as", async () => {
    const unit = { handle: {} };
    const erase = eraseNotificationSubject as (config: unknown, tx: typeof unit, sub: string) => Promise<unknown>;
    await expect(erase({ handleOf: () => unreachable }, unit, "usr_a")).rejects.toThrow(/notification prune role/);
    await expect(erase({ handleOf: () => unreachable, role: 42 }, unit, "usr_a")).rejects.toThrow(/notification prune role/);
  });

  it("staging outside a watched unit is refused before the insert", async () => {
    const staging = createPgNotificationStaging({ handleOf: () => unreachable });
    await expect(
      staging.stage({ handle: {} }, {
        kind: { name: "a.b" } as never,
        recipient_sub: "usr_b",
        record: { type: "a.b", id: "1" },
        parameters: {},
        idempotency_key: "k",
      }),
    ).rejects.toThrow(/only inside a capability's handler/);
  });

  it("a row an agent invocation staged carries its envelope_id and that envelope's agent, under a derived token too, and a person's row neither (NTF-08b)", async () => {
    const kind = defineNotificationKind({
      name: "billing.invoice_awaits_approval",
      channel: "email",
      data_class: "internal",
      required: false,
      ttl_seconds: 3600,
      parameters: z.strictObject({}),
      link_path: (id) => `/invoices/${id}`,
      render: () => ({ subject: "s", text: "t" }),
    });
    const statements: { text: string; values: readonly unknown[] }[] = [];
    const recording: Queryable = {
      query: async (text, values) => {
        statements.push({ text, values: values ?? [] });
        return { rows: [], rowCount: 0 } as never;
      },
    };
    const staging = createPgNotificationStaging({ handleOf: () => recording, now: () => new Date("2026-11-03T09:00:00Z") });
    // A token the app derived from the agent's: its own principal, the agent's envelope.
    const origin = { capability: "submit_invoice", origin_sub: "usr_a", principal_sub: "svc_billing", correlation_id: "cor_1" };
    for (const [handle, envelope] of [[{}, "env_01"], [{}, undefined]] as const) {
      const done = openUnitWatches(handle, {
        notifications: { origin: { ...origin, ...(envelope === undefined ? {} : { envelope_id: envelope, agent_sub: "agt_x" }) }, declared: [kind.name] },
      });
      await staging.stage({ handle }, { kind, recipient_sub: "usr_b", record: { type: "billing.invoice", id: "inv_1" }, parameters: {}, idempotency_key: `k_${String(envelope)}` });
      if (typeof done === "function") done();
    }
    expect(statements[0]?.text).toContain(", envelope_id, agent_sub)");
    expect(statements[0]?.values.slice(-2)).toEqual(["env_01", "agt_x"]);
    expect(statements[1]?.values.slice(-2)).toEqual([null, null]);
  });

  it("the prune refuses a negative retention", async () => {
    await expect(pruneNotifications({ client: async () => unreachable }, { retain_days: -1 })).rejects.toThrow(/retain_days/);
  });
});
