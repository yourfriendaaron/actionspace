/**
 * The files module's pure side (`DATA-23`): the migration template's
 * parameters and policy, the grants as text, what the state queries refuse
 * before they send a statement, and the prune's timing relation (`ARCH-22`).
 */
import { describe, expect, it } from "vitest";
import { FILE_KIND_MAX_BYTES, newObjectKey, UPLOAD_LINK_MAX_SECONDS } from "@yourfriendaaron/capability";
import { createFakeObjectStore } from "../../capability/src/testing.js";
import type { ObjectStore, UnitOfWork } from "@yourfriendaaron/capability";
import {
  createPgStoredFiles,
  filesTable,
  filesTableGrants,
  RESERVE_WINDOW_SECONDS,
  renderFilesMigration,
  STORED_FILE_PRUNE,
} from "../src/index.js";
import type { ReserveInput } from "../src/index.js";
import { checkMigrations } from "../../conformance/src/migrations.js";
import { readSql } from "../../conformance/src/role-split.js";

const VISIBILITY = [
  {
    resource: "billing.invoice",
    relationships: [
      { table: "billing.invoice_approvers", resource_column: "invoice_id", subject_column: "user_sub", revoked_column: "revoked_at" },
      { table: "billing.invoices", resource_column: "id", subject_column: "owner_id", subject_type: "uuid" as const, where: { kind: ["owned"] } },
    ],
  },
];

describe("renderFilesMigration", () => {
  it("renders the files table into the domain's schema, keyed to the domain's prefix, with no row-level security by default", () => {
    const sql = renderFilesMigration({ domain: "billing" });
    expect(sql).toContain("CREATE TABLE billing.files (");
    expect(sql).toContain("object_key ~ '^billing/[a-z2-7]{26}$'");
    expect(sql).toContain(`byte_size <= ${FILE_KIND_MAX_BYTES}`);
    expect(sql).not.toMatch(/__[A-Z_]+__/);
    expect(sql).not.toContain("ROW LEVEL SECURITY;");
    expect(sql).not.toContain("CREATE POLICY");
    expect(checkMigrations([{ file: "0001_files.sql", sql }])).toMatchObject({ ok: true, findings: [] });
    expect(filesTable("billing")).toBe("billing.files");
  });

  it("names another schema where the domain's is not its name", () => {
    const sql = renderFilesMigration({ domain: "accounts-payable", schema: "accounts_payable" });
    expect(sql).toContain("CREATE TABLE accounts_payable.files (");
    expect(sql).toContain("'^accounts-payable/[a-z2-7]{26}$'");
  });

  it("binds the runtime role through the governing record's relationships where visibility is active (DATA-21)", () => {
    const sql = renderFilesMigration({ domain: "billing", visibility: VISIBILITY, open: ["billing.vendor"] });
    expect(sql).toContain("ALTER TABLE billing.files ENABLE ROW LEVEL SECURITY;");
    expect(sql).toContain("CREATE POLICY files_visible ON billing.files");
    expect(sql).toContain("current_setting('app.visibility_bypass', true) = 'on'");
    expect(sql).toContain("governing_resource_type = 'billing.invoice' AND governing_resource_id IN (");
    expect(sql).toContain(
      "SELECT r.invoice_id::text FROM billing.invoice_approvers r WHERE r.user_sub = current_setting('app.effective_sub', true) AND r.revoked_at IS NULL",
    );
    // A principal that cannot be the column's type is no one's: the cast never raises.
    expect(sql).toMatch(/r\.owner_id = \(CASE WHEN current_setting\('app\.effective_sub', true\) ~ '[^']+' THEN current_setting\('app\.effective_sub', true\)::uuid END\)/);
    expect(sql).toContain("r.kind = ANY (ARRAY['owned']::text[])");
    expect(sql).toContain("OR governing_resource_type IN ('billing.vendor')");
    expect(checkMigrations([{ file: "0001_files.sql", sql }])).toMatchObject({ ok: true, findings: [] });
    const model = readSql([{ file: "0001_files.sql", sql }]);
    expect(model.undecided).toEqual([]);
    expect(model.tables.get("billing.files")?.rowLevelSecurity).toBe(true);
  });

  it("names the settings the app's visibility session writes", () => {
    const sql = renderFilesMigration({ domain: "billing", visibility: VISIBILITY, subjectSetting: "desk.sub", bypassSetting: "desk.bypass" });
    expect(sql).toContain("current_setting('desk.bypass', true) = 'on'");
    expect(sql).toContain("current_setting('desk.sub', true)");
    expect(sql).not.toContain("app.");
  });

  it("refuses what it would interpolate blindly, and a policy that admits nothing it names", () => {
    expect(() => renderFilesMigration({ domain: "Billing" })).toThrow(/files domain/);
    expect(() => renderFilesMigration({ domain: "billing", visibility: [] })).toThrow(/at least one/);
    expect(() => renderFilesMigration({ domain: "billing", open: ["billing.vendor"] })).toThrow(/beside visibility/);
    expect(() => renderFilesMigration({ domain: "billing", visibility: [{ resource: "billing.invoice", relationships: [] }] })).toThrow(/open instead/);
    expect(() => renderFilesMigration({ domain: "billing", visibility: [{ ...VISIBILITY[0]!, resource: "invoice'" }] })).toThrow(/<domain>\.<resource>/);
    expect(() =>
      renderFilesMigration({ domain: "billing", visibility: VISIBILITY, open: ["billing.invoice"] }),
    ).toThrow(/named twice/);
    const quoted = [{ resource: "billing.invoice", relationships: [{ ...VISIBILITY[0]!.relationships[1]!, where: { kind: ["it's"] } }] }];
    expect(() => renderFilesMigration({ domain: "billing", visibility: quoted })).toThrow(/filter value/);
    expect(() => renderFilesMigration({ domain: "billing", visibility: VISIBILITY, bypassSetting: "bypass" })).toThrow(/custom setting/);
  });
});

describe("filesTableGrants", () => {
  it("grants the runtime role the state queries' statements and the read-only role reads, each repeatable", () => {
    const grants = filesTableGrants({ runtime: "billing_runtime", read_only: "billing_reader" }, "billing.files");
    expect(grants).toEqual([
      "GRANT USAGE ON SCHEMA billing TO billing_runtime",
      "GRANT USAGE ON SCHEMA billing TO billing_reader",
      "GRANT SELECT, DELETE ON TABLE billing.files TO billing_runtime",
      "GRANT INSERT (id, governing_resource_type, governing_resource_id, object_key, declared_content_type, byte_size, filename, data_class) ON TABLE billing.files TO billing_runtime",
      "GRANT UPDATE (state, sniffed_content_type, deleted_at) ON TABLE billing.files TO billing_runtime",
      "GRANT SELECT ON TABLE billing.files TO billing_reader",
    ]);
    const model = readSql([
      { file: "0001_files.sql", sql: renderFilesMigration({ domain: "billing" }) },
      { file: "role-split.sql", sql: grants.map((statement) => `${statement};\n`).join("") },
    ]);
    expect(model.undecided).toEqual([]);
  });

  it("refuses a name it would interpolate blindly and one role in both places", () => {
    expect(() => filesTableGrants({ runtime: "Billing" }, "billing.files")).toThrow(/lowercase identifier/);
    expect(() => filesTableGrants({ runtime: "billing_runtime" }, "files")).toThrow(/schema-qualified/);
    expect(() => filesTableGrants({ runtime: "billing_runtime", read_only: "billing_runtime" }, "billing.files")).toThrow(/distinct/);
  });
});

describe("the prune's timing (ARCH-22a, ARCH-22d)", () => {
  it("holds the reserve window at or above the upload link's life, the period, its jitter and one missed run", () => {
    const prune = STORED_FILE_PRUNE;
    expect(prune.upload_link_seconds).toBe(UPLOAD_LINK_MAX_SECONDS);
    expect(prune.upload_link_seconds).toBe(15 * 60);
    expect(prune.period_seconds).toBe(60 * 60);
    expect(prune.jitter_seconds).toBeGreaterThan(0);
    expect(prune.jitter_seconds).toBeLessThan(prune.period_seconds);
    // One period to the next run, late by the jitter, and one missed run, after the link's last moment.
    expect(RESERVE_WINDOW_SECONDS).toBeGreaterThanOrEqual(
      prune.upload_link_seconds + prune.period_seconds + prune.jitter_seconds + prune.period_seconds,
    );
    expect(RESERVE_WINDOW_SECONDS).toBe(2 * 60 * 60 + 20 * 60);
  });
});

describe("the stored files' state queries refuse before any statement", () => {
  const sent: string[] = [];
  const files = createPgStoredFiles({
    domain: "billing",
    handleOf: () => ({
      query: async (text: string) => {
        sent.push(text);
        return { rows: [] };
      },
    }),
  });
  const tx = { handle: {} } as UnitOfWork;
  const input = (over: Partial<ReserveInput> = {}): ReserveInput => ({
    id: "file-1",
    governing: { type: "billing.invoice", id: "inv-1" },
    object_key: newObjectKey("billing"),
    declared_content_type: "application/pdf",
    byte_size: 10,
    filename: "secret-plan.pdf",
    data_class: "confidential",
    ...over,
  });

  it("refuses a key another domain drew, a size past the ceiling, a type with parameters and an unknown class, echoing no filename", async () => {
    const refusals = [
      input({ object_key: newObjectKey("purchasing") }),
      input({ object_key: "billing/inv-1-secret-plan.pdf" }),
      input({ byte_size: FILE_KIND_MAX_BYTES + 1 }),
      input({ byte_size: 0 }),
      input({ declared_content_type: "text/html; charset=utf-8" }),
      input({ data_class: "secret" as never }),
      input({ filename: "x".repeat(256) }),
      input({ governing: { type: "invoice", id: "inv-1" } }),
    ];
    for (const refused of refusals) {
      const error = await files.reserve(tx, refused).then(
        () => undefined,
        (e: unknown) => e as Error,
      );
      expect(error).toBeInstanceOf(Error);
      expect(error?.message).not.toContain("secret-plan");
    }
    expect(sent).toEqual([]);
  });

  it("refuses a confirm or verdict to a state its phase does not reach", async () => {
    await expect(files.confirm(tx, "file-1", { state: "blocked" as never, sniffed_content_type: "application/pdf" })).rejects.toThrow(/quarantined, ready or rejected/);
    await expect(files.confirm(tx, "file-1", { state: "ready", sniffed_content_type: null })).rejects.toThrow(/media type/);
    await expect(files.mark(tx, "file-1", "missing" as never)).rejects.toThrow(/ready or blocked/);
    expect(sent).toEqual([]);
  });

  it("refuses a prune window shorter than the reserve window, and a page size outside 1 to 1000", async () => {
    const options = { store: createFakeObjectStore(), logger: { internal: () => undefined }, soft_deleted_retention_seconds: 0 };
    await expect(files.prune(tx, { ...options, reserve_window_seconds: RESERVE_WINDOW_SECONDS - 1 })).rejects.toThrow(/reserve window/);
    await expect(files.prune(tx, { ...options, soft_deleted_retention_seconds: -1 })).rejects.toThrow(/retention/);
    for (const page_size of [0, 1001, 1.5, Number.NaN]) {
      await expect(files.prune(tx, { ...options, page_size })).rejects.toThrow(/page_size/);
    }
    expect(sent).toEqual([]);
  });

  it("leaves an object outside the prefix, with an invalid key or with no timestamp for the next run", async () => {
    const old = new Date(Date.now() - (RESERVE_WINDOW_SECONDS + 60) * 1000);
    const store = {
      list: async () => ({
        objects: [
          { key: newObjectKey("purchasing"), size: 1, last_modified: old },
          { key: "billing/not-a-key", size: 1, last_modified: old },
          { key: newObjectKey("billing"), size: 1, last_modified: new Date(Number.NaN) },
        ],
      }),
    } as unknown as ObjectStore;
    const report = await files.prune(tx, {
      store,
      logger: { internal: () => undefined },
      soft_deleted_retention_seconds: 0,
    });
    expect(report.orphaned).toBe(0);
    expect(report.object_keys).toEqual([]);
  });

  it("counts an object it keeps from deletion as present, so its row never reads as vanished", async () => {
    const values: unknown[][] = [];
    const recording = createPgStoredFiles({
      domain: "billing",
      handleOf: () => ({
        query: async (_text: string, params?: readonly unknown[]) => {
          values.push([...(params ?? [])]);
          return { rows: [] };
        },
      }),
    });
    const kept = newObjectKey("billing");
    const store = {
      list: async () => ({ objects: [{ key: kept, size: 1, last_modified: new Date(Number.NaN) }] }),
    } as unknown as ObjectStore;
    await recording.prune(tx, { store, logger: { internal: () => undefined }, soft_deleted_retention_seconds: 0 });
    expect(values.some((params) => Array.isArray(params[1]) && (params[1] as unknown[]).includes(kept))).toBe(true);
  });
});

describe("a server-generated file (DATA-26)", () => {
  const input = (over: Partial<ReserveInput> = {}): ReserveInput => ({
    id: "fil_1",
    governing: { type: "billing.invoice", id: "inv-1" },
    object_key: newObjectKey("billing"),
    declared_content_type: "text/html",
    byte_size: 120,
    filename: "secret-letter.html",
    data_class: "confidential",
    ...over,
  });

  it("is reserved and confirmed ready in the caller's unit, its sniffed type the one the server read, so no row is inserted ready", async () => {
    const sent: { text: string; values: readonly unknown[] }[] = [];
    const files = createPgStoredFiles({
      domain: "billing",
      handleOf: () => ({
        query: async (text: string, values: readonly unknown[] = []) => {
          sent.push({ text, values });
          const state = text.startsWith("INSERT") ? "reserved" : "ready";
          return { rows: [{ ...input(), id: "fil_1", state, sniffed_content_type: state === "ready" ? "text/html" : null, created_at: new Date(), updated_at: new Date(), deleted_at: null }] };
        },
      }),
    });
    const row = await files.writeGenerated({ handle: {} }, input());
    expect(row).toMatchObject({ id: "fil_1", state: "ready", sniffed_content_type: "text/html" });
    expect(sent).toHaveLength(2);
    expect(sent[0]?.text).toMatch(/^INSERT INTO billing\.files/);
    expect(sent[0]?.text.split("VALUES")[0]).not.toContain("state");
    expect(sent[1]?.text).toMatch(/^UPDATE billing\.files SET state = \$2, sniffed_content_type = \$3/);
    expect(sent[1]?.values).toEqual(["fil_1", "ready", "text/html"]);
  });

  it("refuses a key another domain drew and a type with parameters before any statement, echoing no filename", async () => {
    const sent: string[] = [];
    const files = createPgStoredFiles({
      domain: "billing",
      handleOf: () => ({
        query: async (text: string) => {
          sent.push(text);
          return { rows: [] };
        },
      }),
    });
    for (const refused of [input({ object_key: newObjectKey("purchasing") }), input({ declared_content_type: "text/html; charset=utf-8" })]) {
      const error = await files.writeGenerated({ handle: {} }, refused).then(
        () => undefined,
        (e: unknown) => e as Error,
      );
      expect(error).toBeInstanceOf(Error);
      expect(error?.message).not.toContain("secret-letter");
    }
    expect(sent).toEqual([]);
  });
});
