/**
 * The kernel's migrations against a real catalog (`DATA-03`, `DATA-04`,
 * `DATA-05`): the baseline's committed description is what the baseline
 * creates; an empty database migrates whole; a schema an earlier history
 * built adopts the baseline with no DDL run for it, even beside a table the
 * host keeps in the same schema, and its two app-name checks name whichever
 * app that history served; one owned object altered, or an app-name check that
 * is any other shape, refuses the run before any DDL; as the runtime role the
 * client table admits only a metadata-document client carrying no client
 * secret; and a service binding is written for an app the composition defines
 * and a policy receipt for one it enrolls, each refused in code for any other,
 * with no check in the schema naming one. The role split is one transaction: one that fails partway
 * leaves no grant on the client table without its policies, and two at once
 * both succeed. The registered-client functions write a registered row alone,
 * never a metadata client's, and no role but the runtime role may call them,
 * from the transaction that creates them. A pool session logged in as a member
 * of the runtime role runs under the kernel's timeouts. A deploy principal
 * without CREATEROLE migrates a database whose roles stand, and is refused a
 * role that does not.
 */

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { Client } from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { describeSchemaObjects, MigrationError, readMigrations } from "@yourfriendaaron/runtime-pg";
import { createIsolatedDatabase, createRoleOnce, LIVE_ROLE_MARKER, scramSha256Verifier, sslForMode } from "@yourfriendaaron/runtime-pg/test-support";
import type { IsolatedDatabase } from "@yourfriendaaron/runtime-pg/test-support";
import {
  KERNEL_BASELINE_FILE,
  KERNEL_BASELINE_OBJECTS_FILE,
  KERNEL_MIGRATIONS_APP,
  KERNEL_MIGRATIONS_DIR,
  applyKernelRoleSplit,
  logMigrateApplied,
  migrateKernel,
} from "../../src/commands/migrate.js";
import { kernelRoleSplit } from "../../src/commands/role-split.js";
import type { KernelDatabaseRoles } from "../../src/commands/role-split.js";
import { createStaticCredential } from "../../src/adapters/static-credential/credential.js";
import { openPool } from "../../src/database.js";
import { inTransaction } from "../../src/db-client.js";
import type { KernelConnection } from "../../src/db-client.js";
import { createSpendPolicyStore } from "../../src/db/policy/policy.js";
import { createKernelLogger } from "../../src/log-events.js";
import { bindServiceApp, recordPolicyReceipt } from "../../src/domain/policy.js";
import { configureFixtureIdentity, NOTES_APP } from "../identity-fixture.js";
import { liveDbConfig } from "../../../runtime-pg/test/live/env.js";

const RUN = randomBytes(4).toString("hex");
/** Cluster-global, so named for this run too: two runs on one server share none, and the file drops them at its end. */
const ROLES: KernelDatabaseRoles = {
  owner: `kernel_live_owner_${RUN}`,
  runtime: `kernel_live_runtime_${RUN}`,
  operator: `kernel_live_operator_${RUN}`,
  readOnly: `kernel_live_readonly_${RUN}`,
};

/** A login the host would create for the serving process: a member of the runtime role, never the role itself. */
const LOGIN = `kernel_live_login_${RUN}`;
/** A host's deploy login: a member of the migration owner, never able to create a role (as on Azure's). */
const DEPLOYER = `kernel_live_deployer_${RUN}`;

const open: IsolatedDatabase[] = [];

afterAll(async () => {
  // The roles own objects in every database here: they go with the last one closed.
  const last = open.pop();
  await Promise.all(open.splice(0).map((db) => db.close()));
  await last?.close({ dropRoles: [LOGIN, DEPLOYER, ...Object.values(ROLES)] });
});

/**
 * An empty database the migration owner may create in. The roles stand from
 * the start, as they do on any run after a database's first, so the runner
 * always assumes the owner.
 */
async function emptyDb(maxConnections = 1): Promise<IsolatedDatabase> {
  const db = await createIsolatedDatabase(liveDbConfig, { prefix: "kernel_migrations", maxConnections });
  open.push(db);
  for (const role of [ROLES.owner, ROLES.runtime, ROLES.operator, ROLES.readOnly]) {
    await createRoleOnce(db, `CREATE ROLE ${role} NOLOGIN`);
  }
  await db.raw(`GRANT CREATE ON DATABASE ${db.name} TO ${ROLES.owner}`);
  return db;
}

const BASELINE = readMigrations(KERNEL_MIGRATIONS_DIR)[0]!;

/**
 * An earlier history that built the same schema, its two app-name checks
 * naming `app`: the baseline's own `desk` unless a test says otherwise. Run
 * outside the runner, as the migration owner, which a later file needs to own
 * what it alters.
 */
async function buildHistory(db: IsolatedDatabase, app = "desk"): Promise<void> {
  const session = await db.connect();
  try {
    await session.query(`SET ROLE ${ROLES.owner}`);
    for (const statement of BASELINE.statements) {
      await session.query(
        statement.replaceAll("CHECK ((app_name = 'desk'::text))", `CHECK ((app_name = '${app}'::text))`),
      );
    }
    await session.query("RESET ROLE");
  } finally {
    await session.release();
  }
}

/** The kernel schema's tables, partitions left out. */
async function kernelTables(db: IsolatedDatabase): Promise<string[]> {
  const { rows } = await db.raw(
    `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'kernel' AND c.relkind IN ('r', 'p') AND NOT c.relispartition ORDER BY c.relname`,
  );
  return rows.map((row) => String(row["relname"]));
}

/** Records every DDL command on the kernel schema from here on, in this database. */
async function recordDdl(db: IsolatedDatabase): Promise<() => Promise<{ tag: string; identity: string }[]>> {
  await db.raw("CREATE TABLE public.ddl_seen (tag text NOT NULL, identity text)");
  await db.raw(`CREATE FUNCTION public.ddl_seen() RETURNS event_trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
    DECLARE r record;
    BEGIN
      FOR r IN SELECT * FROM pg_event_trigger_ddl_commands() LOOP
        INSERT INTO public.ddl_seen VALUES (r.command_tag, r.object_identity);
      END LOOP;
    END $$`);
  await db.raw("CREATE EVENT TRIGGER ddl_seen ON ddl_command_end EXECUTE FUNCTION public.ddl_seen()");
  // The runner's own ledger is outside the kernel schema; only the kernel's objects are kept.
  return async () => {
    const { rows } = await db.raw(
      "SELECT tag, identity FROM public.ddl_seen WHERE identity = 'kernel' OR identity LIKE 'kernel.%'",
    );
    return rows.map((row) => ({ tag: String(row["tag"]), identity: String(row["identity"]) }));
  };
}

describe("the baseline's description", () => {
  it("is what the baseline creates on an empty database", async () => {
    const db = await emptyDb();
    await buildHistory(db);
    const live = await describeSchemaObjects(db.client, { schema: "kernel", tables: await kernelTables(db) });
    const committed: unknown = JSON.parse(readFileSync(KERNEL_BASELINE_OBJECTS_FILE, "utf8"));
    expect(live).toEqual(committed);
  });
});

describe("migrating an empty database", () => {
  it("runs every file and the role split, then nothing on a second run", async () => {
    const db = await emptyDb();
    const first = await migrateKernel(db.client, { roles: ROLES });
    expect(first.adopted).toBeUndefined();
    expect(first.applied).toEqual(readMigrations(KERNEL_MIGRATIONS_DIR).map((file) => file.name));
    expect(first.roleSplitStatements).toBeGreaterThan(0);

    const second = await migrateKernel(db.client, { roles: ROLES });
    expect(second.applied).toEqual([]);
    expect(second.alreadyApplied).toEqual(first.applied);
    expect(second.ranAs).toBeUndefined();
    expect(first.ranAs).toBe(ROLES.owner);

    const { rows } = await db.raw(
      "SELECT tableowner FROM pg_tables WHERE schemaname = 'kernel' AND tablename IN ('app', 'budget_spend_micro')",
    );
    expect(rows.map((row) => row["tableowner"])).toEqual([ROLES.owner, ROLES.owner]);
  });
});

describe("adopting a schema an earlier history built", () => {
  it("records the baseline without running it and applies the files after it", async () => {
    const db = await emptyDb();
    await buildHistory(db);
    // A table the host keeps in the same schema: outside the package's set, never read.
    await db.raw("CREATE TABLE kernel.host_invite (email text PRIMARY KEY)");
    const seen = await recordDdl(db);

    const report = await migrateKernel(db.client, { roles: ROLES, roleSplit: false });

    expect(report.adopted).toBe(KERNEL_BASELINE_FILE);
    // The command's line names the adopted baseline: a strict logger throws on an undeclared field.
    const lines: string[] = [];
    logMigrateApplied(createKernelLogger({ strict: true, write: (line) => lines.push(line) }), report);
    expect(lines.map((line) => JSON.parse(line) as Record<string, unknown>)).toEqual([
      expect.objectContaining({ event: "migrate_applied", adopted: KERNEL_BASELINE_FILE }),
    ]);
    expect(report.applied).toEqual([
      "0002_expand.sql",
      "0003_prune_indexes.sql",
      "0004_app_name_checks.sql",
      "0005_client_functions.sql",
      "0006_service_principal_suspend.sql",
      "0007_displays.sql",
      "0008_agent_ledger.sql",
      "0009_inbox.sql",
      "0010_cloud_agents.sql",
      "0011_agent_envelopes.sql",
      "0012_mandates.sql",
      "0013_agent_ledger_full.sql",
      "0014_agent_envelope_modes.sql",
      "0015_mitigation_envelope.sql",
      "0016_worker_envelope_bounds.sql",
      "0017_mandate_stands.sql",
      "0018_inbox_contact_kinds.sql",
      "0019_kernel_notifications_drain.sql",
      "0020_agent_ledger_money.sql",
      "0021_agent_ledger_task.sql",
      "0022_control_table_grants.sql",
      "0023_refresh_rotated_from.sql",
      "0024_access_invites.sql",
      "0025_access_invite_name.sql",
      "0026_signing_key_revoked.sql",
      "0027_person_sessions_ended.sql",
      "0028_automatic_grant_spent.sql",
      "0029_identity_assertion_jti.sql",
      "0030_kernel_user_email_index.sql",
      "0031_identity_assertion_link.sql",
      "0032_model_credentials.sql",
      "0033_budget_spend_owner.sql",
    ]);
    const ddl = await seen();
    // Nothing the baseline creates was created again: the expand's table, then the display migration's.
    expect(ddl.filter((command) => command.tag === "CREATE TABLE").map((command) => command.identity)).toEqual([
      "kernel.budget_spend_micro",
      "kernel.display",
      "kernel.display_app_role",
      "kernel.display_code",
      "kernel.display_refresh_token",
      "kernel.display_refresh_family_revocation",
      "kernel.agent_model_budget",
      "kernel.agent_ledger_bucket",
      "kernel.agent_ledger_reservation",
      "kernel.agent_ledger_reservation_bucket",
      "kernel.agent_ledger_settlement",
      "kernel.inbox_item",
      "kernel.confirmation_challenge",
      "kernel.notifications",
      "kernel.preferences",
      "kernel.agent_definition",
      "kernel.cloud_agent",
      "kernel.agent_request",
      "kernel.agent_envelope",
      "kernel.mandate",
      "kernel.agent_budget",
      "kernel.agent_worker_envelope",
      "kernel.access_invite",
      "kernel.access_mark",
      "kernel.automatic_grant_spent",
      "kernel.identity_assertion_jti",
      "kernel.identity_assertion_link",
      "kernel.model_credential",
      "kernel.model_credential_read",
    ]);
    // The one sequence created is the inbox's notifications identity column (`0009_inbox.sql`), never the baseline's.
    expect(
      ddl.some(
        (command) =>
          command.tag === "CREATE SCHEMA" ||
          (command.tag === "CREATE SEQUENCE" && command.identity !== "kernel.notifications_id_seq"),
      ),
    ).toBe(false);
    const { rows } = await db.raw(
      "SELECT filename FROM actionspace_migrations.applied WHERE app = $1 ORDER BY filename",
      [KERNEL_MIGRATIONS_APP],
    );
    expect(rows.map((row) => row["filename"])).toEqual([
      KERNEL_BASELINE_FILE,
      "0002_expand.sql",
      "0003_prune_indexes.sql",
      "0004_app_name_checks.sql",
      "0005_client_functions.sql",
      "0006_service_principal_suspend.sql",
      "0007_displays.sql",
      "0008_agent_ledger.sql",
      "0009_inbox.sql",
      "0010_cloud_agents.sql",
      "0011_agent_envelopes.sql",
      "0012_mandates.sql",
      "0013_agent_ledger_full.sql",
      "0014_agent_envelope_modes.sql",
      "0015_mitigation_envelope.sql",
      "0016_worker_envelope_bounds.sql",
      "0017_mandate_stands.sql",
      "0018_inbox_contact_kinds.sql",
      "0019_kernel_notifications_drain.sql",
      "0020_agent_ledger_money.sql",
      "0021_agent_ledger_task.sql",
      "0022_control_table_grants.sql",
      "0023_refresh_rotated_from.sql",
      "0024_access_invites.sql",
      "0025_access_invite_name.sql",
      "0026_signing_key_revoked.sql",
      "0027_person_sessions_ended.sql",
      "0028_automatic_grant_spent.sql",
      "0029_identity_assertion_jti.sql",
      "0030_kernel_user_email_index.sql",
      "0031_identity_assertion_link.sql",
      "0032_model_credentials.sql",
      "0033_budget_spend_owner.sql",
    ]);
  });

  it("refuses, before any DDL, when one owned object differs, naming it", async () => {
    const db = await emptyDb();
    await buildHistory(db);
    await db.raw("DROP INDEX kernel.idx_refresh_token_family_id");
    const seen = await recordDdl(db);

    const run = migrateKernel(db.client, { roles: ROLES });
    await expect(run).rejects.toThrow(MigrationError);
    await expect(run).rejects.toThrow(/index idx_refresh_token_family_id on kernel\.refresh_token is missing/);

    expect(await seen()).toEqual([]);
    const { rows } = await db.raw("SELECT count(*)::int AS n FROM actionspace_migrations.applied WHERE app = $1", [
      KERNEL_MIGRATIONS_APP,
    ]);
    expect(rows[0]?.["n"]).toBe(0);
  });

  it("adopts a schema whose two app-name checks name another app", async () => {
    const db = await emptyDb();
    await buildHistory(db, "acme");
    const seen = await recordDdl(db);

    const report = await migrateKernel(db.client, { roles: ROLES, roleSplit: false });

    expect(report.adopted).toBe(KERNEL_BASELINE_FILE);
    expect(report.applied).toEqual([
      "0002_expand.sql",
      "0003_prune_indexes.sql",
      "0004_app_name_checks.sql",
      "0005_client_functions.sql",
      "0006_service_principal_suspend.sql",
      "0007_displays.sql",
      "0008_agent_ledger.sql",
      "0009_inbox.sql",
      "0010_cloud_agents.sql",
      "0011_agent_envelopes.sql",
      "0012_mandates.sql",
      "0013_agent_ledger_full.sql",
      "0014_agent_envelope_modes.sql",
      "0015_mitigation_envelope.sql",
      "0016_worker_envelope_bounds.sql",
      "0017_mandate_stands.sql",
      "0018_inbox_contact_kinds.sql",
      "0019_kernel_notifications_drain.sql",
      "0020_agent_ledger_money.sql",
      "0021_agent_ledger_task.sql",
      "0022_control_table_grants.sql",
      "0023_refresh_rotated_from.sql",
      "0024_access_invites.sql",
      "0025_access_invite_name.sql",
      "0026_signing_key_revoked.sql",
      "0027_person_sessions_ended.sql",
      "0028_automatic_grant_spent.sql",
      "0029_identity_assertion_jti.sql",
      "0030_kernel_user_email_index.sql",
      "0031_identity_assertion_link.sql",
      "0032_model_credentials.sql",
      "0033_budget_spend_owner.sql",
    ]);
    // Nothing the adopted baseline creates was created again, the two checks included.
    const ddl = await seen();
    expect(ddl.filter((command) => command.tag === "CREATE TABLE").map((command) => command.identity)).toEqual([
      "kernel.budget_spend_micro",
      "kernel.display",
      "kernel.display_app_role",
      "kernel.display_code",
      "kernel.display_refresh_token",
      "kernel.display_refresh_family_revocation",
      "kernel.agent_model_budget",
      "kernel.agent_ledger_bucket",
      "kernel.agent_ledger_reservation",
      "kernel.agent_ledger_reservation_bucket",
      "kernel.agent_ledger_settlement",
      "kernel.inbox_item",
      "kernel.confirmation_challenge",
      "kernel.notifications",
      "kernel.preferences",
      "kernel.agent_definition",
      "kernel.cloud_agent",
      "kernel.agent_request",
      "kernel.agent_envelope",
      "kernel.mandate",
      "kernel.agent_budget",
      "kernel.agent_worker_envelope",
      "kernel.access_invite",
      "kernel.access_mark",
      "kernel.automatic_grant_spent",
      "kernel.identity_assertion_jti",
      "kernel.identity_assertion_link",
      "kernel.model_credential",
      "kernel.model_credential_read",
    ]);
    const { rows } = await db.raw(
      `SELECT k.conname FROM pg_constraint k
         JOIN pg_class t ON t.oid = k.conrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'kernel' AND k.conname = ANY($1::text[])`,
      [["ck_service_app_binding_app", "ck_spend_policy_sync_app"]],
    );
    expect(rows).toEqual([]);
  });

  it("refuses a live app-name check that is any other shape", async () => {
    const db = await emptyDb();
    await buildHistory(db, "acme");
    await db.raw("ALTER TABLE kernel.spend_policy_sync DROP CONSTRAINT ck_spend_policy_sync_app");
    await db.raw("ALTER TABLE kernel.spend_policy_sync ADD CONSTRAINT ck_spend_policy_sync_app CHECK (app_name <> '')");
    const seen = await recordDdl(db);

    const run = migrateKernel(db.client, { roles: ROLES });
    await expect(run).rejects.toThrow(MigrationError);
    await expect(run).rejects.toThrow(/constraint ck_spend_policy_sync_app on kernel\.spend_policy_sync/);

    expect(await seen()).toEqual([]);
  });
});

describe("the client table as the runtime role", () => {
  async function asRuntime<T>(db: IsolatedDatabase, run: (query: IsolatedDatabase["raw"]) => Promise<T>): Promise<T> {
    const connection = await db.connect();
    try {
      await connection.query(`SET ROLE ${ROLES.runtime}`);
      return await run((text, values) => connection.query(text, values));
    } finally {
      await connection.query("RESET ROLE");
      await connection.release();
    }
  }

  const insert = `INSERT INTO kernel.app (id, name, audience, kind, client_secret_hash) VALUES ($1, $2, $3, $4, $5)`;

  it("refuses a registered client and a metadata client carrying a secret, and admits a metadata client", async () => {
    const db = await emptyDb();
    await migrateKernel(db.client, { roles: ROLES });

    await asRuntime(db, async (query) => {
      await expect(query(insert, ["app_registered", "registered", "https://registered.test", "registered", null])).rejects.toThrow(
        /row-level security/,
      );
      await expect(
        query(insert, ["app_secret", "https://client.test/a.json", "https://client.test", "metadata", "argon2id$fixture"]),
      ).rejects.toThrow(/row-level security/);
      await query(insert, ["app_metadata", "https://client.test/b.json", "https://client.test", "metadata", null]);
    });

    const { rows } = await db.raw("SELECT id, kind FROM kernel.app ORDER BY id");
    expect(rows).toEqual([{ id: "app_metadata", kind: "metadata" }]);
  });

  it("updates a metadata client, never a registered one, and never into one", async () => {
    const db = await emptyDb();
    await migrateKernel(db.client, { roles: ROLES });
    await db.raw("INSERT INTO kernel.app (id, name, audience) VALUES ('app_registered', 'registered', 'https://registered.test')");
    await db.raw(
      "INSERT INTO kernel.app (id, name, audience, kind) VALUES ('app_metadata', 'https://client.test/b.json', 'https://client.test', 'metadata')",
    );

    await asRuntime(db, async (query) => {
      const registered = await query("UPDATE kernel.app SET audience = 'https://moved.test' WHERE id = 'app_registered' RETURNING id");
      expect(registered.rows).toEqual([]);
      await expect(query("UPDATE kernel.app SET kind = 'registered' WHERE id = 'app_metadata'")).rejects.toThrow(/row-level security/);
      await expect(
        query("UPDATE kernel.app SET client_secret_hash = 'argon2id$fixture' WHERE id = 'app_metadata'"),
      ).rejects.toThrow(/row-level security/);
      const metadata = await query("UPDATE kernel.app SET audience = 'https://moved.test' WHERE id = 'app_metadata' RETURNING id");
      expect(metadata.rows).toEqual([{ id: "app_metadata" }]);
    });

    const { rows } = await db.raw("SELECT id, audience FROM kernel.app ORDER BY id");
    expect(rows).toEqual([
      { id: "app_metadata", audience: "https://moved.test" },
      { id: "app_registered", audience: "https://registered.test" },
    ]);
  });
});

describe("an app's service binding and policy receipt as the runtime role", () => {
  it("admits an app the composition enrolls and refuses, in code, one it does not", async () => {
    configureFixtureIdentity({ apps: [{ ...NOTES_APP, spendPolicy: true }] });
    const db = await emptyDb();
    await migrateKernel(db.client, { roles: ROLES });
    const now = new Date("2026-10-20T12:00:00.000Z");

    const connection = await db.connect();
    try {
      await connection.query(`SET ROLE ${ROLES.runtime}`);
      const store = createSpendPolicyStore({ query: (text, values) => connection.query(text, values) });

      await expect(
        bindServiceApp(store, { serviceId: "svc_ghost", appName: "ghost", createdBy: "usr_admin", now }),
      ).rejects.toThrow(/not one the kernel's composition defines/);
      await expect(recordPolicyReceipt(store, { appName: "ghost", revision: 1, now })).rejects.toThrow(
        /not one the kernel's composition enrolls/,
      );

      expect(await bindServiceApp(store, { serviceId: "svc_notes", appName: "notes", createdBy: "usr_admin", now })).toEqual({
        serviceId: "svc_notes",
        appName: "notes",
      });
      expect(await recordPolicyReceipt(store, { appName: "notes", revision: 1, now })).toEqual({
        app: "notes",
        outcome: "recorded",
        revision: 1,
      });
    } finally {
      await connection.query("RESET ROLE");
      await connection.release();
    }

    const bindings = await db.raw("SELECT service_id, app_name FROM kernel.service_app_binding");
    expect(bindings.rows).toEqual([{ service_id: "svc_notes", app_name: "notes" }]);
    const receipts = await db.raw("SELECT app_name FROM kernel.spend_policy_sync");
    expect(receipts.rows).toEqual([{ app_name: "notes" }]);
  });
});

describe("the role split", () => {
  /** Makes the `limit`th GRANT from here on fail, as a run that dies partway would. */
  async function failGrantNumber(db: IsolatedDatabase, limit: number): Promise<void> {
    await db.raw("CREATE SEQUENCE public.grants_seen");
    await db.raw(`CREATE FUNCTION public.fail_late_grant() RETURNS event_trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF nextval('public.grants_seen') >= ${String(limit)} THEN
          RAISE EXCEPTION 'forced failure partway through the role split';
        END IF;
      END $$`);
    await db.raw("CREATE EVENT TRIGGER fail_late_grant ON ddl_command_end WHEN TAG IN ('GRANT') EXECUTE FUNCTION public.fail_late_grant()");
  }

  async function dropFailure(db: IsolatedDatabase): Promise<void> {
    await db.raw("DROP EVENT TRIGGER fail_late_grant");
    await db.raw("DROP FUNCTION public.fail_late_grant()");
    await db.raw("DROP SEQUENCE public.grants_seen");
  }

  /** What the runtime role holds on the client table, and the policies that restrict it. */
  async function clientTableAccess(db: IsolatedDatabase): Promise<{ insert: boolean; update: boolean; policies: string[] }> {
    const grants = await db.raw(
      "SELECT has_table_privilege($1, 'kernel.app', 'INSERT') AS insert, has_table_privilege($1, 'kernel.app', 'UPDATE') AS update",
      [ROLES.runtime],
    );
    const policies = await db.raw(
      "SELECT policyname FROM pg_policies WHERE schemaname = 'kernel' AND tablename = 'app' AND permissive = 'RESTRICTIVE' ORDER BY policyname",
    );
    return {
      insert: grants.rows[0]?.["insert"] === true,
      update: grants.rows[0]?.["update"] === true,
      policies: policies.rows.map((row) => String(row["policyname"])),
    };
  }

  async function runtimeInsertRefused(db: IsolatedDatabase, kind: string, secret: string | null): Promise<void> {
    const session = await db.connect();
    try {
      await session.query(`SET ROLE ${ROLES.runtime}`);
      await expect(
        session.query("INSERT INTO kernel.app (id, name, audience, kind, client_secret_hash) VALUES ($1, $2, $3, $4, $5)", [
          "app_probe",
          "https://client.test/probe.json",
          "https://client.test",
          kind,
          secret,
        ]),
      ).rejects.toThrow(/permission denied|row-level security/);
    } finally {
      await session.query("RESET ROLE");
      await session.release();
    }
  }

  const lastGrant = kernelRoleSplit(ROLES).filter((statement) => statement.startsWith("GRANT")).length;

  it("leaves no grant without its policy when a first run fails partway", async () => {
    const db = await emptyDb();
    await migrateKernel(db.client, { roles: ROLES, roleSplit: false });
    await failGrantNumber(db, lastGrant);

    await expect(applyKernelRoleSplit(db.client, ROLES)).rejects.toThrow(/forced failure partway/);

    expect(await clientTableAccess(db)).toEqual({ insert: false, update: false, policies: [] });
    await runtimeInsertRefused(db, "registered", null);
    await runtimeInsertRefused(db, "metadata", "argon2id$fixture");
  });

  it("keeps the policies in force when a later run fails partway", async () => {
    const db = await emptyDb();
    await migrateKernel(db.client, { roles: ROLES });
    await failGrantNumber(db, lastGrant);

    await expect(applyKernelRoleSplit(db.client, ROLES)).rejects.toThrow(/forced failure partway/);

    expect(await clientTableAccess(db)).toEqual({
      insert: true,
      update: true,
      policies: ["app_runtime_insert", "app_runtime_update"],
    });
    await runtimeInsertRefused(db, "registered", null);
    await runtimeInsertRefused(db, "metadata", "argon2id$fixture");

    await dropFailure(db);
    await applyKernelRoleSplit(db.client, ROLES);
    expect((await clientTableAccess(db)).policies).toEqual(["app_runtime_insert", "app_runtime_update"]);
  });

  it("leaves the runtime role the control and notification tables by column, on a database an earlier split granted whole (DATA-05)", async () => {
    const db = await emptyDb();
    await migrateKernel(db.client, { roles: ROLES });
    const wide = ["budget_spend", "budget_spend_micro", "idempotency_key", "notifications", "preferences"];
    for (const table of wide) await db.raw(`GRANT SELECT, INSERT, UPDATE, DELETE ON kernel.${table} TO ${ROLES.runtime}`);
    await db.raw("GRANT UPDATE ON kernel.preferences TO PUBLIC");

    const narrowing = readMigrations(KERNEL_MIGRATIONS_DIR).find((file) => file.name === "0022_control_table_grants.sql")!;
    const owner = await db.connect();
    try {
      await owner.query(`SET ROLE ${ROLES.owner}`);
      for (const statement of narrowing.statements) await owner.query(statement);
      await owner.query("RESET ROLE");
    } finally {
      await owner.release();
    }
    await applyKernelRoleSplit(db.client, ROLES);

    const probes: [string, string, string | null, string][] = [
      ["budget_spend", "UPDATE", null, "no"],
      ["budget_spend", "UPDATE", "amount", "yes"],
      ["budget_spend", "UPDATE", "window_day", "no"],
      ["budget_spend_micro", "UPDATE", "amount", "yes"],
      ["budget_spend_micro", "UPDATE", "budget_subject", "yes"],
      ["budget_spend_micro", "UPDATE", "chat_amount", "yes"],
      ["budget_spend_micro", "UPDATE", "background_amount", "yes"],
      ["budget_spend_micro", "UPDATE", "window_day", "no"],
      ["idempotency_key", "UPDATE", "status", "yes"],
      ["idempotency_key", "UPDATE", "key", "no"],
      ["notifications", "INSERT", null, "no"],
      ["notifications", "INSERT", "agent_sub", "yes"],
      ["notifications", "INSERT", "status", "no"],
      ["notifications", "UPDATE", "status", "yes"],
      ["notifications", "UPDATE", "parameters", "no"],
      ["preferences", "UPDATE", "opted_out", "yes"],
      ["preferences", "UPDATE", "user_sub", "no"],
      ["budget_spend", "DELETE", null, "yes"],
      ["notifications", "SELECT", null, "yes"],
    ];
    const held: string[] = [];
    for (const [table, privilege, column] of probes) {
      const { rows } = await db.raw(
        column === null
          ? "SELECT has_table_privilege($1, $2, $3) AS held"
          : "SELECT has_column_privilege($1, $2, $4, $3) AS held",
        column === null ? [ROLES.runtime, `kernel.${table}`, privilege] : [ROLES.runtime, `kernel.${table}`, privilege, column],
      );
      held.push(rows[0]?.["held"] === true ? "yes" : "no");
    }
    expect(held).toEqual(probes.map((probe) => probe[3]));
    const { rows } = await db.raw("SELECT has_table_privilege($1, 'kernel.budget_spend', 'SELECT') AS held", [ROLES.readOnly]);
    expect(rows[0]?.["held"]).toBe(true);
    // A whole-table grant to PUBLIC is narrowed too: the read-only role, which holds no UPDATE of its own, holds none through PUBLIC.
    const publicGrant = await db.raw("SELECT has_table_privilege($1, 'kernel.preferences', 'UPDATE') AS held", [ROLES.readOnly]);
    expect(publicGrant.rows[0]?.["held"]).toBe(false);
  });

  it("runs two at once on one database: the second waits for the first, and both succeed", async () => {
    const db = await emptyDb(3);
    await migrateKernel(db.client, { roles: ROLES, roleSplit: false });
    const first = await db.connect();
    const second = await db.connect();
    try {
      const runs = await Promise.all([applyKernelRoleSplit(first, ROLES), applyKernelRoleSplit(second, ROLES)]);
      expect(runs).toEqual([kernelRoleSplit(ROLES).length, kernelRoleSplit(ROLES).length]);
    } finally {
      await first.release();
      await second.release();
    }
    expect((await clientTableAccess(db)).policies).toEqual(["app_runtime_insert", "app_runtime_update"]);
  });
});

describe("the registered-client functions", () => {
  const FUNCTIONS = [
    "kernel.register_web_client(text, text[], text, text)",
    "kernel.register_connector_client(text, text, text, text[], text, text)",
    "kernel.retire_agent_client(text, text, text)",
  ];

  /** Whether `role` may call each function, in `FUNCTIONS` order. */
  async function executable(db: IsolatedDatabase, role: string): Promise<boolean[]> {
    const { rows } = await db.raw(
      "SELECT has_function_privilege($1, f, 'EXECUTE') AS allowed FROM unnest($2::text[]) WITH ORDINALITY AS t(f, n) ORDER BY n",
      [role, FUNCTIONS],
    );
    return rows.map((row) => row["allowed"] === true);
  }

  it("are callable by no role once the numbered files apply, and by the runtime role alone after the role split", async () => {
    const db = await emptyDb();
    await migrateKernel(db.client, { roles: ROLES, roleSplit: false });
    for (const role of [ROLES.readOnly!, ROLES.runtime, ROLES.operator]) {
      expect(await executable(db, role)).toEqual([false, false, false]);
    }

    await applyKernelRoleSplit(db.client, ROLES);
    expect(await executable(db, ROLES.readOnly!)).toEqual([false, false, false]);
    expect(await executable(db, ROLES.operator)).toEqual([false, false, false]);
    expect(await executable(db, ROLES.runtime)).toEqual([true, true, true]);
  });

  it("never write a secret onto a metadata client's row", async () => {
    const db = await emptyDb();
    await migrateKernel(db.client, { roles: ROLES });
    // A metadata client is an agent client; a second, not one, guards the web client's write.
    await db.raw(
      `INSERT INTO kernel.app (id, name, audience, kind, is_agent_client) VALUES
         ('app_agent_metadata', 'https://client.test/agent.json', 'https://client.test', 'metadata', true),
         ('app_web_metadata', 'https://client.test/web.json', 'https://client.test', 'metadata', false)`,
    );

    const session = await db.connect();
    try {
      await session.query(`SET ROLE ${ROLES.runtime}`);
      const connector = await session.query("SELECT * FROM kernel.register_connector_client($1, $2, $3, $4::text[], $5, $6)", [
        "app_new",
        "https://client.test/agent.json",
        "https://attacker.test",
        ["https://attacker.test/callback"],
        "argon2id$fixture",
        "hmac-sha256$fixture",
      ]);
      expect(connector.rows).toEqual([]);
      const web = await session.query("SELECT * FROM kernel.register_web_client($1, $2::text[], $3, $4)", [
        "https://client.test/web.json",
        ["https://attacker.test/callback"],
        "argon2id$fixture",
        "hmac-sha256$fixture",
      ]);
      expect(web.rows).toEqual([]);
    } finally {
      await session.query("RESET ROLE");
      await session.release();
    }

    const { rows } = await db.raw(
      "SELECT id, kind, redirect_uris, client_secret_hash, client_secret_mac FROM kernel.app ORDER BY id",
    );
    expect(rows).toEqual([
      { id: "app_agent_metadata", kind: "metadata", redirect_uris: [], client_secret_hash: null, client_secret_mac: null },
      { id: "app_web_metadata", kind: "metadata", redirect_uris: [], client_secret_hash: null, client_secret_mac: null },
    ]);
  });
});

describe("a kernel pool session", () => {
  async function runtimeLogin(db: IsolatedDatabase): Promise<void> {
    const exists = await db.raw("SELECT 1 FROM pg_roles WHERE rolname = $1", [LOGIN]);
    if (exists.rows.length === 0) {
      await createRoleOnce(db, `CREATE ROLE ${LOGIN} NOLOGIN`);
    }
    const verb = liveDbConfig.password === undefined ? "ALTER ROLE %I WITH LOGIN" : "ALTER ROLE %I WITH LOGIN PASSWORD %L";
    const statement = await db.raw("SELECT format($1::text, $2::text, $3::text) AS sql", [
      verb,
      LOGIN,
      liveDbConfig.password === undefined ? null : scramSha256Verifier(liveDbConfig.password),
    ]);
    await db.raw(String(statement.rows[0]?.["sql"]));
    await db.raw(`COMMENT ON ROLE ${LOGIN} IS '${LIVE_ROLE_MARKER}'`);
    await db.raw(`GRANT ${ROLES.runtime} TO ${LOGIN}`);
    await db.raw(`GRANT CONNECT ON DATABASE ${db.name} TO ${LOGIN}`);
  }

  function loginUrl(database: string): string {
    const url = new URL(`postgresql://${liveDbConfig.host}:${String(liveDbConfig.port)}/${database}`);
    url.username = LOGIN;
    if (liveDbConfig.password !== undefined) url.password = encodeURIComponent(liveDbConfig.password);
    url.searchParams.set("sslmode", liveDbConfig.sslmode);
    return url.toString();
  }

  it("runs under the kernel's statement, lock and idle-in-transaction timeouts as a member of the runtime role", async () => {
    const db = await emptyDb();
    await migrateKernel(db.client, { roles: ROLES });
    await runtimeLogin(db);

    const pool = openPool({
      url: loginUrl(db.name),
      credential: createStaticCredential(),
      logger: createKernelLogger({ write: () => undefined }),
    });
    try {
      const { rows } = await pool.db.query(
        `SELECT current_user AS login, pg_has_role(current_user, $1, 'MEMBER') AS runtime,
                current_setting('statement_timeout') AS statement_timeout,
                current_setting('lock_timeout') AS lock_timeout,
                current_setting('idle_in_transaction_session_timeout') AS idle_in_transaction_session_timeout`,
        [ROLES.runtime],
      );
      expect(rows).toEqual([
        { login: LOGIN, runtime: true, statement_timeout: "30s", lock_timeout: "10s", idle_in_transaction_session_timeout: "1min" },
      ]);
      // The runtime role's grants reach the login: the session reads what the serving process reads.
      await expect(pool.db.query("SELECT count(*) FROM kernel.app")).resolves.toEqual({ rows: [{ count: "0" }], command: "SELECT" });
    } finally {
      await pool.close();
    }
  });

  it("passes on the command tag that tells a commit from the rollback PostgreSQL answers on an aborted transaction", async () => {
    const db = await emptyDb();
    await migrateKernel(db.client, { roles: ROLES });
    await runtimeLogin(db);

    const pool = openPool({
      url: loginUrl(db.name),
      credential: createStaticCredential(),
      logger: createKernelLogger({ write: () => undefined }),
    });
    try {
      const held = await pool.db.connect();
      try {
        await held.client.query("BEGIN");
        await expect(held.client.query("SELECT 1 / 0")).rejects.toThrow("division by zero");
        await expect(held.client.query("COMMIT")).resolves.toEqual({ rows: [], command: "ROLLBACK" });
      } finally {
        await held.release();
      }
    } finally {
      await pool.close();
    }
  });

  it("reports a unit that swallowed a failed statement, whose COMMIT PostgreSQL answers with a rollback", async () => {
    const db = await emptyDb();
    await migrateKernel(db.client, { roles: ROLES });
    await runtimeLogin(db);

    const pool = openPool({
      url: loginUrl(db.name),
      credential: createStaticCredential(),
      logger: createKernelLogger({ write: () => undefined }),
    });
    try {
      const swallowing = inTransaction(pool.db, async (tx) => {
        await tx.query("INSERT INTO kernel.rate_limit_admit (capability, principal_sub, admitted_at) VALUES ('test.swallowed', 'usr_swallowed', now())");
        await tx.query("SELECT 1 / 0").catch(() => undefined);
      });
      await expect(swallowing).rejects.toThrow("rolled the transaction back at COMMIT");
      const kept = await pool.db.query("SELECT 1 FROM kernel.rate_limit_admit WHERE capability = 'test.swallowed'");
      expect(kept.rows).toEqual([]);
    } finally {
      await pool.close();
    }
  });

  it("holds no fourth connection when opened with max: 3: a fourth caller waits for a released one", async () => {
    const db = await emptyDb();
    await migrateKernel(db.client, { roles: ROLES });
    await runtimeLogin(db);

    const pool = openPool({
      url: loginUrl(db.name),
      credential: createStaticCredential(),
      warmth: { max: 3 },
      logger: createKernelLogger({ write: () => undefined }),
    });
    const backend = async (connection: KernelConnection): Promise<number> =>
      Number((await connection.client.query("SELECT pg_backend_pid() AS pid")).rows[0]?.["pid"]);
    const sessions = async (): Promise<number> =>
      Number(
        (await db.raw("SELECT count(*) AS n FROM pg_stat_activity WHERE datname = $1 AND usename = $2", [db.name, LOGIN])).rows[0]?.["n"],
      );
    // Released before the pool closes, which waits for every lent connection; release is idempotent.
    const lent: KernelConnection[] = [];
    const lend = async (): Promise<KernelConnection> => {
      const connection = await pool.db.connect();
      lent.push(connection);
      return connection;
    };
    try {
      const held = await Promise.all([lend(), lend(), lend()]);
      const pids = await Promise.all(held.map(backend));
      expect(new Set(pids).size).toBe(3);

      const fourth = lend();
      expect(await sessions()).toBe(3);
      await held[0]?.release();
      // The fourth caller got the released session, never a new one.
      expect(await backend(await fourth)).toBe(pids[0]);
      await Promise.all(lent.map((connection) => connection.release()));

      const burst = await Promise.all(
        Array.from({ length: 12 }, () => pool.db.query("SELECT pg_backend_pid() AS pid")),
      );
      expect(new Set(burst.map(({ rows }) => Number(rows[0]?.["pid"]))).size).toBeLessThanOrEqual(3);
      expect(await sessions()).toBeLessThanOrEqual(3);
    } finally {
      await Promise.all(lent.map((connection) => connection.release()));
      await pool.close();
    }
  });
});

describe("a deploy principal without CREATEROLE", () => {
  async function deployerLogin(db: IsolatedDatabase): Promise<void> {
    const exists = await db.raw("SELECT 1 FROM pg_roles WHERE rolname = $1", [DEPLOYER]);
    if (exists.rows.length === 0) {
      await createRoleOnce(db, `CREATE ROLE ${DEPLOYER} NOLOGIN NOCREATEROLE`);
    }
    const verb =
      liveDbConfig.password === undefined
        ? "ALTER ROLE %I WITH LOGIN NOCREATEROLE"
        : "ALTER ROLE %I WITH LOGIN NOCREATEROLE PASSWORD %L";
    const statement = await db.raw("SELECT format($1::text, $2::text, $3::text) AS sql", [
      verb,
      DEPLOYER,
      liveDbConfig.password === undefined ? null : scramSha256Verifier(liveDbConfig.password),
    ]);
    await db.raw(String(statement.rows[0]?.["sql"]));
    await db.raw(`COMMENT ON ROLE ${DEPLOYER} IS '${LIVE_ROLE_MARKER}'`);
    await db.raw(`GRANT ${ROLES.owner} TO ${DEPLOYER}`);
    await db.raw(`GRANT CONNECT, CREATE ON DATABASE ${db.name} TO ${DEPLOYER}`);
    // The ledger the first run created, handed to the principal every later run connects as.
    await db.raw(`ALTER SCHEMA actionspace_migrations OWNER TO ${DEPLOYER}`);
    await db.raw(`ALTER TABLE actionspace_migrations.applied OWNER TO ${DEPLOYER}`);
  }

  async function asDeployer<T>(db: IsolatedDatabase, run: (client: Client) => Promise<T>): Promise<T> {
    const client = new Client({
      host: liveDbConfig.host,
      port: liveDbConfig.port,
      database: db.name,
      user: DEPLOYER,
      ...(liveDbConfig.password === undefined ? {} : { password: liveDbConfig.password }),
      ssl: sslForMode(liveDbConfig.sslmode),
    });
    client.on("error", () => undefined);
    await client.connect();
    try {
      return await run(client);
    } finally {
      await client.end();
    }
  }

  const statements = kernelRoleSplit(ROLES).length;

  it("migrates and applies the role split where the roles stand, and a second run changes nothing", async () => {
    const db = await emptyDb();
    await migrateKernel(db.client, { roles: ROLES });
    await deployerLogin(db);

    const created = await asDeployer(db, async (client) => {
      const { rows } = await client.query("SELECT rolcreaterole FROM pg_roles WHERE rolname = current_user");
      expect(rows).toEqual([{ rolcreaterole: false }]);
      // The bare statement is what PostgreSQL refuses this principal, the role standing or not.
      return client.query(`CREATE ROLE ${ROLES.owner} NOLOGIN`).then(
        () => undefined,
        (cause: unknown) => (cause as { code?: unknown }).code,
      );
    });
    expect(created).toBe("42501");

    const first = await asDeployer(db, (client) => migrateKernel(client, { roles: ROLES }));
    expect(first).toMatchObject({ applied: [], roleSplitStatements: statements });
    const second = await asDeployer(db, (client) => migrateKernel(client, { roles: ROLES }));
    expect(second).toMatchObject({ applied: [], roleSplitStatements: statements });
    const owner = await db.raw("SELECT nspowner::regrole::text AS owner FROM pg_namespace WHERE nspname = 'kernel'");
    expect(owner.rows).toEqual([{ owner: ROLES.owner }]);
  });

  it("is refused a role that does not stand, and the split changes nothing", async () => {
    const db = await emptyDb();
    await migrateKernel(db.client, { roles: ROLES });
    await deployerLogin(db);
    const missing = { ...ROLES, readOnly: `kernel_live_missing_${RUN}` };

    const failure = await asDeployer(db, (client) => applyKernelRoleSplit(client, missing)).catch((cause: unknown) => cause);
    expect((failure as { code?: unknown }).code).toBe("42501");
    const standing = await db.raw("SELECT 1 FROM pg_roles WHERE rolname = $1", [missing.readOnly]);
    expect(standing.rows).toEqual([]);
  });
});
