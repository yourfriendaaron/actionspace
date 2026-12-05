/**
 * A machine principal's grant and lifecycle on a real database (`IDN-11`),
 * through the fixture kernel's deploy steps and its serving runtime: the
 * migrations, the reconcile as the migration owner and the cold start, then
 * the token endpoint and the capabilities as the runtime role.
 *
 * - The reconcile applies the notes service principal's committed list in
 *   place: a changed list is one audit row under `operator:reconcile`
 *   carrying the old and new lists, written even where the log's partitions
 *   are the operator's; an unchanged one writes nothing. The client and the
 *   principal keep their ids and secret, and the next mint carries the list.
 * - Suspend through the pipeline stamps the principal as the runtime role,
 *   ends the client's refresh families and is audited; the token endpoint
 *   refuses the suspended principal; resume lets it mint again.
 * - A revoked principal stays revoked: suspend and resume are refused, and
 *   the reconcile never writes it.
 */

import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildAuthzContext } from "@yourfriendaaron/capability/testing";
import type { IsolatedDatabase } from "@yourfriendaaron/runtime-pg/test-support";
import type { ColdStartManifest } from "@yourfriendaaron/kernel/commands/cold-start";
import { reconcile } from "@yourfriendaaron/kernel/commands/reconcile";
import { verifyFromLastAnchor } from "@yourfriendaaron/kernel/db/audit/jobs";
import { foldedMachineScopes } from "@yourfriendaaron/kernel/identity/policy";
import { KERNEL_SCOPES } from "@yourfriendaaron/kernel/identity/scopes";
import { createKernelLogger } from "@yourfriendaaron/kernel/log-events";
import { OAuthError } from "@yourfriendaaron/kernel/protocol/oauth";
import { handleTokenRequest } from "@yourfriendaaron/kernel/protocol/token";
import type { TokenRequest } from "@yourfriendaaron/kernel/protocol/token";
import type { KernelRuntime } from "@yourfriendaaron/kernel/runtime";
import { composeFixtureKernel, NOTES_SERVICE_SCOPES } from "../../src/kernel.js";
import type { FixtureKernelSettings } from "../../src/kernel.js";
import { createFixtureGoogle } from "../fixture-google.js";
import { fixtureSettings, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, ISSUER } from "../settings.js";
import { startFixtureKernel } from "../start-kernel.js";
import type { FixtureKernel } from "../start-kernel.js";
import { liveDbConfig } from "./env.js";

const WIDER = [KERNEL_SCOPES.AUDIT_WRITE, KERNEL_SCOPES.REGISTRY_READ];
/** A list as the kernel commits it for the notes app, which the spend policy enrolls (`CAP-18d`). */
const committed = (scopes: readonly string[]): string[] => foldedMachineScopes(scopes, true);

let kernel: FixtureKernel | undefined;
let db: IsolatedDatabase;
let settings: FixtureKernelSettings;
let runtime: KernelRuntime;
let runtimeDb: FixtureKernel["runtimeDb"];
let coldStart: ColdStartManifest;
let serviceSecret: string;
let outputDir: string;
const logLines: string[] = [];

const logger = createKernelLogger({ write: (line) => logLines.push(line) });

/** The deploy's reconcile under `scopes` as the notes service's committed list. */
async function deployWith(scopes: readonly string[]): Promise<void> {
  await composeFixtureKernel({ ...settings, notesServiceScopes: scopes });
  await reconcile(logger);
}

/** The last reconcile's summary line. */
function lastSummary(): Record<string, unknown> {
  const line = logLines.filter((entry) => entry.includes('"reconcile_machine_grants"')).at(-1) ?? "{}";
  return JSON.parse(line) as Record<string, unknown>;
}

async function scopesOf(id: string): Promise<string[]> {
  const { rows } = await db.raw("SELECT scopes FROM kernel.service_principal WHERE id = $1", [id]);
  return rows[0]?.["scopes"] as string[];
}

async function auditRows(action: string): Promise<Record<string, unknown>[]> {
  const { rows } = await db.raw("SELECT envelope FROM kernel.audit_log WHERE action = $1 ORDER BY seq", [action]);
  return rows.map((row) => row["envelope"] as Record<string, unknown>);
}

function credentials(scope: string): TokenRequest {
  return {
    grantType: "client_credentials",
    clientId: coldStart.service_principal.id,
    clientSecret: serviceSecret,
    code: undefined,
    codeVerifier: undefined,
    redirectUri: undefined,
    refreshToken: undefined,
    scope,
    resource: ISSUER,
    subjectToken: undefined,
    subjectTokenType: undefined,
    actSub: undefined,
  };
}

async function mint(scope: string): Promise<string> {
  return (await handleTokenRequest(runtime.protocol.token, credentials(scope))).scope;
}

/** A kernel administrator's verified context, as the admin pages' page token carries it. */
const admin = () =>
  buildAuthzContext({
    principal: { sub: "usr_7ZZZZZZZZZ0000000000000003", type: "user" },
    acting_for: { sub: "usr_7ZZZZZZZZZ0000000000000003", type: "user" },
    roles: ["kernel.admin"],
    scopes: [KERNEL_SCOPES.GRANT_READ, KERNEL_SCOPES.GRANT_WRITE],
    claims: "fresh",
    token: { jti: "jti-fixture-admin", iss: ISSUER, aud: ISSUER, exp: Math.floor(Date.now() / 1000) + 300 },
  }) as unknown as Parameters<KernelRuntime["invoke"]>[2];

async function invoke(name: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const capability = runtime.registry.get(name);
  if (capability === undefined) throw new Error(`${name} is not registered`);
  return (await runtime.invoke(capability, input, admin(), {
    correlation_id: `cor_${name}`,
    request_id: `req_${name}_${String(Date.now())}`,
    surface: "ui",
  })) as Record<string, unknown>;
}

beforeAll(async () => {
  outputDir = join(mkdtempSync(join(tmpdir(), "kernel-fixture-machine-")), "cold-start");
  // The sign-in leg is configured, as a deployment's is; nothing here signs in.
  const google = await createFixtureGoogle({ clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_CLIENT_SECRET });
  kernel = await startFixtureKernel({
    live: liveDbConfig,
    prefix: "kernel_fixture_machine",
    logger,
    provider: false,
    settings: (database) => fixtureSettings({ ...database, outputDir, google, logLines }),
  });
  ({ db, settings, runtime, runtimeDb, coldStart } = kernel);
  // The deploy's steps on an empty database: no principal stood yet for the committed list.
  expect(lastSummary()).toMatchObject({ applied: 0, absent: 1, gaps: 0 });
  serviceSecret = readFileSync(join(outputDir, coldStart.service_principal.secret_file), "utf8");

  // The log's partitions are the operator's in a running kernel (`partition-ahead`); the reconcile writes through the parent.
  const { rows: partitions } = await db.raw(
    "SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid JOIN pg_class p ON p.oid = i.inhparent WHERE p.relname = 'audit_log'",
  );
  for (const row of partitions) await db.raw(`ALTER TABLE kernel.${String(row["relname"])} OWNER TO ${kernel.roles.operator}`);
});

afterAll(async () => {
  await kernel?.close();
  if (outputDir !== undefined) rmSync(join(outputDir, ".."), { recursive: true, force: true });
});

describe("the deploy's reconcile of a committed grant", () => {
  it("leaves a principal already holding its list alone, with no audit row", async () => {
    expect(await scopesOf(coldStart.service_principal.id)).toEqual(committed(NOTES_SERVICE_SCOPES));
    await deployWith(NOTES_SERVICE_SCOPES);
    expect(lastSummary()).toMatchObject({ applied: 0, unchanged: 1 });
    expect(await auditRows("kernel.reconcile_machine_grant")).toEqual([]);
  });

  it("widens and narrows the same principal in place, one audit row each with both lists, and the next mint carries the list", async () => {
    const { rows: before } = await db.raw("SELECT id, client_secret_hash FROM kernel.service_principal");
    await deployWith(WIDER);
    expect(lastSummary()).toMatchObject({ applied: 1, unchanged: 0 });
    expect(await scopesOf(coldStart.service_principal.id)).toEqual(committed(WIDER));
    expect(await mint(WIDER.join(" "))).toBe(WIDER.join(" "));

    await deployWith(NOTES_SERVICE_SCOPES);
    expect(await scopesOf(coldStart.service_principal.id)).toEqual(committed(NOTES_SERVICE_SCOPES));
    expect(await mint(WIDER.join(" "))).toBe(KERNEL_SCOPES.AUDIT_WRITE);

    // Neither replaced: the same principal, the same secret.
    const { rows: after } = await db.raw("SELECT id, client_secret_hash FROM kernel.service_principal");
    expect(after).toEqual(before);

    const rows = await auditRows("kernel.reconcile_machine_grant");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      app: "kernel",
      result: "success",
      surface: "cli",
      principal: { sub: "operator:reconcile", type: "service", jti: null },
      resource: { type: "kernel.service_principal", id: coldStart.service_principal.id },
      extra: { "kernel.scopes_before": committed(NOTES_SERVICE_SCOPES).join(" "), "kernel.scopes_after": committed(WIDER).join(" ") },
    });
    expect(rows[1]).toMatchObject({
      extra: { "kernel.scopes_before": committed(WIDER).join(" "), "kernel.scopes_after": committed(NOTES_SERVICE_SCOPES).join(" ") },
    });
    expect(String(rows[0]?.["build_stamp"])).toMatch(/^[0-9a-f]+\.[0-9a-f]{12}\.[0-9a-f]{12}$/);

    // The migration owner's rows joined the one chain the runtime's rows are on (`AUD-13`).
    const chain = await verifyFromLastAnchor({ query: (text, values) => db.client.query(text, values) });
    expect(chain.ok).toBe(true);
    const { rows: tail } = await db.raw("SELECT action FROM kernel.audit_log ORDER BY seq DESC LIMIT 1");
    expect(tail).toEqual([{ action: "kernel.reconcile_machine_grant" }]);
  });
});

describe("suspend and resume through the pipeline", () => {
  it("lets the runtime role write a principal's suspension and nothing else of it", async () => {
    const id = coldStart.service_principal.id;
    await expect(
      runtimeDb.query("UPDATE kernel.service_principal SET scopes = '{}' WHERE id = $1", [id]),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      runtimeDb.query("UPDATE kernel.service_principal SET revoked_at = NULL WHERE id = $1", [id]),
    ).rejects.toMatchObject({ code: "42501" });
    await runtimeDb.query("UPDATE kernel.service_principal SET suspended_at = NULL WHERE id = $1", [id]);
  });

  it("stamps the principal as the runtime role, ends its client's refresh families, refuses its mint, and resumes it", async () => {
    const id = coldStart.service_principal.id;
    const suspended = await invoke("suspend_service_principal", { id });
    expect(suspended).toMatchObject({ id, outcome: "suspended", refresh_families_ended: 0 });
    const { rows: stamped } = await db.raw("SELECT suspended_at, revoked_at FROM kernel.service_principal WHERE id = $1", [id]);
    expect(stamped[0]?.["suspended_at"]).not.toBeNull();
    expect(stamped[0]?.["revoked_at"]).toBeNull();

    await expect(mint(KERNEL_SCOPES.AUDIT_WRITE)).rejects.toMatchObject({ code: "invalid_grant", message: "The service principal is suspended." });
    await expect(mint(KERNEL_SCOPES.AUDIT_WRITE)).rejects.toBeInstanceOf(OAuthError);
    expect(await invoke("suspend_service_principal", { id })).toMatchObject({ outcome: "already_suspended", refresh_families_ended: 0 });

    const listed = (await invoke("list_service_principals", {}))["principals"] as Record<string, unknown>[];
    expect(listed.find((principal) => principal["id"] === id)).toMatchObject({ agent_client: false, revoked_at: null });
    expect(listed.find((principal) => principal["id"] === id)?.["suspended_at"]).not.toBeNull();

    expect(await invoke("resume_service_principal", { id })).toEqual({ id, outcome: "resumed" });
    expect(await mint(KERNEL_SCOPES.AUDIT_WRITE)).toBe(KERNEL_SCOPES.AUDIT_WRITE);

    const audited = [
      ...(await auditRows("kernel.suspend_service_principal")),
      ...(await auditRows("kernel.resume_service_principal")),
    ];
    expect(audited.map((row) => row["result"])).toEqual(["success", "success", "success"]);
    expect(audited[0]).toMatchObject({ principal: { sub: "usr_7ZZZZZZZZZ0000000000000003" }, resource: { id }, surface: "ui" });
  });

  it("ends every refresh family an agent client holds when it is suspended, and lists it as an agent client", async () => {
    // A registered agent client and its grant, seeded as the connector's provisioning leaves them.
    const id = "app_01FIXTUREAGENTCLIENT0000";
    await db.raw(
      `INSERT INTO kernel.app (id, name, audience, redirect_uris, is_agent_client, kind)
       VALUES ($1, 'fixture-connector', $2, '{}', true, 'registered')`,
      [id, ISSUER],
    );
    await db.raw(
      `INSERT INTO kernel.service_principal (id, name, scopes, created_at) VALUES ($1, 'fixture connector', $2, now())`,
      [id, ["kernel:audit.read"]],
    );
    await db.raw("INSERT INTO kernel.kernel_user (subject, idp_sub, email) VALUES ('usr_seeded', 'idp-seeded', 'seeded@example.com')");
    for (const family of ["family:one", "family:two"]) {
      await db.raw(
        `INSERT INTO kernel.refresh_token (id, family_id, token_hash, subject, client_id, granted_scopes, resource, expires_at)
         VALUES ($1, $2, $3, 'usr_seeded', $4, '{}', $5, now() + interval '1 day')`,
        [`tok_${family}`, family, `hash-${family}`, id, ISSUER],
      );
    }

    expect(await invoke("suspend_service_principal", { id })).toMatchObject({ id, outcome: "suspended", refresh_families_ended: 2 });
    const { rows: families } = await db.raw(
      `SELECT t.family_id, t.revoked_reason, r.reason
         FROM kernel.refresh_token t JOIN kernel.refresh_family_revocation r ON r.family_id = t.family_id
        WHERE t.client_id = $1 ORDER BY t.family_id`,
      [id],
    );
    expect(families).toEqual([
      { family_id: "family:one", revoked_reason: "suspended", reason: "suspended" },
      { family_id: "family:two", revoked_reason: "suspended", reason: "suspended" },
    ]);
    const listed = (await invoke("list_service_principals", {}))["principals"] as Record<string, unknown>[];
    expect(listed.find((principal) => principal["id"] === id)).toMatchObject({ agent_client: true, name: "fixture connector" });

    // A family a redemption founded in the instant the suspend committed ends at resume, in the same unit.
    await db.raw(
      `INSERT INTO kernel.refresh_token (id, family_id, token_hash, subject, client_id, granted_scopes, resource, expires_at)
       VALUES ('tok_raced', 'family:raced', 'hash-raced', 'usr_seeded', $1, '{}', $2, now() + interval '1 day')`,
      [id, ISSUER],
    );
    expect(await invoke("resume_service_principal", { id })).toEqual({ id, outcome: "resumed" });
    const { rows: raced } = await db.raw("SELECT revoked_reason FROM kernel.refresh_token WHERE id = 'tok_raced'");
    expect(raced).toEqual([{ revoked_reason: "suspended" }]);
    const [resumeRow] = (await auditRows("kernel.resume_service_principal")).filter(
      (row) => (row["resource"] as { id?: string }).id === id,
    );
    expect(resumeRow).toMatchObject({ extra: { "kernel.refresh_families_ended": 1 } });
  });

  it("suspends every agent client in one call with one audit row naming the counts, and leaves a standalone service alone", async () => {
    const agent = "app_01FIXTUREAGENTCLIENT0000";
    await db.raw(
      `INSERT INTO kernel.refresh_token (id, family_id, token_hash, subject, client_id, granted_scopes, resource, expires_at)
       VALUES ('tok_all', 'family:all', 'hash-all', 'usr_seeded', $1, '{}', $2, now() + interval '1 day')`,
      [agent, ISSUER],
    );
    expect(await invoke("suspend_agent_clients", {})).toEqual({ suspended: 1, already_suspended: 0, refresh_families_ended: 1 });
    const { rows } = await db.raw("SELECT id, suspended_at IS NOT NULL AS suspended FROM kernel.service_principal ORDER BY id");
    expect(rows).toEqual([
      { id: agent, suspended: true },
      { id: coldStart.service_principal.id, suspended: false },
    ]);
    const audited = await auditRows("kernel.suspend_agent_clients");
    expect(audited).toHaveLength(1);
    expect(audited[0]).toMatchObject({
      result: "success",
      extra: {
        "kernel.agent_clients_suspended": 1,
        "kernel.agent_clients_already_suspended": 0,
        "kernel.refresh_families_ended": 1,
      },
    });
    expect(await invoke("suspend_agent_clients", {})).toEqual({ suspended: 0, already_suspended: 1, refresh_families_ended: 0 });
  });

  it("refuses a revoked principal both ways, and the reconcile never writes it", async () => {
    const id = coldStart.service_principal.id;
    await db.raw("UPDATE kernel.service_principal SET revoked_at = now() WHERE id = $1", [id]);
    await expect(invoke("suspend_service_principal", { id })).rejects.toMatchObject({ code: "conflict" });
    await expect(invoke("resume_service_principal", { id })).rejects.toMatchObject({ code: "conflict" });

    const written = (await auditRows("kernel.reconcile_machine_grant")).length;
    await deployWith(WIDER);
    expect(lastSummary()).toMatchObject({ applied: 0, revoked: 1 });
    expect(await scopesOf(id)).toEqual(committed(NOTES_SERVICE_SCOPES));
    expect(await auditRows("kernel.reconcile_machine_grant")).toHaveLength(written);
  });
});
