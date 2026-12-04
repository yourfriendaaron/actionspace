/**
 * The kernel's admin capability handlers, run through a real registry and the
 * pipeline with in-memory stores: the kill switch's read for a service and a
 * delegated token (`AUTHZ-08`), its writes and their audit rows (`AUD-10`),
 * the spend limit's `numeric(20, 6)` ceiling (`SEC-23`), the sign-out revokes
 * of a session's refresh family, a role and a service principal (`IDN-09`,
 * `AUTHZ-03`), and a grant answered `200` when it is already held (`API-07`).
 *
 * The database is an in-memory `SqlClient`: every statement the capability's
 * store issues is answered from a map, so a handler that never reaches its
 * store, or reaches the wrong one, fails here.
 */

import { InvalidInput, NotFound, Registry, createInvoker, createKernelFreezeStore } from "@yourfriendaaron/capability";
import type { AuthzContext, AuthzFields, InvocationMeta } from "@yourfriendaaron/capability";
import { mountRest } from "@yourfriendaaron/capability/rest";
import { buildAuthzContext, captureLogger, memoryRuntimePorts } from "@yourfriendaaron/capability/testing";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import { declareKernelCapabilities } from "../src/capabilities/declare.js";
import { declaredKernelApps } from "../src/declared-apps.js";
import type { SqlClient } from "../src/db-client.js";
import { resetKernelIdentity } from "../src/identity/policy.js";
import { KERNEL_SCOPES } from "../src/identity/scopes.js";
import { sha256Hex } from "../src/protocol/oauth.js";
import { createClientSecretMac } from "../src/protocol/client-secret-mac.js";
import { APP_AUDIENCE, NOTES_APP, configureFixtureIdentity } from "./identity-fixture.js";

const NOW = new Date("2026-10-20T12:00:00.000Z");
const REFRESH_TOKEN = "refresh-token-for-notes";
const SERVICE = "svc_kernel";
const PERSON = "usr_01K5AAAAAAAAAAAAAAAAAAAAAA";

/** The notes app registers the one capability the kill switch throws a freeze on. */
const NOTES_WITH_CAPABILITY = {
  ...NOTES_APP,
  capabilities: [{ name: "write_note", title: "Write a note", action: "notes.write_note" }],
  spendPolicy: true,
};

type Row = Record<string, unknown>;

interface FakeKernelDatabase {
  readonly client: SqlClient;
  readonly freezes: Map<string, string>;
  readonly grants: Map<string, { appId: string; roleId: string; grantedBy: string; grantedAt: string }>;
  readonly revocations: { familyId: string; reason: string; revokedAt: string }[];
  readonly policy: { revision: number; defaults: Map<string, string>; overrides: Map<string, string> };
  readonly principals: Map<string, { revokedAt: Date | null }>;
  readonly auditLog: Row[];
  readonly spendReports: Row[];
  readonly statements: string[];
  readonly accessWrites: { sql: string; values: unknown[] }[];
}

/**
 * The tables those handlers touch: the kill switch, grants and the Authorization page's bookkeeping, service
 * principals, the spend policy, the service binding, the refresh-token
 * family and the audit chain. Rows are the driver's shape, so the stores' own mappers run.
 */
function fakeKernelDatabase(): FakeKernelDatabase {
  const freezes = new Map<string, string>();
  const grants: FakeKernelDatabase["grants"] = new Map();
  const revocations: FakeKernelDatabase["revocations"] = [];
  const policy = { revision: 3, defaults: new Map<string, string>(), overrides: new Map<string, string>() };
  const principals = new Map([[SERVICE, { revokedAt: null as Date | null }]]);
  const statements: string[] = [];
  const accessWrites: { sql: string; values: unknown[] }[] = [];
  const auditLog: Row[] = [];
  const spendReports: Row[] = [];
  const apps: Row[] = [
    {
      id: "app_notes",
      name: "notes",
      audience: APP_AUDIENCE,
      redirect_uris: ["https://notes.fixture.test/auth/callback"],
      is_agent_client: false,
      client_secret_hash: null,
      client_secret_mac: null,
      created_at: NOW,
    },
  ];
  const roles: Row[] = [
    { id: "role_notes_user", app_id: "app_notes", app_name: "notes", name: "notes.user", default_scopes: ["notes:read"] },
  ];
  const users = new Set([PERSON, "usr_person"]);
  const bindings = new Map([[SERVICE, "notes"]]);
  const refresh = {
    id: "rt_1",
    family_id: "fam_1",
    token_hash: sha256Hex(REFRESH_TOKEN),
    subject: "usr_person",
    client_id: "app_notes",
    granted_scopes: [] as string[],
    resource: APP_AUDIENCE,
    issued_at: NOW,
    expires_at: new Date(NOW.getTime() + 90 * 86_400_000),
    last_redeemed_at: null as Date | null,
    retired_at: null as Date | null,
    revoked_at: null as Date | null,
    revoked_reason: null as string | null,
  };

  const grantKey = (subject: string, appId: string, roleId: string): string => `${subject}:${appId}:${roleId}`;

  /** A result the adapters spell differently: the store reads `rowCount` where a driver has one. */
  const result = (rows: Row[], rowCount?: number): { rows: Row[] } =>
    rowCount === undefined ? { rows } : Object.assign({ rows }, { rowCount });

  const client: SqlClient = {
    query: async (text, values = []) => {
      const sql = text.replace(/\s+/g, " ").trim();
      statements.push(sql);
      const value = (index: number): string => String(values[index]);

      if (sql.includes("kernel.audit_chain_head")) {
        return { rows: [{ head_seq: auditLog.length, head_hash: "0".repeat(64) }] };
      }
      if (sql.includes("kernel.audit_seq")) {
        return { rows: [{ seq: auditLog.length + 1 }] };
      }
      if (sql.includes("kernel.audit_log")) {
        if (sql.startsWith("INSERT")) {
          auditLog.push({ id: value(0), app: value(2), action: value(3) });
          return { rows: [] };
        }
        return { rows: auditLog.filter((row) => row["id"] === value(0)).map((row) => ({ id: row["id"] })) };
      }

      if (sql.includes("kernel.frozen_capability")) {
        if (sql.startsWith("INSERT")) {
          const name = value(0);
          if (freezes.has(name)) return { rows: [] };
          const frozenAt = new Date(NOW).toISOString();
          freezes.set(name, frozenAt);
          return { rows: [{ frozen_at: frozenAt }] };
        }
        if (sql.startsWith("DELETE")) {
          const name = value(0);
          const at = value(1);
          if (freezes.get(name) !== at) return { rows: [] };
          freezes.delete(name);
          return { rows: [{ name }] };
        }
        if (sql.includes("name = ANY($1)")) {
          const asked = values[0] as string[];
          return { rows: asked.filter((name) => freezes.has(name)).map((name) => ({ name })) };
        }
        if (sql.startsWith("SELECT name")) {
          return {
            rows: [...freezes.entries()]
              .map(([name, frozen_at]) => ({ name, frozen_at }))
              .sort((a, b) => (a.frozen_at === b.frozen_at ? (a.name < b.name ? -1 : 1) : a.frozen_at < b.frozen_at ? 1 : -1)),
          };
        }
        const found = freezes.get(value(0));
        return { rows: found === undefined ? [] : [{ frozen_at: found }] };
      }

      if (sql.includes("kernel.budget_spend_report")) {
        if (sql.startsWith("INSERT")) {
          spendReports.push({ app: value(0), capability: value(1), amount: value(7) });
          return { rows: [] };
        }
        throw new Error(`fake kernel database: no answer for ${sql}`);
      }

      if (sql.includes("kernel.spend_policy_head")) {
        if (sql.startsWith("UPDATE")) {
          if (policy.revision !== Number(values[1])) return { rows: [] };
          policy.revision += 1;
          return { rows: [{ revision: policy.revision }] };
        }
        return { rows: [{ revision: policy.revision }] };
      }

      if (sql.includes("kernel.spend_policy_default")) {
        policy.defaults.set(value(0), value(1));
        return { rows: [] };
      }

      if (sql.includes("kernel.spend_policy_override")) {
        policy.overrides.set(`${value(0)}:${value(1)}`, value(2));
        return { rows: [] };
      }

      if (sql.includes("kernel.service_principal")) {
        const principal = principals.get(value(0));
        if (principal === undefined) return { rows: [] };
        if (sql.startsWith("UPDATE")) {
          if (principal.revokedAt !== null) return { rows: [] };
          principal.revokedAt = new Date(value(1));
          return { rows: [{ id: value(0) }] };
        }
        return {
          rows: [
            {
              id: value(0),
              name: value(0),
              scopes: [],
              client_secret_hash: null,
              client_secret_mac: null,
              revoked_at: principal.revokedAt,
            },
          ],
        };
      }

      if (sql.includes("kernel.service_app_binding")) {
        const bound = bindings.get(value(0));
        return { rows: bound === undefined ? [] : [{ service_id: value(0), app_name: bound }] };
      }

      if (sql.includes("kernel.refresh_family_revocation")) {
        const familyId = value(0);
        if (!revocations.some((entry) => entry.familyId === familyId)) {
          revocations.push({ familyId, reason: value(1), revokedAt: value(2) });
        }
        return { rows: [] };
      }

      if (sql.includes("kernel.refresh_token")) {
        if (sql.startsWith("UPDATE")) {
          if (refresh.family_id === value(0)) {
            refresh.revoked_at ??= new Date(value(2));
            refresh.revoked_reason ??= value(1);
          }
          return { rows: [] };
        }
        return refresh.token_hash === value(0) ? { rows: [{ ...refresh }] } : { rows: [] };
      }

      // The Authorization page's bookkeeping beside a grant change (`domain/authorization.ts`), recorded as written.
      if (sql.includes("kernel.access_")) {
        accessWrites.push({ sql: sql.split(" ").slice(0, 3).join(" "), values: [...values] });
        return { rows: [] };
      }

      if (sql.includes("kernel.user_app_role")) {
        if (sql.startsWith("INSERT")) {
          const key = grantKey(value(0), value(1), value(2));
          if (grants.has(key)) return result([], 0);
          grants.set(key, { appId: value(1), roleId: value(2), grantedBy: value(3), grantedAt: value(4) });
          return result([], 1);
        }
        if (sql.startsWith("DELETE")) {
          const key = grantKey(value(0), value(1), value(2));
          return result([], grants.delete(key) ? 1 : 0);
        }
        if (sql.startsWith("SELECT 1")) {
          return { rows: grants.has(grantKey(value(0), value(1), value(2))) ? [{ ok: 1 }] : [] };
        }
        const subject = value(0);
        return {
          rows: [...grants.entries()]
            .filter(([key]) => key.startsWith(`${subject}:`))
            .map(([, grant]) => ({
              user_subject: subject,
              app_id: grant.appId,
              app_name: apps.find((app) => app["id"] === grant.appId)?.["name"],
              role_id: grant.roleId,
              role_name: roles.find((role) => role["id"] === grant.roleId)?.["name"],
              granted_by: grant.grantedBy,
              granted_at: grant.grantedAt,
            })),
        };
      }

      if (sql.includes("kernel.role")) {
        return { rows: roles };
      }

      if (sql.includes("kernel.app")) {
        if (sql.includes("WHERE id = $1")) {
          return { rows: apps.filter((app) => app["id"] === value(0)) };
        }
        if (sql.includes("WHERE name = $1 AND audience = $2")) {
          return { rows: apps.filter((app) => app["name"] === value(0) && app["audience"] === value(1)) };
        }
        return { rows: apps.filter((app) => app["name"] === value(0)) };
      }

      if (sql.includes("kernel.kernel_user")) {
        return { rows: users.has(value(0)) ? [{ subject: value(0) }] : [] };
      }

      throw new Error(`fake kernel database: no answer for ${sql}`);
    },
  };

  return { client, freezes, grants, revocations, policy, principals, auditLog, spendReports, statements, accessWrites };
}

/** Every kernel scope the handlers below require, on one context. */
const KERNEL_SCOPES_FOR_ADMIN: readonly string[] = [
  KERNEL_SCOPES.FREEZE_READ,
  KERNEL_SCOPES.FREEZE_WRITE,
  KERNEL_SCOPES.FREEZE_RELEASE,
  KERNEL_SCOPES.SPEND_POLICY_WRITE,
  KERNEL_SCOPES.REFRESH_FAMILY_REVOKE,
  KERNEL_SCOPES.GRANT_WRITE,
  KERNEL_SCOPES.AUDIT_WRITE,
];

function context(fields: Partial<AuthzFields> = {}): AuthzContext {
  // The test typecheck maps the runtime's root to source but `./testing` to its built types,
  // so the one brand reads as two types; the value is the mint the testing entry built.
  return buildAuthzContext({
    principal: { sub: SERVICE, type: "service" },
    acting_for: { sub: SERVICE, type: "service" },
    roles: [],
    scopes: KERNEL_SCOPES_FOR_ADMIN,
    claims: "fresh",
    token: {
      jti: "tok_admin_01",
      iss: "https://kernel.fixture.test",
      aud: "https://kernel.fixture.test",
      exp: 4102444800,
    },
    ...fields,
  }) as unknown as AuthzContext;
}

const PERSON_CONTEXT = context({
  principal: { sub: PERSON, type: "user" },
  acting_for: { sub: PERSON, type: "user" },
});

const META: InvocationMeta = {
  correlation_id: "cor_admin_01",
  request_id: "req_admin_01",
  surface: "rest",
};

interface Harness {
  readonly registry: Registry;
  readonly db: FakeKernelDatabase;
  readonly invoke: ReturnType<typeof createInvoker>;
  readonly rows: ReturnType<typeof memoryRuntimePorts>["memory"]["rows"];
  readonly logs: ReturnType<typeof memoryRuntimePorts>["memory"]["logs"];
}

/** A registry of the kernel's capability module, over the fake database, through the pipeline. */
function harness(notes: typeof NOTES_WITH_CAPABILITY = NOTES_WITH_CAPABILITY): Harness {
  configureFixtureIdentity({ apps: [notes] });
  const db = fakeKernelDatabase();
  const registry = new Registry();
  const freeze = { isFrozen: async (name: string): Promise<boolean> => db.freezes.has(name) };
  declareKernelCapabilities(
    { freeze, clientSecretMac: createClientSecretMac({ current: Buffer.alloc(32, 7) }) },
    registry,
  );
  const runtime = memoryRuntimePorts({ app: "kernel", now: () => NOW });
  const invoke = createInvoker({
    ...runtime.ports,
    handles: {
      begin: async ({ domain, read_only }) => ({
        domain,
        read_only,
        handle: db.client,
        commit: async () => undefined,
        rollback: async () => undefined,
      }),
    },
  });
  return { registry, db, invoke, rows: runtime.memory.rows, logs: runtime.memory.logs };
}

function capability(registry: Registry, name: string) {
  const cap = registry.get(name);
  if (cap === undefined) throw new Error(`${name} was not declared`);
  return cap;
}

afterEach(() => {
  resetKernelIdentity();
});


const b64url = (text: string): string => Buffer.from(text).toString("base64url");

describe("check_capability_frozen", () => {
  it("answers a nondelegated service from the freeze store, and refuses a delegated token", async () => {
    const { registry, db, invoke } = harness();
    db.freezes.set("write_note", NOW.toISOString());
    const read = capability(registry, "check_capability_frozen");

    await expect(invoke(read, { capability: "write_note" }, context(), META)).resolves.toEqual({ frozen: true });
    await expect(invoke(read, { capability: "never_frozen" }, context(), META)).resolves.toEqual({ frozen: false });

    // A delegated token is a person's authority, not an app process's (AUTHZ-08).
    const delegated = context({ acting_for: { sub: "usr_person", type: "user" } });
    await expect(invoke(read, { capability: "write_note" }, delegated, META)).rejects.toBeInstanceOf(NotFound);
    await expect(invoke(read, { capability: "write_note" }, PERSON_CONTEXT, META)).rejects.toBeInstanceOf(NotFound);
  });
});

/** Notes registering three capabilities, so the whole read has several names to answer. */
const NOTES_WITH_THREE = {
  ...NOTES_WITH_CAPABILITY,
  capabilities: [
    { name: "write_note", title: "Write a note", action: "notes.write_note" },
    { name: "delete_note", title: "Delete a note", action: "notes.delete_note" },
    { name: "share_note", title: "Share a note", action: "notes.share_note" },
  ],
};

describe("read_freeze_state", () => {
  // The bug it catches: an answer naming freezes outside the caller's own catalogue (a catalogue oracle).
  it("answers the bound app's own capabilities, frozen or not, and no other name", async () => {
    const { registry, db, invoke } = harness(NOTES_WITH_THREE);
    db.freezes.set("delete_note", NOW.toISOString());
    // A freeze on a name notes does not register: another app's, or a row written by SQL.
    db.freezes.set("post_ledger_entry", NOW.toISOString());

    await expect(invoke(capability(registry, "read_freeze_state"), {}, context(), META)).resolves.toEqual({
      capabilities: { write_note: false, delete_note: true, share_note: false },
    });
  });

  // The bug it catches: one query per capability on the kernel's side.
  it("reads every name in one query", async () => {
    const { registry, db, invoke } = harness(NOTES_WITH_THREE);
    await invoke(capability(registry, "read_freeze_state"), {}, context(), META);
    expect(db.statements.filter((sql) => sql.includes("kernel.frozen_capability"))).toEqual([
      "SELECT name FROM kernel.frozen_capability WHERE name = ANY($1)",
    ]);
  });

  it("answers for nothing to an unbound service, and refuses a person and a delegated token", async () => {
    const { registry, db, invoke } = harness(NOTES_WITH_THREE);
    db.freezes.set("delete_note", NOW.toISOString());
    const read = capability(registry, "read_freeze_state");

    const unbound = context({ principal: { sub: "svc_unbound", type: "service" }, acting_for: { sub: "svc_unbound", type: "service" } });
    await expect(invoke(read, {}, unbound, META)).resolves.toEqual({ capabilities: {} });
    const delegated = context({ acting_for: { sub: "usr_person", type: "user" } });
    await expect(invoke(read, {}, delegated, META)).rejects.toBeInstanceOf(NotFound);
    await expect(invoke(read, {}, PERSON_CONTEXT, META)).rejects.toBeInstanceOf(NotFound);
  });

  it("cannot itself be frozen", async () => {
    const { registry, invoke } = harness(NOTES_WITH_THREE);
    await expect(
      invoke(capability(registry, "freeze_capability"), { capability: "read_freeze_state" }, PERSON_CONTEXT, META),
    ).rejects.toMatchObject({ status: 409 });
  });
});

describe("the app's kernel freeze client against the kernel's REST routes", () => {
  /** The kernel's REST surface over the harness, every request the app's service context. */
  function served(h: Harness) {
    const app = new Hono();
    mountRest(app, {
      registry: h.registry,
      invoke: h.invoke,
      authenticate: async () => context(),
      typeBaseUri: "https://errors.fixture.test",
      newCorrelationId: () => "cor_rest_01",
      newRequestId: () => "req_rest_01",
      logger: captureLogger(),
      build: { stamp: "test-build" },
    });
    const paths: string[] = [];
    const store = createKernelFreezeStore({
      endpoint: "https://kernel.fixture.test/v1/frozen",
      serviceToken: async () => "svc_tok",
      logger: captureLogger(),
      fetch: async (url, init) => {
        paths.push(new URL(String(url)).pathname);
        return app.request(String(url), init);
      },
    });
    return { store, paths };
  }

  // The bug it catches: a client addressing a route the kernel does not mount, so every read fails and destructive capabilities refuse.
  it("reads the app's whole answer and one switch through the routes the kernel mounts", async () => {
    const h = harness(NOTES_WITH_THREE);
    h.db.freezes.set("delete_note", NOW.toISOString());
    const { store, paths } = served(h);

    await expect(store.readAll?.()).resolves.toEqual(
      new Map([
        ["write_note", false],
        ["delete_note", true],
        ["share_note", false],
      ]),
    );
    await expect(store.isFrozen("delete_note")).resolves.toBe(true);
    await expect(store.isFrozen("never_frozen")).resolves.toBe(false);
    expect(paths).toEqual(["/v1/freeze-state", "/v1/frozen/delete_note", "/v1/frozen/never_frozen"]);
  });
});

describe("freeze_capability and unfreeze_capability", () => {
  it("write the freeze through the unit and stage the audit row of each act", async () => {
    const { registry, db, invoke, rows } = harness();
    const freeze = capability(registry, "freeze_capability");
    const unfreeze = capability(registry, "unfreeze_capability");

    const frozen = await invoke(freeze, { capability: "write_note" }, PERSON_CONTEXT, META);
    expect(frozen).toMatchObject({ outcome: "frozen", capability: "write_note", app: "notes" });
    expect(db.freezes.get("write_note")).toBe(NOW.toISOString());

    // Idempotent: a second throw keeps the first instant (AUTHZ-08).
    await expect(invoke(freeze, { capability: "write_note" }, PERSON_CONTEXT, META)).resolves.toMatchObject({
      outcome: "already_frozen",
      frozen_at: NOW.toISOString(),
    });

    const freezeRow = rows.find((row) => row.action === "kernel.freeze_capability" && row.result === "success");
    expect(freezeRow).toMatchObject({
      action: "kernel.freeze_capability",
      result: "success",
      surface: "rest",
      principal: { sub: PERSON, type: "user" },
      acting_for: { sub: PERSON, type: "user" },
      resource: { type: "kernel.capability", id: "write_note" },
    });

    await expect(
      invoke(unfreeze, { capability: "write_note", frozen_at: NOW.toISOString() }, PERSON_CONTEXT, META),
    ).resolves.toEqual({ capability: "write_note", frozen_at: NOW.toISOString() });
    expect(db.freezes.size).toBe(0);

    const releaseRow = rows.find((row) => row.action === "kernel.unfreeze_capability" && row.result === "success");
    expect(releaseRow).toMatchObject({
      action: "kernel.unfreeze_capability",
      result: "success",
      resource: { type: "kernel.capability", id: "write_note" },
    });
  });

  it("refuses a name no app registers and a release of a freeze nobody threw", async () => {
    const { registry, invoke } = harness();
    await expect(
      invoke(capability(registry, "freeze_capability"), { capability: "no_such_capability" }, PERSON_CONTEXT, META),
    ).rejects.toBeInstanceOf(NotFound);
    await expect(
      invoke(
        capability(registry, "unfreeze_capability"),
        { capability: "write_note", frozen_at: NOW.toISOString() },
        PERSON_CONTEXT,
        META,
      ),
    ).rejects.toBeInstanceOf(NotFound);
  });
});

describe("the spend limit's ceiling", () => {
  it("writes an amount the numeric(20, 6) column holds and refuses one above it", async () => {
    const { registry, db, invoke } = harness();
    const setDefault = capability(registry, "set_spend_policy_default");

    // 14 integer digits and six fractional ones is the column's whole width.
    await expect(
      invoke(setDefault, { bucket: "chat", amount: "99999999999999.999999" }, PERSON_CONTEXT, META),
    ).resolves.toEqual({ bucket: "chat", currency: "USD", amount: "99999999999999.999999", revision: 4 });
    expect(db.policy.defaults.get("chat")).toBe("99999999999999.999999");

    // 15 integer digits do not fit, and a value the column would round is refused before the write (SEC-23).
    await expect(
      invoke(setDefault, { bucket: "chat", amount: "100000000000000" }, PERSON_CONTEXT, META),
    ).rejects.toBeInstanceOf(InvalidInput);
    // Seven fractional digits are below the column's resolution.
    await expect(
      invoke(setDefault, { bucket: "chat", amount: "1.0000001" }, PERSON_CONTEXT, META),
    ).rejects.toBeInstanceOf(InvalidInput);
    expect(db.policy.defaults.get("chat")).toBe("99999999999999.999999");
  });

  it("refuses an override above the ceiling for a user the kernel holds, without writing it", async () => {
    const { registry, db, invoke } = harness();
    await expect(
      invoke(
        capability(registry, "set_spend_policy_override"),
        { subject: PERSON, bucket: "background", amount: "999999999999999" },
        PERSON_CONTEXT,
        META,
      ),
    ).rejects.toBeInstanceOf(InvalidInput);
    expect(db.policy.overrides.size).toBe(0);
  });
});

describe("the session's revokes", () => {
  it("revoke a bound app's refresh family through the stores, then answer already_revoked", async () => {
    const { registry, db, invoke, rows } = harness();
    const revoke = capability(registry, "revoke_refresh_family");

    const first = (await invoke(revoke, { refresh_token: REFRESH_TOKEN }, context(), META)) as {
      family_id: string;
      outcome: string;
      revoked_at: string;
    };
    expect(first).toMatchObject({ family_id: "fam_1", outcome: "revoked" });
    expect(typeof first.revoked_at).toBe("string");
    expect(db.revocations).toEqual([{ familyId: "fam_1", reason: "logout", revokedAt: first.revoked_at }]);

    // The family keeps its first revocation when asked again (IDN-09).
    await expect(invoke(revoke, { refresh_token: REFRESH_TOKEN }, context(), META)).resolves.toMatchObject({
      family_id: "fam_1",
      outcome: "already_revoked",
      revoked_at: first.revoked_at,
    });
    expect(db.revocations).toHaveLength(1);

    const revokeRow = rows.find((row) => row.action === "kernel.revoke_refresh_family" && row.result === "success");
    expect(revokeRow).toMatchObject({
      action: "kernel.revoke_refresh_family",
      result: "success",
      resource: { type: "kernel.refresh_family" },
    });
  });

  it("revoke a role through the grant store and audit the revoke", async () => {
    const { registry, db, invoke, rows } = harness();
    const grant = capability(registry, "grant_role");
    const revoke = capability(registry, "revoke_role");

    // Seed the held grant the revoke removes.
    await invoke(grant, { user_subject: PERSON, app: "notes", role: "notes.user" }, PERSON_CONTEXT, META);
    expect(db.grants.size).toBe(1);

    await expect(
      invoke(revoke, { grant_id: `${PERSON}:app_notes:role_notes_user` }, PERSON_CONTEXT, META),
    ).resolves.toEqual({ outcome: "revoked", grant_id: `${PERSON}:app_notes:role_notes_user`, role: "notes.user" });
    expect(db.grants.size).toBe(0);
    // The grant consumed the person's invite and cleared their mark; the revoke marked them removed, by the caller.
    expect(db.accessWrites.map((write) => write.sql)).toEqual([
      "DELETE FROM kernel.access_invite",
      "DELETE FROM kernel.access_mark",
      "INSERT INTO kernel.access_mark",
    ]);
    expect(db.accessWrites[2]?.values.slice(0, 3)).toEqual(["notes", PERSON, PERSON]);

    const revokeRow = rows.find((row) => row.action === "kernel.revoke_role" && row.result === "success");
    expect(revokeRow).toMatchObject({
      action: "kernel.revoke_role",
      result: "success",
      resource: { type: "kernel.grant", id: `${PERSON}:app_notes:role_notes_user` },
    });
  });
  it("revoke a service principal through its store and audit the revoke", async () => {
    const { registry, db, invoke, rows } = harness();
    const revoke = capability(registry, "revoke_service_principal");

    const first = (await invoke(revoke, { id: SERVICE }, PERSON_CONTEXT, META)) as {
      id: string;
      outcome: string;
      revoked_at: string;
    };
    expect(first).toMatchObject({ id: SERVICE, outcome: "revoked" });
    expect(db.principals.get(SERVICE)?.revokedAt?.toISOString()).toBe(first.revoked_at);

    // A second revoke keeps the first instant, and the token mint refuses the row from then on.
    await expect(invoke(revoke, { id: SERVICE }, PERSON_CONTEXT, META)).resolves.toMatchObject({
      id: SERVICE,
      outcome: "already_revoked",
      revoked_at: first.revoked_at,
    });

    const revokeRow = rows.find((row) => row.action === "kernel.revoke_service_principal" && row.result === "success");
    expect(revokeRow).toMatchObject({
      action: "kernel.revoke_service_principal",
      result: "success",
      resource: { type: "kernel.service_principal", id: SERVICE },
    });
  });
});

describe("create_audit_entry holds the row's app to the writer's binding", () => {
  /** An app's row as its outbox drain posts it. */
  const envelope = (app: string, id: string) => ({
    id,
    ts: "2026-10-20T11:59:00.000Z",
    app,
    build_stamp: "a1b2c3d4.0f1e2d3c4b5a.9f8e7d6c5b4a",
    action: `${app}.write_note`,
    result: "success",
    surface: "rest",
    principal: { sub: PERSON, type: "user", jti: "tok_01K5AAAAAAAAAAAAAAAAAAAAAA" },
    acting_for: { sub: PERSON, type: "user" },
    resource: { type: `${app}.note` },
    request: { id: "req_app_01", correlation_id: "cor_app_01" },
  });

  // The bug: a refused row's 422 named no field, so the app could not tell which one to fix.
  it("refuses an envelope naming the refused field's path in the 422 and on the input_refused line, never a value", async () => {
    const { registry, invoke, logs } = harness();
    const create = capability(registry, "create_audit_entry");
    const canary = "cor_canary_7f3a9";
    const refusedRow = { ...envelope("notes", "aud_notes_09"), result: "denied", request: { id: "req_app_09", correlation_id: canary } };

    await expect(invoke(create, refusedRow, context(), META)).rejects.toMatchObject({
      code: "invalid_input",
      issues: expect.arrayContaining([expect.objectContaining({ path: "denied_reason", message: expect.stringContaining("AUD-08") })]),
    });
    expect(logs.filter((line) => line.event === "input_refused")).toEqual([
      { event: "input_refused", fields: { capability: "create_audit_entry", correlation_id: META.correlation_id, refused_paths: "denied_reason", issue_count: 2 } },
    ]);
    expect(JSON.stringify(logs)).not.toContain(canary);
  });

  it("appends a row naming the app its writer is bound to", async () => {
    const { registry, db, invoke } = harness();
    const create = capability(registry, "create_audit_entry");

    await expect(invoke(create, envelope("notes", "aud_notes_01"), context(), META)).resolves.toMatchObject({
      outcome: "inserted",
      id: "aud_notes_01",
    });
    expect(db.auditLog).toEqual([{ id: "aud_notes_01", app: "notes", action: "notes.write_note" }]);
  });

  it("refuses a row naming another app, 403, and audits the denial", async () => {
    const { registry, db, invoke, rows } = harness();
    const create = capability(registry, "create_audit_entry");

    await expect(invoke(create, envelope("desk", "aud_desk_01"), context(), META)).rejects.toMatchObject({
      code: "forbidden",
      reason: "business_rule",
    });
    expect(db.auditLog).toEqual([]);
    // A handler's refusal is the pipeline's error row, its code the one returned (AUD-08).
    expect(rows.find((row) => row.action === "kernel.create_audit_entry")).toMatchObject({
      result: "error",
      error_code: "forbidden",
    });
  });

  it("refuses an unbound service, 403, whatever app it names", async () => {
    const { registry, db, invoke } = harness();
    const create = capability(registry, "create_audit_entry");
    const unbound = context({
      principal: { sub: "svc_unbound", type: "service" },
      acting_for: { sub: "svc_unbound", type: "service" },
    });

    await expect(invoke(create, envelope("notes", "aud_notes_02"), unbound, META)).rejects.toMatchObject({
      code: "forbidden",
      reason: "business_rule",
    });
    expect(db.auditLog).toEqual([]);
  });

  it("accepts every row the package's ingest schema admits: a hyphenated domain and a 256-character id", async () => {
    const { registry, db, invoke } = harness();
    const create = capability(registry, "create_audit_entry");
    const row = {
      ...envelope("notes", "aud_notes_03"),
      action: "desk-booking.book_room",
      resource: { type: "desk-booking.room", id: "r".repeat(256) },
      reason: "x".repeat(1024),
      extra: { "desk-booking.room_ref": "floor-2/r:14", "desk-booking.leak": "redacted:jwt", "desk-booking.seats": 4 },
    };

    await expect(invoke(create, row, context(), META)).resolves.toMatchObject({ outcome: "inserted" });
    expect(db.auditLog).toEqual([{ id: "aud_notes_03", app: "notes", action: "desk-booking.book_room" }]);
  });

  it("refuses a row the package's ingest schema refuses: nested extra, a seventeenth key, a non-identifier extra key or value, a free-form external", async () => {
    const { registry, db, invoke } = harness();
    const create = capability(registry, "create_audit_entry");
    const keys = Object.fromEntries(Array.from({ length: 17 }, (_, n) => [`notes.k_${String(n)}`, n]));
    const refused = [
      { extra: { "notes.body": { text: "copied content" } } },
      { extra: keys },
      { extra: { "notes.reason": "two words" } },
      { extra: { "notes.Body": "x" } },
      { extra: { "notes.leak": "redacted:not_a_shape" } },
      // A JWT-shaped value, assembled so no token sits in the source.
      { extra: { "notes.token": [b64url('{"alg":"EdDSA"}'), b64url('{"sub":"x"}'), "c2lnbmF0dXJl"].join(".") } },
      { extra: { "billing.seat": "s1" } },
      { external: { body: "copied content" } },
    ];
    for (const [n, fields] of refused.entries()) {
      const row = { ...envelope("notes", `aud_notes_1${String(n)}`), ...fields };
      await expect(invoke(create, row, context(), META)).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(db.auditLog).toEqual([]);
  });
});

// The bug: a row the kernel can never accept had no exit from the app's
// quarantine backlog; settling one must leave this kernel record first.
describe("settle_audit_quarantine records an app's settled row in the kernel's log", () => {
  const SETTLER = context({ scopes: [KERNEL_SCOPES.AUDIT_SETTLE] });
  const settlement = (app: string) => ({
    app,
    id: "aud_notes_q1",
    action: "notes.write_note",
    correlation_id: "cor_app_q1",
    staged_at: "2026-10-20T11:59:00.000Z",
    status: 422,
    reason: "as-zbha",
  });

  it("writes one token-bearing row naming the row's id, action, correlation id, staging time and status, and appends nothing else", async () => {
    const { registry, db, invoke, rows } = harness();
    const settle = capability(registry, "settle_audit_quarantine");
    expect(settle.rest).toMatchObject({ method: "POST", path: "/v1/audit/settlements" });

    await expect(invoke(settle, settlement("notes"), SETTLER, META)).resolves.toEqual({
      outcome: "settled",
      id: "aud_notes_q1",
      correlation_id: META.correlation_id,
    });
    expect(db.auditLog).toEqual([]);
    expect(rows.filter((row) => row.action === "kernel.settle_audit_quarantine")).toEqual([
      expect.objectContaining({
        result: "success",
        principal: { sub: SERVICE, type: "service", jti: "tok_admin_01" },
        resource: { type: "kernel.audit_log", id: "aud_notes_q1" },
        extra: {
          "kernel.settled_app": "notes",
          "kernel.row_app": "notes",
          "kernel.row_action": "notes.write_note",
          "kernel.row_correlation_id": "cor_app_q1",
          "kernel.row_staged_at": "2026-10-20T11:59:00.000Z",
          "kernel.refusal_status": 422,
          "kernel.settle_reason": "as-zbha",
        },
      }),
    ]);
  });

  it("records an action or correlation id it cannot hold as null rather than refuse the settlement", async () => {
    const { registry, invoke, rows } = harness();
    const settle = capability(registry, "settle_audit_quarantine");
    await invoke(settle, { ...settlement("notes"), action: "not an action", correlation_id: "" }, SETTLER, META);
    expect(rows.find((row) => row.action === "kernel.settle_audit_quarantine")?.extra).toMatchObject({
      "kernel.row_action": null,
      "kernel.row_correlation_id": null,
    });
  });

  // The bug: a refused envelope with no app, or another app's name, drew a 422 or 403 and could never settle.
  it("records the settlement under the caller's own binding, holding the row's app as it came or null", async () => {
    const { registry, invoke, rows } = harness();
    const settle = capability(registry, "settle_audit_quarantine");
    await invoke(settle, settlement(""), SETTLER, META);
    await invoke(settle, { ...settlement("desk"), id: "aud_notes_q2" }, SETTLER, { ...META, correlation_id: "cor_admin_02" });
    expect(rows.filter((row) => row.action === "kernel.settle_audit_quarantine").map((row) => row.extra)).toEqual([
      expect.objectContaining({ "kernel.settled_app": "notes", "kernel.row_app": null }),
      expect.objectContaining({ "kernel.settled_app": "notes", "kernel.row_app": "desk" }),
    ]);
  });

  it("refuses a service bound to no app, 403, and a person, 404", async () => {
    const { registry, invoke } = harness();
    const settle = capability(registry, "settle_audit_quarantine");
    const unbound = context({ principal: { sub: "svc_unbound", type: "service" }, acting_for: { sub: "svc_unbound", type: "service" }, scopes: [KERNEL_SCOPES.AUDIT_SETTLE] });
    await expect(invoke(settle, settlement("notes"), unbound, META)).rejects.toMatchObject({ code: "forbidden", reason: "business_rule" });
    const person = context({ principal: { sub: PERSON, type: "user" }, acting_for: { sub: PERSON, type: "user" }, scopes: [KERNEL_SCOPES.AUDIT_SETTLE] });
    await expect(invoke(settle, settlement("notes"), person, META)).rejects.toMatchObject({ code: "not_found" });
  });

  // The bug: a repeat wrote a second record, and a settle run of more than 120 rows stopped at the rate limit.
  it("replays the first record for a repeat under the same idempotency key, and has no per-principal rate limit", async () => {
    const { registry, invoke, rows } = harness();
    const settle = capability(registry, "settle_audit_quarantine");
    expect(settle.idempotency).toBe("key");
    expect(settle.side_effects).toEqual(["write"]);
    expect(settle.rate_limit).toMatchObject({ none: true });
    const keyed = { ...META, idempotency_key: "aud_notes_q1" };
    const first = await invoke(settle, settlement("notes"), SETTLER, keyed);
    const again = await invoke(settle, settlement("notes"), SETTLER, { ...keyed, correlation_id: "cor_admin_02", request_id: "req_admin_02" });
    expect(again).toEqual(first);
    // The replay writes its own row of the call, which carries no settlement: one record, the first, names it.
    expect(rows.filter((row) => row.action === "kernel.settle_audit_quarantine" && row.extra?.["kernel.settle_reason"] !== undefined)).toHaveLength(1);
    expect(again).toMatchObject({ correlation_id: META.correlation_id });
  });

  it("refuses a caller holding only kernel:audit.write, and a reason that is not a reference", async () => {
    const { registry, invoke } = harness();
    const settle = capability(registry, "settle_audit_quarantine");
    await expect(invoke(settle, settlement("notes"), context({ scopes: [KERNEL_SCOPES.AUDIT_WRITE] }), META)).rejects.toMatchObject({ code: "forbidden" });
    await expect(invoke(settle, { ...settlement("notes"), reason: "two words" }, SETTLER, META)).rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("grant_role", () => {
  it("answers 200 on rest and already_granted when the grant is held", async () => {
    const { registry, db, invoke } = harness();
    const grant = capability(registry, "grant_role");
    // A create shaped POST whose resource id comes from the output reads as 201 unless the status is fixed (API-07).
    expect(grant.rest).toEqual({ method: "POST", path: "/v1/grants", success: 200 });

    const input = { user_subject: PERSON, app: "notes", role: "notes.user" };
    await expect(invoke(grant, input, PERSON_CONTEXT, META)).resolves.toMatchObject({
      outcome: "granted",
      grant_id: `${PERSON}:app_notes:role_notes_user`,
      role: "notes.user",
      default_scopes: ["notes:read"],
    });
    await expect(invoke(grant, input, PERSON_CONTEXT, META)).resolves.toMatchObject({
      outcome: "already_granted",
      grant_id: `${PERSON}:app_notes:role_notes_user`,
    });
    expect(db.grants.size).toBe(1);
  });
});

describe("report_budget_spend holds the report's app to the writer's binding", () => {
  const report = (app: string) => ({
    app,
    capability: "notes.write_note",
    principal_sub: PERSON,
    window_day: "2026-10-20",
    currency: "USD",
    amount: "1.50",
  });
  const drain = (sub = SERVICE) =>
    context({
      scopes: [...KERNEL_SCOPES_FOR_ADMIN, KERNEL_SCOPES.SPEND_WRITE],
      principal: { sub, type: "service" },
      acting_for: { sub, type: "service" },
    });

  it("records a report naming the app its writer is bound to", async () => {
    const { registry, db, invoke } = harness();
    await expect(
      invoke(capability(registry, "report_budget_spend"), { report: report("notes") }, drain(), META),
    ).resolves.toEqual({ outcome: "recorded" });
    expect(db.spendReports).toEqual([{ app: "notes", capability: "notes.write_note", amount: "1.50" }]);
  });

  // The bug: a runtime's drain holds a service token with no app claim, so a report had to name its app; naming none is the writer's own.
  it("records a report naming no app as its writer's bound app", async () => {
    const { registry, db, invoke } = harness();
    const { app: _named, ...unnamed } = report("notes");
    await expect(
      invoke(capability(registry, "report_budget_spend"), { report: unnamed }, drain(), META),
    ).resolves.toEqual({ outcome: "recorded" });
    expect(db.spendReports).toEqual([{ app: "notes", capability: "notes.write_note", amount: "1.50" }]);
  });

  // The bug: an app whose kernel parts listed only kernel:audit.write had every spend report refused, so its spend never reached the kernel.
  it("records the spend of an app whose kernel parts list only kernel:audit.write, under the grant the kernel commits for it", async () => {
    const { registry, db, invoke } = harness();
    const notes = { name: "notes", kind: "app" as const, label: "Notes", local: { port: 3002 }, production: { origin: "https://notes.acme.example", deploy: true } };
    const [grant] = declaredKernelApps([notes], () => ({ scopes: ["notes:read"], roles: [{ name: "notes.member", label: "notes access" }], machineScopes: ["kernel:audit.write"] }), { environment: "local" }).machineGrants;
    const service = context({
      scopes: [...(grant?.scopes ?? [])],
      principal: { sub: SERVICE, type: "service" },
      acting_for: { sub: SERVICE, type: "service" },
    });
    const { app: _named, ...unnamed } = report("notes");
    await expect(invoke(capability(registry, "report_budget_spend"), { report: unnamed }, service, META)).resolves.toEqual({ outcome: "recorded" });
    expect(db.spendReports).toEqual([{ app: "notes", capability: "notes.write_note", amount: "1.50" }]);
  });

  it("refuses another app's name, 403, and records nothing", async () => {
    const { registry, db, invoke, rows } = harness();
    await expect(
      invoke(capability(registry, "report_budget_spend"), { report: report("desk") }, drain(), META),
    ).rejects.toMatchObject({ code: "forbidden", reason: "business_rule" });
    expect(db.spendReports).toEqual([]);
    expect(rows.find((row) => row.action === "kernel.report_budget_spend")).toMatchObject({
      result: "error",
      error_code: "forbidden",
    });
  });

  it("refuses an unbound service, 403, whatever app it names", async () => {
    const { registry, db, invoke } = harness();
    await expect(
      invoke(capability(registry, "report_budget_spend"), { report: report("notes") }, drain("svc_unbound"), META),
    ).rejects.toMatchObject({ code: "forbidden", reason: "business_rule" });
    expect(db.spendReports).toEqual([]);
  });
});
