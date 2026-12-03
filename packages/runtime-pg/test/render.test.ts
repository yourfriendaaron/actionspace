import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { renderAgentLeasesMigration } from "../src/agent-leases.js";
import { renderAgentTasksMigration, renderAgentTasksViewersMigration, renderAgentTriggersTimerMigration } from "../src/agent-tasks.js";
import { renderChangeMarksMigration } from "../src/change-marks.js";
import { renderContactMessagesMigration } from "../src/contact-messages.js";
import { renderContactsMigration } from "../src/contacts.js";
import { renderFilesMigration } from "../src/files.js";
import { renderHeldEffectsMigration } from "../src/held-effects.js";
import { renderLineageMigration } from "../src/lineage.js";
import { renderMetricSubscriptionsMigration, renderMetricSubscriptionsUuidv7Migration } from "../src/metric-subscriptions.js";
import { renderNotificationPreferencesPolicyMigration, renderNotificationsEnvelopeMigration, renderNotificationsMigration } from "../src/notifications.js";
import { renderPaymentsMigration } from "../src/payments.js";
import { renderTemplate } from "../src/render-template.js";
import { renderSearchMigration } from "../src/search.js";
import { renderOwnerPolicy } from "../src/visibility-session.js";



/** Every migration a template renders, from a schema (or none for the default). */
const RENDERS: Record<string, (options: { schema?: string }) => string> = {
  "agent-tasks": (o) => renderAgentTasksMigration(o),
  "agent-triggers-timer": (o) => renderAgentTriggersTimerMigration(o),
  "agent-tasks-viewers": (o) => renderAgentTasksViewersMigration(o),
  "agent-leases": (o) => renderAgentLeasesMigration(o),
  "change-marks": (o) => renderChangeMarksMigration(o),
  contacts: (o) => renderContactsMigration(o),
  "contact-messages": (o) => renderContactMessagesMigration(o),
  files: (o) => renderFilesMigration({ domain: "billing", ...o }),
  "held-effects": (o) => renderHeldEffectsMigration(o),
  "metric-subscriptions": (o) => renderMetricSubscriptionsMigration(o),
  "metric-subscriptions-uuidv7": (o) => renderMetricSubscriptionsUuidv7Migration(o),
  notifications: (o) => renderNotificationsMigration(o),
  "notifications-envelope": (o) => renderNotificationsEnvelopeMigration(o),
  "notifications-preferences-policy": (o) => renderNotificationPreferencesPolicyMigration(o),
  payments: (o) => renderPaymentsMigration(o),
  search: (o) => renderSearchMigration({ embeddingWidth: 8, ...o }),
  lineage: ({ schema = "billing" }) => renderLineageMigration(schema, { derived: [{ resource_type: "billing.learned_note", table: `${schema}.learned_notes` }] }),
};

describe("the migration renderers", () => {
  it.each(Object.entries(RENDERS))("%s leaves no parameter, names the schema it is given and refuses one that is no identifier", (_name, render) => {
    expect(render({})).not.toMatch(/__[A-Z_]+__/);
    const sql = render({ schema: "zz_schema" });
    expect(sql).not.toMatch(/__[A-Z_]+__/);
    expect(sql).toContain("zz_schema.");
    expect(() => render({ schema: 'x"; DROP TABLE t; --' })).toThrow(/lowercase identifier/);
  });

  it("renders the owner policy for the table it is given, refusing a name that is no identifier", () => {
    const sql = renderOwnerPolicy({ table: "billing.notes", column: "owner_sub" });
    expect(sql).not.toMatch(/__[A-Z_]+__/);
    expect(sql).toContain("billing.notes");
    expect(() => renderOwnerPolicy({ table: "billing.notes", column: "owner; DROP" })).toThrow(/lowercase identifier/);
  });
});

describe("renderNotificationPreferencesPolicyMigration", () => {
  it("keys the policy on the subject and bypass settings it is given, and refuses one that is no custom setting name", () => {
    const sql = renderNotificationPreferencesPolicyMigration({ subjectSetting: "zz.subject", bypassSetting: "zz.bypass" });
    expect(sql).toContain("current_setting('zz.subject', true)");
    expect(sql).toContain("current_setting('zz.bypass', true) = 'on'");
    expect(sql).not.toContain("app.effective_sub");
    expect(sql).not.toContain("app.visibility_bypass");
    expect(() => renderNotificationPreferencesPolicyMigration({ subjectSetting: "x'); DROP TABLE t; --" })).toThrow(/not a custom setting name/);
    expect(() => renderNotificationPreferencesPolicyMigration({ bypassSetting: "nodot" })).toThrow(/not a custom setting name/);
  });

  it("is what renderNotificationsMigration ends with, byte for byte, in the same schema and settings", () => {
    const options = { schema: "ntf", subjectSetting: "zz.subject", bypassSetting: "zz.bypass" };
    expect(renderNotificationsMigration(options).endsWith(`\n--> statement-breakpoint\n${renderNotificationPreferencesPolicyMigration(options)}`)).toBe(true);
  });
});

describe("renderTemplate", () => {
  const dir = mkdtempSync(join(tmpdir(), "render-template-"));
  const write = (name: string, text: string): string => {
    const file = join(dir, name);
    writeFileSync(file, text);
    return file;
  };

  it("replaces every occurrence of a parameter", () => {
    const file = write("a.sql", "SELECT __A__, __A__, __B__;\n");
    expect(renderTemplate(file, { A: "1", B: "2" }, "t")).toBe("SELECT 1, 1, 2;\n");
    rmSync(file);
  });

  it.each([
    ["a parameter the template names and the values lack", "b.sql", "SELECT __A__, __B__;\n", { A: "1" }, 'the demo migration template names an unknown parameter "B"'],
    ["a value the template never names", "c.sql", "SELECT __A__;\n", { A: "1", EXTRA: "2" }, 'the demo migration template does not use the parameter "EXTRA"'],
  ])("refuses %s", (_label, name, text, values, message) => {
    const file = write(name, text);
    expect(() => renderTemplate(file, values, "demo")).toThrow(message);
    rmSync(file);
  });

  it("keeps the named block, drops the others and checks parameters against what is kept", () => {
    const file = write("d.sql", "head\n-- block:one\n1 __A__\n-- end:one\n-- block:two\n2 __B__\n-- end:two\ntail\n");
    expect(renderTemplate(file, { A: "x" }, "t", "one")).toBe("head\n1 x\ntail\n");
    expect(renderTemplate(file, { B: "y" }, "t", "two")).toBe("head\n2 y\ntail\n");
    expect(() => renderTemplate(file, { A: "x", B: "y" }, "t", "one")).toThrow(/does not use the parameter "B"/);
    rmSync(file);
    rmSync(dir, { recursive: true, force: true });
  });
});
