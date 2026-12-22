/**
 * Display enrollment and the display session (RFC 8628, `IDN-11` for displays),
 * through the kernel's real device and token surfaces over in-memory stores:
 *
 * - the device route answers a device code and an 8-character Crockford
 *   base32 user code valid ten minutes, both hashed at rest;
 * - the token route answers `authorization_pending`, `slow_down` under five
 *   seconds, `expired_token` after ten minutes and tokens once an
 *   administrator's `enroll_display` has bound the code, once;
 * - both routes spend a per-source and a total window and log the refusal;
 * - an access token is `principal_type: service`, lives at most 300 seconds and
 *   carries only the read scopes its roles reach;
 * - refresh rotates on every redemption, a replay ends the family, and 30 days
 *   without a redemption expires it;
 * - suspend ends the family and refuses the next mint, resume restores
 *   enrollment through a fresh code bound to the same display, and revoke is
 *   terminal;
 */

import { Hono } from "hono";
import { jwtVerify } from "jose";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { captureLogger } from "@yourfriendaaron/capability/testing";
import type { CaptureLogger } from "@yourfriendaaron/capability/testing";
import type { KernelAppDefinition } from "../src/identity/app-definition.js";
import type { DisplayCodeRow, DisplayRefreshTokenRow, DisplayRoleRow, DisplayRow, DisplayStore } from "../src/db/identity/displays.js";
import type { ClientRow, ServicePrincipalRow } from "../src/db/identity/protocol.js";
import { KERNEL_LOG_EVENTS } from "../src/log-events.js";
import { normalizeUserCode, userCodeDigest } from "../src/protocol/device.js";
import type { TokenRequest } from "../src/protocol/token.js";
import { constantTimeHexEqual, hashClientSecret, sha256Hex } from "../src/protocol/oauth.js";
import { mountDeviceSurface } from "../src/surfaces/protocol-device.js";
import { mountTokenSurface } from "../src/surfaces/protocol-token.js";
import type { ProtocolSurfaceDeps } from "../src/surfaces/protocol-surface.js";
import {
  enrollDisplay,
  grantDisplayRole,
  renameDisplay,
  resumeDisplay,
  revokeDisplay,
  revokeDisplayRole,
  suspendDisplay,
} from "../src/domain/displays.js";
import { kernelIdentity, resetKernelIdentity } from "../src/identity/policy.js";
import { APP_AUDIENCE, ISSUER, configureFixtureIdentity } from "./identity-fixture.js";
import { fixtureSigningKey, memoryStores } from "./client-metadata-fixture.js";

const PERSON = "usr_01DISPLAYADMIN";
const SECRET = "fixture-secret";
const CLIENT_ID = "app_01DISPLAYNOTES";
const DISPLAY_APP: KernelAppDefinition = {
  name: "notes",
  label: "Notes",
  scopes: ["notes:read", "notes:write", "notes:owner", "notes:shared"],
  humanOnlyScopes: ["notes:owner"],
  ordinaryCeiling: ["notes:read", "notes:write"],
  roles: [{ name: "notes.user", label: "notes access" }],
  capabilities: [
    { name: "list_notes", title: "List notes", action: "notes.list_notes", requiredScope: "notes:read", sideEffects: ["read"] },
    { name: "write_note", title: "Write a note", action: "notes.write_note", requiredScope: "notes:write", sideEffects: ["write"] },
    { name: "read_shared_note", title: "Read a shared note", action: "notes.read_shared_note", requiredScope: "notes:shared", sideEffects: ["read"] },
    { name: "write_shared_note", title: "Write a shared note", action: "notes.write_shared_note", requiredScope: "notes:shared", sideEffects: ["write"] },
  ],
};

/** The notes app's committed registry snapshot (`CAP-14`), as `serialize()` emits it. */
const NOTES_SNAPSHOT = [
  { name: "list_notes", required_scope: "notes:read", side_effects: ["read"] },
  { name: "write_note", required_scope: "notes:write", side_effects: ["write"] },
  { name: "read_shared_note", required_scope: "notes:shared", side_effects: ["read"] },
  { name: "write_shared_note", required_scope: "notes:shared", side_effects: ["write"] },
];

const ROLE = { id: "rol_01DISPLAYVIEWER", name: "notes.viewer", defaultScopes: ["notes:read", "notes:write", "notes:shared", "notes:owner"] };
const WRITE_ROLE = { id: "rol_01DISPLAYWRITER", name: "notes.writer", defaultScopes: ["notes:write", "notes:shared"] };
/** The two roles as a display holds them. */
const ROLE_GRANT = { roleName: ROLE.name, defaultScopes: ROLE.defaultScopes };
const WRITE_ROLE_GRANT = { roleName: WRITE_ROLE.name, defaultScopes: WRITE_ROLE.defaultScopes };

const CLIENT: ClientRow = {
  id: CLIENT_ID,
  name: "notes",
  audience: APP_AUDIENCE,
  redirectUris: ["https://app.fixture.test/callback"],
  isAgentClient: false,
  clientSecretHash: hashClientSecret(SECRET),
  clientSecretMac: undefined,
};

const PRINCIPAL: ServicePrincipalRow = {
  id: "svc_01DISPLAYWORKER",
  name: "worker",
  scopes: ["notes:read"],
  clientSecretHash: hashClientSecret(SECRET),
  clientSecretMac: undefined,
  revokedAt: undefined,
};

/** The display store, in memory, with the same conditional writes the SQL store makes. */
class MemoryDisplayStore implements DisplayStore {
  readonly displays = new Map<string, DisplayRow>();
  readonly roles = new Map<string, DisplayRoleRow>();
  readonly codes = new Map<string, DisplayCodeRow>();
  readonly refresh = new Map<string, DisplayRefreshTokenRow>();
  readonly revokedFamilies = new Map<string, string>();

  private roleRows = new Map<string, { id: string; appId: string; name: string; defaultScopes: string[] }>();

  setRoles(rows: { id: string; name: string; defaultScopes: string[] }[]): void {
    this.roleRows = new Map(
      rows.map((row) => [`${DISPLAY_APP.name}:${row.name}`, { ...row, appId: CLIENT_ID }]),
    );
  }

  async insertDisplay(input: { id: string; name: string; appId: string; createdBy: string; createdAt: Date }): Promise<DisplayRow> {
    const row: DisplayRow = {
      ...input,
      appName: "notes",
      audience: APP_AUDIENCE,
      suspendedAt: undefined,
      revokedAt: undefined,
    };
    this.displays.set(row.id, row);
    return row;
  }

  async findDisplay(id: string): Promise<DisplayRow | undefined> {
    return this.displays.get(id);
  }

  async listDisplays(): Promise<DisplayRow[]> {
    return [...this.displays.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }

  async renameDisplay(id: string, name: string): Promise<boolean> {
    const row = this.displays.get(id);
    if (row === undefined || row.revokedAt !== undefined) return false;
    row.name = name;
    return true;
  }

  async suspendDisplay(id: string, now: Date): Promise<boolean> {
    const row = this.displays.get(id);
    if (row === undefined || row.suspendedAt !== undefined || row.revokedAt !== undefined) return false;
    row.suspendedAt = now;
    return true;
  }

  async resumeDisplay(id: string): Promise<boolean> {
    const row = this.displays.get(id);
    if (row === undefined || row.suspendedAt === undefined || row.revokedAt !== undefined) return false;
    row.suspendedAt = undefined;
    return true;
  }

  async revokeDisplay(id: string, now: Date): Promise<boolean> {
    const row = this.displays.get(id);
    if (row === undefined || row.revokedAt !== undefined) return false;
    row.revokedAt = now;
    return true;
  }

  async insertRoleGrant(input: { displayId: string; appId: string; roleId: string; grantedBy: string; grantedAt: Date }): Promise<{ inserted: boolean }> {
    const key = `${input.displayId}:${input.appId}:${input.roleId}`;
    if (this.roles.has(key)) return { inserted: false };
    const role = [...this.roleRows.values()].find((candidate) => candidate.id === input.roleId);
    if (role === undefined) throw new Error("no such role");
    this.roles.set(key, {
      displayId: input.displayId,
      appId: input.appId,
      roleId: input.roleId,
      roleName: role.name,
      defaultScopes: [...role.defaultScopes],
      grantedBy: input.grantedBy,
      grantedAt: input.grantedAt,
    });
    return { inserted: true };
  }

  async deleteRoleGrant(input: { displayId: string; appId: string; roleId: string }): Promise<boolean> {
    return this.roles.delete(`${input.displayId}:${input.appId}:${input.roleId}`);
  }

  async listRoles(displayId: string): Promise<DisplayRoleRow[]> {
    return [...this.roles.values()]
      .filter((row) => row.displayId === displayId)
      .sort((left, right) => left.roleName.localeCompare(right.roleName));
  }

  async findRole(appName: string, roleName: string) {
    return this.roleRows.get(`${appName}:${roleName}`);
  }

  async insertCode(code: Omit<DisplayCodeRow, "lastPolledAt" | "boundDisplayId" | "consumedAt">): Promise<void> {
    this.codes.set(code.id, { ...code, lastPolledAt: undefined, boundDisplayId: undefined, consumedAt: undefined });
  }

  async findCodeByDeviceHash(deviceCodeHash: string): Promise<DisplayCodeRow | undefined> {
    return [...this.codes.values()].find((row) => row.deviceCodeHash === deviceCodeHash);
  }

  async findPendingCodeByUserHash(userCodeHash: string): Promise<DisplayCodeRow | undefined> {
    return [...this.codes.values()].find(
      (row) =>
        row.boundDisplayId === undefined &&
        row.consumedAt === undefined &&
        constantTimeHexEqual(row.userCodeHash, userCodeHash),
    );
  }

  async bindCode(id: string, displayId: string, now: Date): Promise<boolean> {
    const row = this.codes.get(id);
    if (row === undefined || row.boundDisplayId !== undefined || row.consumedAt !== undefined) return false;
    if (row.expiresAt.getTime() <= now.getTime()) return false;
    row.boundDisplayId = displayId;
    return true;
  }

  async markCodePolled(id: string, now: Date): Promise<void> {
    const row = this.codes.get(id);
    if (row !== undefined) row.lastPolledAt = now;
  }

  async consumeCode(id: string, now: Date): Promise<boolean> {
    const row = this.codes.get(id);
    if (row === undefined || row.consumedAt !== undefined || row.boundDisplayId === undefined) return false;
    row.consumedAt = now;
    return true;
  }

  async insertRefresh(token: Omit<DisplayRefreshTokenRow, "lastRedeemedAt" | "retiredAt" | "revokedAt" | "revokedReason">): Promise<boolean> {
    if (this.revokedFamilies.has(token.familyId)) return false;
    if ([...this.refresh.values()].some((row) => row.familyId === token.familyId && row.revokedAt !== undefined)) return false;
    this.refresh.set(token.id, { ...token, lastRedeemedAt: undefined, retiredAt: undefined, revokedAt: undefined, revokedReason: undefined });
    return true;
  }

  async findRefreshByHash(tokenHash: string): Promise<DisplayRefreshTokenRow | undefined> {
    return [...this.refresh.values()].find((row) => row.tokenHash === tokenHash);
  }

  async retireRefresh(id: string, now: Date): Promise<boolean> {
    const row = this.refresh.get(id);
    if (row === undefined || row.retiredAt !== undefined || row.revokedAt !== undefined) return false;
    row.retiredAt = now;
    row.lastRedeemedAt = row.lastRedeemedAt ?? now;
    return true;
  }

  async unretireRefresh(id: string): Promise<void> {
    const row = this.refresh.get(id);
    if (row !== undefined && row.revokedAt === undefined && !this.revokedFamilies.has(row.familyId)) {
      row.retiredAt = undefined;
    }
  }

  async revokeFamily(familyId: string, reason: string, now: Date): Promise<boolean> {
    const first = !this.revokedFamilies.has(familyId);
    if (first) this.revokedFamilies.set(familyId, reason);
    for (const row of this.refresh.values()) {
      if (row.familyId !== familyId) continue;
      row.revokedAt = row.revokedAt ?? now;
      row.revokedReason = row.revokedReason ?? reason;
    }
    return first;
  }

  async revokeDisplayFamilies(displayId: string, reason: string, now: Date): Promise<number> {
    for (const code of this.codes.values()) {
      if (code.boundDisplayId === displayId) code.consumedAt ??= now;
    }
    const families = new Set(
      [...this.refresh.values()].filter((row) => row.displayId === displayId && row.revokedAt === undefined).map((row) => row.familyId),
    );
    let recorded = 0;
    for (const family of families) {
      if (await this.revokeFamily(family, reason, now)) recorded += 1;
    }
    return recorded;
  }
}

let store: MemoryDisplayStore;
let signing: Awaited<ReturnType<typeof fixtureSigningKey>>;
let now: Date;
let log: CaptureLogger;
let app: Hono;
let deps: ProtocolSurfaceDeps;
let stores: ReturnType<typeof memoryStores>;

function formBody(fields: Record<string, string>): URLSearchParams {
  return new URLSearchParams(fields);
}

async function post(path: string, fields: Record<string, string>, forwarded?: string): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (forwarded !== undefined) headers["x-forwarded-for"] = forwarded;
  return app.request(path, { method: "POST", headers, body: formBody(fields) });
}

beforeEach(async () => {
  configureFixtureIdentity({
    apps: [DISPLAY_APP],
    displayAccessTokenLifetimeSeconds: 120,
    capabilitySnapshots: { notes: NOTES_SNAPSHOT },
  });
  store = new MemoryDisplayStore();
  store.setRoles([ROLE, WRITE_ROLE]);
  signing = await fixtureSigningKey();
  now = new Date("2026-10-20T12:00:00.000Z");
  log = captureLogger({ events: KERNEL_LOG_EVENTS });
  stores = memoryStores({
    clients: [CLIENT],
    principals: [PRINCIPAL],
    scopes: () => [],
    users: [{ subject: PERSON, email: "admin@fixture.test" }],
  });
  const limiter = {
    take: async () => ({ allowed: true }),
  };
  deps = {
    signingKeys: { jwks: async () => ({ keys: [] }) },
    authorize: { ...stores },
    token: {
      ...stores,
      displays: store,
      activeSigningKey: async () => signing.material,
      clientSecrets: { check: async () => true },
      issuer: ISSUER,
      now: () => now,
    },
    stateSecret: Buffer.alloc(32, 7),
    authorizeLimit: { limiter, trustedProxyHops: 1 },
    logger: log,
    now: () => now,
  };
  app = new Hono();
  mountDeviceSurface(app, deps);
  mountTokenSurface(app, deps);
});

afterEach(() => {
  resetKernelIdentity();
});

async function authorizeDevice(): Promise<{ device_code: string; user_code: string; [key: string]: unknown }> {
  const response = await post("/device_authorization", { client_id: CLIENT_ID });
  expect(response.status).toBe(200);
  return (await response.json()) as { device_code: string; user_code: string; [key: string]: unknown };
}

async function poll(deviceCode: string): Promise<Response> {
  return post("/token", {
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    client_id: CLIENT_ID,
    client_secret: SECRET,
    device_code: deviceCode,
  });
}

async function enroll(userCode: string, name = "Lobby", displayId?: string): Promise<DisplayRow> {
  const digest = userCodeDigest(userCode);
  if (digest === undefined) throw new Error("the test supplied an invalid user code");
  return enrollDisplay(store, {
    userCodeHash: digest,
    ...(displayId === undefined ? { name } : { displayId }),
    createdBy: PERSON,
    now,
  });
}

async function tokens(deviceCode: string): Promise<{ access_token: string; refresh_token: string; expires_in: number; scope: string }> {
  const response = await poll(deviceCode);
  expect(response.status).toBe(200);
  return (await response.json()) as { access_token: string; refresh_token: string; expires_in: number; scope: string };
}

async function refresh(token: string): Promise<Response> {
  return post("/token", {
    grant_type: "refresh_token",
    client_id: CLIENT_ID,
    client_secret: SECRET,
    refresh_token: token,
  });
}

describe("the device authorization route", () => {
  it("answers an RFC 8628 pair whose codes are hashed at rest", async () => {
    const response = await authorizeDevice();
    expect(response.user_code).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/);
    expect(response.device_code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(response.expires_in).toBe(600);
    expect(response.interval).toBe(5);
    expect(response.verification_uri).toBe(`${ISSUER}/admin/displays`);
    expect(response.verification_uri_complete).toBe(`${ISSUER}/admin/displays?user_code=${response.user_code}`);
    expect(normalizeUserCode(response.user_code)).toBe(response.user_code);

    const rows = [...store.codes.values()];
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.deviceCodeHash).toBe(sha256Hex(response.device_code));
    expect(row.userCodeHash).toBe(sha256Hex(response.user_code));
    expect(row.deviceCodeHash).not.toContain(response.device_code);
    expect(row.userCodeHash).not.toContain(response.user_code);
    expect(row.boundDisplayId).toBeUndefined();

    // The user code is single use: binding it once is the whole grant.
    const display = await enroll(response.user_code);
    expect(display.id).toMatch(/^dsp_[0-9A-HJKMNP-TV-Z]{26}$/);
    await expect(enroll(response.user_code)).rejects.toThrow();
  });

  it("refuses a client that is not a registered ordinary app", async () => {
    const response = await post("/device_authorization", { client_id: "app_unknown" });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: "invalid_client" });
  });

  it("refuses a public client at both device routes, so a client_id alone mints and polls nothing", async () => {
    const pair = await authorizeDevice();
    const publicClient: ClientRow = { ...CLIENT, clientSecretHash: undefined };
    const clients = Object.assign(Object.create(deps.token.clients) as typeof deps.token.clients, {
      findById: async (id: string) => (id === CLIENT_ID ? publicClient : undefined),
    });
    const { deviceAuthorization, exchangeDeviceCode } = await import("../src/protocol/device.js");
    const before = store.codes.size;
    await expect(
      deviceAuthorization({ ...deps.token, clients }, { clientId: CLIENT_ID, now }),
    ).rejects.toMatchObject({ code: "invalid_client" });
    expect(store.codes.size).toBe(before);

    const request: TokenRequest = {
      grantType: "urn:ietf:params:oauth:grant-type:device_code",
      clientId: CLIENT_ID,
      clientSecret: undefined,
      deviceCode: pair.device_code,
      code: undefined,
      codeVerifier: undefined,
      redirectUri: undefined,
      refreshToken: undefined,
      scope: undefined,
      resource: undefined,
      subjectToken: undefined,
      subjectTokenType: undefined,
      actSub: undefined,
    };
    await expect(exchangeDeviceCode(deps.token, request, publicClient, now)).rejects.toMatchObject({
      code: "invalid_client",
    });
  });
});

describe("the device-code grant", () => {
  it("answers pending, slow_down, tokens after enroll, then burns the code", async () => {
    const pair = await authorizeDevice();
    expect((await poll(pair.device_code)).status).toBe(400);
    expect(await (await poll(pair.device_code)).json()).toMatchObject({ error: "slow_down" });

    now = new Date(now.getTime() + 5000);
    expect(await (await poll(pair.device_code)).json()).toMatchObject({ error: "authorization_pending" });
    // A screen waiting at its code is answered, not refused: only slow_down logs.
    // The line names the check that refused, as the client's error_description does, so a refusal is diagnosable from the log.
    expect(log.events("kernel.protocol.refused").map((line) => [line.fields["reason"], line.fields["description"]])).toEqual([
      ["slow_down", "Poll no faster than every five seconds."],
    ]);

    const display = await enroll(pair.user_code);
    await grantDisplayRole(store, { displayId: display.id, roleName: ROLE.name, grantedBy: PERSON, now });

    now = new Date(now.getTime() + 5000);
    const issued = await tokens(pair.device_code);
    expect(issued.expires_in).toBe(120);
    expect(issued.scope).toBe("notes:read");

    const { payload } = await jwtVerify(issued.access_token, signing.publicKey, {
      issuer: ISSUER,
      audience: APP_AUDIENCE,
      currentDate: now,
    });
    expect(payload).toMatchObject({
      sub: display.id,
      principal_type: "service",
      scopes: ["notes:read"],
      roles: [ROLE.name],
    });
    expect(Number(payload["exp"]) - Number(payload["iat"])).toBe(120);

    // Single use: the device code is burned by the token answer.
    expect(await (await poll(pair.device_code)).json()).toMatchObject({ error: "invalid_grant" });
  });

  it("keeps an approved code redeemable when the mint fails", async () => {
    const pair = await authorizeDevice();
    const display = await enroll(pair.user_code);
    await grantDisplayRole(store, { displayId: display.id, roleName: ROLE.name, grantedBy: PERSON, now });
    const working = deps.token.activeSigningKey;
    deps.token.activeSigningKey = async () => {
      throw new Error("the key store is down");
    };
    expect(await (await poll(pair.device_code)).json()).toMatchObject({ error: "server_error" });
    expect(store.refresh.size).toBe(0);
    deps.token.activeSigningKey = working;
    now = new Date(now.getTime() + 5000);
    expect((await tokens(pair.device_code)).scope).toBe("notes:read");
  });

  it("keeps an approved code redeemable when the refresh row fails to write", async () => {
    const pair = await authorizeDevice();
    await enroll(pair.user_code);
    const insert = store.insertRefresh.bind(store);
    store.insertRefresh = async () => {
      throw new Error("the store is down");
    };
    expect(await (await poll(pair.device_code)).json()).toMatchObject({ error: "server_error" });
    store.insertRefresh = insert;
    now = new Date(now.getTime() + 5000);
    expect((await poll(pair.device_code)).status).toBe(200);
  });

  it("hands nothing to a poll that loses the code to another", async () => {
    const pair = await authorizeDevice();
    await enroll(pair.user_code);
    const consume = store.consumeCode.bind(store);
    store.consumeCode = async (id, at) => {
      await consume(id, at);
      return consume(id, at);
    };
    const lost = await poll(pair.device_code);
    expect(lost.status).toBe(400);
    expect(await lost.json()).toEqual({ error: "invalid_grant", error_description: "The device code has already been redeemed." });
    expect([...store.refresh.values()].filter((row) => row.revokedAt === undefined)).toEqual([]);
  });

  it("logs a failure behind /device_authorization once, with its class (OBS-06)", async () => {
    store.insertCode = async () => {
      throw new TypeError(`no row for ${CLIENT_ID}`);
    };
    const response = await post("/device_authorization", { client_id: CLIENT_ID });
    expect(await response.json()).toMatchObject({ error: "server_error" });
    expect(log.events("surface_error").map((line) => line.fields)).toEqual([
      expect.objectContaining({ surface: "protocol", status: 500, error_name: "TypeError", error_message: "no row for [REDACTED]" }),
    ]);
    expect(log.events("kernel.protocol.refused")).toHaveLength(1);
  });

  it("answers expired_token after ten minutes", async () => {
    const pair = await authorizeDevice();
    now = new Date(now.getTime() + 600_001);
    expect(await (await poll(pair.device_code)).json()).toMatchObject({ error: "expired_token" });
  });

  it("carries only the read scopes its roles reach, never a write or a shared scope", async () => {
    const pair = await authorizeDevice();
    const display = await enroll(pair.user_code);
    await grantDisplayRole(store, { displayId: display.id, roleName: ROLE.name, grantedBy: PERSON, now });
    await grantDisplayRole(store, { displayId: display.id, roleName: WRITE_ROLE.name, grantedBy: PERSON, now });
    now = new Date(now.getTime() + 5000);
    const issued = await tokens(pair.device_code);
    expect(issued.scope.split(" ").sort()).toEqual(["notes:read"]);
  });
});

describe("the display refresh family", () => {
  it("rotates on every redemption and a replay ends the family", async () => {
    const pair = await authorizeDevice();
    const display = await enroll(pair.user_code);
    await grantDisplayRole(store, { displayId: display.id, roleName: ROLE.name, grantedBy: PERSON, now });
    now = new Date(now.getTime() + 5000);
    const first = await tokens(pair.device_code);

    now = new Date(now.getTime() + 5000);
    const rotated = await refresh(first.refresh_token);
    expect(rotated.status).toBe(200);
    const second = (await rotated.json()) as { refresh_token: string; access_token: string };
    expect(second.refresh_token).not.toBe(first.refresh_token);

    // The retired token is a replay: the whole family ends, including the rotation.
    expect(await (await refresh(first.refresh_token)).json()).toMatchObject({ error: "invalid_grant" });
    expect(await (await refresh(second.refresh_token)).json()).toMatchObject({ error: "invalid_grant" });
  });

  it("expires after 30 days without a redemption, measured from the last rotation", async () => {
    const day = 24 * 60 * 60 * 1000;
    const pair = await authorizeDevice();
    const display = await enroll(pair.user_code);
    await grantDisplayRole(store, { displayId: display.id, roleName: ROLE.name, grantedBy: PERSON, now });
    now = new Date(now.getTime() + 5000);
    const issued = await tokens(pair.device_code);

    // A redemption at day 29 rotates the family and moves its idle bound out.
    now = new Date(now.getTime() + 29 * day);
    const rotated = await refresh(issued.refresh_token);
    expect(rotated.status).toBe(200);
    const second = (await rotated.json()) as { refresh_token: string };

    // Day 40 is 11 days after that redemption: the rotated token still redeems.
    now = new Date(now.getTime() + 11 * day);
    const again = await refresh(second.refresh_token);
    expect(again.status).toBe(200);
    const third = (await again.json()) as { refresh_token: string };

    // 30 days after the last redemption the family is idle past its bound.
    now = new Date(now.getTime() + 30 * day + 1000);
    expect(await (await refresh(third.refresh_token)).json()).toMatchObject({ error: "invalid_grant" });
  });
});

describe("suspend, resume and revoke", () => {
  it("suspends the next mint and the family, resumes enrollment, and revokes terminally", async () => {
    const pair = await authorizeDevice();
    const display = await enroll(pair.user_code);
    await grantDisplayRole(store, { displayId: display.id, roleName: ROLE.name, grantedBy: PERSON, now });
    now = new Date(now.getTime() + 5000);
    const issued = await tokens(pair.device_code);

    const suspended = await suspendDisplay(store, { displayId: display.id, now });
    expect(suspended.outcome).toBe("suspended");
    expect(suspended.familiesRevoked).toBe(1);
    now = new Date(now.getTime() + 5000);
    expect(await (await refresh(issued.refresh_token)).json()).toMatchObject({ error: "invalid_grant" });

    // A suspended display refuses a fresh code bound to it, naming why.
    const blockedPair = await authorizeDevice();
    await expect(enroll(blockedPair.user_code, "Lobby", display.id)).rejects.toMatchObject({
      code: "conflict",
      detail: expect.stringContaining("suspended"),
    });

    // Resume restores minting for the same display: a fresh code binds to its
    // id, so its name and roles are the ones the token carries.
    expect((await resumeDisplay(store, { displayId: display.id })).outcome).toBe("resumed");
    const resumedPair = await authorizeDevice();
    const resumed = await enroll(resumedPair.user_code, "Lobby", display.id);
    expect(resumed).toMatchObject({ id: display.id, name: display.name });
    expect((await store.listRoles(display.id)).map((role) => role.roleName)).toEqual([ROLE.name]);
    now = new Date(now.getTime() + 5000);
    const resumedTokens = await tokens(resumedPair.device_code);
    const { payload } = await jwtVerify(resumedTokens.access_token, signing.publicKey, {
      issuer: ISSUER,
      audience: APP_AUDIENCE,
      currentDate: now,
    });
    expect(payload).toMatchObject({ sub: display.id, scopes: ["notes:read"] });

    const revoked = await revokeDisplay(store, { displayId: display.id, now });
    expect(revoked.outcome).toBe("revoked");
    await expect(resumeDisplay(store, { displayId: display.id })).rejects.toThrow();
  });

  it("ends the old family when a fresh code binds the same display", async () => {
    const pair = await authorizeDevice();
    const display = await enroll(pair.user_code);
    await grantDisplayRole(store, { displayId: display.id, roleName: ROLE.name, grantedBy: PERSON, now });
    now = new Date(now.getTime() + 5000);
    const issued = await tokens(pair.device_code);

    // A replacement screen binds a fresh code to the same display.
    const nextPair = await authorizeDevice();
    const rebound = await enroll(nextPair.user_code, "Lobby", display.id);
    expect(rebound.id).toBe(display.id);

    // The old screen's next redemption fails; the new code carries the same sub.
    now = new Date(now.getTime() + 5000);
    expect(await (await refresh(issued.refresh_token)).json()).toMatchObject({ error: "invalid_grant" });
    const reboundTokens = await tokens(nextPair.device_code);
    const { payload } = await jwtVerify(reboundTokens.access_token, signing.publicKey, {
      issuer: ISSUER,
      audience: APP_AUDIENCE,
      currentDate: now,
    });
    expect(payload).toMatchObject({ sub: display.id, scopes: ["notes:read"] });
  });

  it("lets no earlier bound code found a second session when a fresh code binds the same display (JWT-17)", async () => {
    const first = await authorizeDevice();
    const display = await enroll(first.user_code);
    await grantDisplayRole(store, { displayId: display.id, roleName: ROLE.name, grantedBy: PERSON, now });
    // The first screen has not polled since it was approved; its replacement binds and signs in.
    const second = await authorizeDevice();
    await enroll(second.user_code, "Lobby", display.id);
    now = new Date(now.getTime() + 5000);
    await tokens(second.device_code);
    expect((await poll(first.device_code)).status).toBe(400);
  });

  it("lets no code bound before a suspend mint once the display is resumed", async () => {
    const pair = await authorizeDevice();
    const display = await enroll(pair.user_code);
    await grantDisplayRole(store, { displayId: display.id, roleName: ROLE.name, grantedBy: PERSON, now });
    await suspendDisplay(store, { displayId: display.id, now });
    await resumeDisplay(store, { displayId: display.id });
    now = new Date(now.getTime() + 5000);
    expect((await poll(pair.device_code)).status).toBe(400);
  });

  it("renames, grants and revokes a role", async () => {
    const pair = await authorizeDevice();
    const display = await enroll(pair.user_code);
    expect((await renameDisplay(store, { displayId: display.id, name: "Reception" })).name).toBe("Reception");
    expect((await grantDisplayRole(store, { displayId: display.id, roleName: ROLE.name, grantedBy: PERSON, now })).outcome).toBe("granted");
    expect((await grantDisplayRole(store, { displayId: display.id, roleName: ROLE.name, grantedBy: PERSON, now })).outcome).toBe("already_granted");
    expect((await revokeDisplayRole(store, { displayId: display.id, roleName: ROLE.name })).outcome).toBe("revoked");
  });
});

describe("the two device windows", () => {
  function refusingLimiter() {
    const counts = new Map<string, number>();
    return {
      take: async ({ capability, principalSub }: { capability: string; principalSub: string; limit: string }) => {
        const key = `${capability}|${principalSub}`;
        const n = (counts.get(key) ?? 0) + 1;
        counts.set(key, n);
        const limit = 1;
        return n > limit ? { allowed: false, retry_after_seconds: 42 } : { allowed: true };
      },
    };
  }

  /** The real windows' limit per key, kept without time, so one key's count is its own. */
  function windowedLimiter() {
    const counts = new Map<string, number>();
    return {
      take: async ({ capability, principalSub, limit }: { capability: string; principalSub: string; limit: string }) => {
        const max = Number.parseInt(limit, 10);
        const key = `${capability}|${principalSub}`;
        const n = (counts.get(key) ?? 0) + 1;
        counts.set(key, n);
        return n > max ? { allowed: false, retry_after_seconds: 42 } : { allowed: true };
      },
    };
  }

  function useLimiter(limiter: ProtocolSurfaceDeps["authorizeLimit"]["limiter"]): void {
    deps = { ...deps, authorizeLimit: { limiter, trustedProxyHops: 1 } };
    app = new Hono();
    mountDeviceSurface(app, deps);
    mountTokenSurface(app, deps);
  }

  function pollFrom(address: string, deviceCode: string): Promise<Response> {
    return post(
      "/token",
      {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        client_id: CLIENT_ID,
        client_secret: SECRET,
        device_code: deviceCode,
      },
      address,
    );
  }

  async function spentAtAddress(poll: () => Promise<Response>, status = 400): Promise<Response> {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect((await poll()).status).toBe(status);
    }
    return poll();
  }

  it("refuses the second request from one source and logs the caller bound", async () => {
    deps = { ...deps, authorizeLimit: { limiter: refusingLimiter(), trustedProxyHops: 1 } };
    app = new Hono();
    mountDeviceSurface(app, deps);
    mountTokenSurface(app, deps);

    expect((await post("/device_authorization", { client_id: CLIENT_ID }, "203.0.113.9")).status).toBe(200);
    const refused = await post("/device_authorization", { client_id: CLIENT_ID }, "203.0.113.9");
    expect(refused.status).toBe(429);
    expect(refused.headers.get("Retry-After")).toBe("42");
    expect(await refused.json()).toMatchObject({ error: "temporarily_unavailable" });
    expect(log.expectEvent("device_route_throttled")).toMatchObject({
      fields: { route: "device_authorization", bound: "caller" },
    });
  });

  it("refuses the second source once the total window is spent", async () => {
    deps = { ...deps, authorizeLimit: { limiter: refusingLimiter(), trustedProxyHops: 1 } };
    app = new Hono();
    mountDeviceSurface(app, deps);
    mountTokenSurface(app, deps);

    expect((await post("/device_authorization", { client_id: CLIENT_ID }, "203.0.113.9")).status).toBe(200);
    const refused = await post("/device_authorization", { client_id: CLIENT_ID }, "198.51.100.7");
    expect(refused.status).toBe(429);
    expect(log.expectEvent("device_route_throttled")).toMatchObject({
      fields: { route: "device_authorization", bound: "total" },
    });
  });

  it("bounds the device-code grant at the token route too", async () => {
    deps = { ...deps, authorizeLimit: { limiter: refusingLimiter(), trustedProxyHops: 1 } };
    app = new Hono();
    mountDeviceSurface(app, deps);
    mountTokenSurface(app, deps);

    const first = await post(
      "/token",
      {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        client_id: CLIENT_ID,
        client_secret: SECRET,
        device_code: "not-a-code",
      },
      "203.0.113.9",
    );
    expect(first.status).toBe(400);
    const refused = await post(
      "/token",
      {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        client_id: CLIENT_ID,
        client_secret: SECRET,
        device_code: "not-a-code",
      },
      "203.0.113.9",
    );
    expect(refused.status).toBe(429);
    expect(log.expectEvent("device_route_throttled")).toMatchObject({
      fields: { route: "device_token", bound: "caller" },
    });
  });

  it("keeps a real code's own bucket for the app's authenticated backend, never for an unauthenticated caller", async () => {
    useLimiter(windowedLimiter());
    const pair = await authorizeDevice();

    // The app's client id is public at /device_authorization, but its secret is
    // not: a caller without it stays on the source-address window.
    const withoutSecret = () =>
      post(
        "/token",
        {
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          client_id: CLIENT_ID,
          device_code: pair.device_code,
        },
        "203.0.113.9",
      );
    const refused = await spentAtAddress(withoutSecret, 401);
    expect(refused.status).toBe(429);
    expect(log.expectEvent("device_route_throttled")).toMatchObject({
      fields: { route: "device_token", bound: "caller" },
    });

    // The backend's poll of the same code reaches its fresh per-code window,
    // and the code was not polled by the refused caller.
    const real = await poll(pair.device_code);
    expect(real.status).toBe(400);
    expect(await real.json()).toMatchObject({ error: "authorization_pending" });
  });

  it("bounds a caller whose authentication is refused before its client is read", async () => {
    useLimiter(windowedLimiter());
    const refused = await spentAtAddress(
      () =>
        Promise.resolve(
          app.request("/token", {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded", authorization: "Basic !!!", "x-forwarded-for": "203.0.113.9" },
            body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: "not-a-code" }).toString(),
          }),
        ),
      401,
    );
    expect(refused.status).toBe(429);
  });

  it("bounds a consumed code at the source address, not its own bucket", async () => {
    useLimiter(windowedLimiter());
    const pair = await authorizeDevice();
    await enroll(pair.user_code);
    now = new Date(now.getTime() + 5000);
    await tokens(pair.device_code);

    const refused = await spentAtAddress(() => pollFrom("198.51.100.7", pair.device_code));
    expect(refused.status).toBe(429);
    expect(log.expectEvent("device_route_throttled")).toMatchObject({
      fields: { route: "device_token", bound: "caller" },
    });
  });

  it("bounds an expired code and another client's code at the source address", async () => {
    useLimiter(windowedLimiter());
    const expired = await authorizeDevice();
    now = new Date(now.getTime() + 600_001);
    expect((await spentAtAddress(() => pollFrom("198.51.100.8", expired.device_code))).status).toBe(429);
    expect(log.expectEvent("device_route_throttled")).toMatchObject({
      fields: { route: "device_token", bound: "caller" },
    });

    const foreign = await authorizeDevice();
    const row = [...store.codes.values()].find(
      (code) => code.deviceCodeHash === sha256Hex(foreign.device_code),
    );
    if (row === undefined) throw new Error("the device code row is missing");
    row.clientId = "app_otherapp";
    expect((await spentAtAddress(() => pollFrom("198.51.100.9", foreign.device_code))).status).toBe(429);
  });
});

describe("the issuer's display lifetime", () => {
  it("defaults to 300 seconds and refuses a longer one or one that is no positive whole number", () => {
    configureFixtureIdentity({ apps: [DISPLAY_APP] });
    expect(kernelIdentity().displayAccessTokenLifetimeSeconds).toBe(300);
    expect(() =>
      configureFixtureIdentity({ apps: [DISPLAY_APP], displayAccessTokenLifetimeSeconds: 301 }),
    ).toThrow(/displayAccessTokenLifetimeSeconds/);
    for (const wrong of [0, -60, 59.5, Number.NaN]) {
      expect(() => configureFixtureIdentity({ apps: [DISPLAY_APP], displayAccessTokenLifetimeSeconds: wrong }), String(wrong)).toThrow(
        /displayAccessTokenLifetimeSeconds/,
      );
    }
    configureFixtureIdentity({ apps: [DISPLAY_APP], displayAccessTokenLifetimeSeconds: 30 });
    expect(kernelIdentity().displayAccessTokenLifetimeSeconds).toBe(30);
  });
});

describe("a display's read scopes against the registry", () => {
  it("refuses a capability list that omits a registry write sharing a scope", () => {
    const capabilities = (DISPLAY_APP.capabilities ?? []).filter(
      (capability) => capability.name !== "write_shared_note",
    );
    expect(() =>
      configureFixtureIdentity({
        apps: [{ ...DISPLAY_APP, capabilities }],
        capabilitySnapshots: { notes: NOTES_SNAPSHOT },
      }),
    ).toThrow(/write_shared_note/);
  });

  it("refuses a capability whose side effects differ from the registry", () => {
    const capabilities = (DISPLAY_APP.capabilities ?? []).map((capability) =>
      capability.name === "write_shared_note" ? { ...capability, sideEffects: ["read"] } : capability,
    );
    expect(() =>
      configureFixtureIdentity({
        apps: [{ ...DISPLAY_APP, capabilities }],
        capabilitySnapshots: { notes: NOTES_SNAPSHOT },
      }),
    ).toThrow(/side_effects/);
  });

  it("refuses a capability declared with another scope than the registry's", () => {
    // The registry's shared write, declared under the scope an ordinary write carries.
    const capabilities = (DISPLAY_APP.capabilities ?? []).map((capability) =>
      capability.name === "write_shared_note" ? { ...capability, requiredScope: "notes:write" } : capability,
    );
    expect(() =>
      configureFixtureIdentity({ apps: [{ ...DISPLAY_APP, capabilities }], capabilitySnapshots: { notes: NOTES_SNAPSHOT } }),
    ).toThrow(/"write_shared_note" has required_scope "notes:write", and the registry lists "notes:shared"/);
  });

  it("refuses a listed capability the registry does not name", () => {
    expect(() =>
      configureFixtureIdentity({
        apps: [DISPLAY_APP],
        capabilitySnapshots: { notes: NOTES_SNAPSHOT.filter((row) => row.name !== "read_shared_note") },
      }),
    ).toThrow(/does not name "read_shared_note", which the app lists/);
  });

  it("refuses a capability that leaves out the side effects the registry lists", () => {
    const capabilities = (DISPLAY_APP.capabilities ?? []).map((capability) => {
      if (capability.name !== "list_notes") return capability;
      const { sideEffects: _undeclared, ...rest } = capability;
      return rest;
    });
    expect(() =>
      configureFixtureIdentity({ apps: [{ ...DISPLAY_APP, capabilities }], capabilitySnapshots: { notes: NOTES_SNAPSHOT } }),
    ).toThrow(/"list_notes" has side_effects \[\], and the registry lists \["read"\]/);
  });

  it.each([["an object", {}], ["a row with no name", [...NOTES_SNAPSHOT, { required_scope: "notes:read" }]], ["text that is not JSON", "{"]])(
    "refuses a snapshot that is %s",
    (_what, snapshot) => {
      expect(() => configureFixtureIdentity({ apps: [DISPLAY_APP], capabilitySnapshots: { notes: snapshot } })).toThrow(
        /is not a serialized registry/,
      );
    },
  );

  it("keeps a scope only a person may hold off a display, though its one capability reads", () => {
    configureFixtureIdentity({
      apps: [
        {
          ...DISPLAY_APP,
          capabilities: [
            ...(DISPLAY_APP.capabilities ?? []),
            { name: "read_owner_note", title: "Read an owner's note", action: "notes.read_owner_note", requiredScope: "notes:owner", sideEffects: ["read"] },
          ],
        },
      ],
      capabilitySnapshots: { notes: [...NOTES_SNAPSHOT, { name: "read_owner_note", required_scope: "notes:owner", side_effects: ["read"] }] },
    });
    expect(kernelIdentity().displayScopes("notes")).toEqual(["notes:read"]);
    expect(kernelIdentity().displayScopes("notes", [ROLE_GRANT])).toEqual(["notes:read"]);
  });

  it("refuses an empty snapshot, and the display keeps no scope", () => {
    // No snapshot in force: this app's capability list was checked by no read.
    configureFixtureIdentity({ apps: [DISPLAY_APP] });
    expect(kernelIdentity().capabilityCheckedApps.has("notes")).toBe(false);

    expect(() =>
      configureFixtureIdentity({ apps: [DISPLAY_APP], capabilitySnapshots: { notes: [] } }),
    ).toThrow(/names none of the app's scopes/);
    // The refused configuration left the prior, unchecked one in force.
    expect(kernelIdentity().capabilityCheckedApps.has("notes")).toBe(false);
    expect(kernelIdentity().displayScopes("notes")).toEqual([]);
  });

  it("refuses another app's snapshot, and the display keeps no scope", () => {
    configureFixtureIdentity({ apps: [DISPLAY_APP] });
    const foreign = [
      { name: "list_invoices", required_scope: "invoices:read", side_effects: ["read"] },
      { name: "write_invoice", required_scope: "invoices:write", side_effects: ["write"] },
    ];
    expect(() =>
      configureFixtureIdentity({ apps: [DISPLAY_APP], capabilitySnapshots: { notes: foreign } }),
    ).toThrow(/names none of the app's scopes/);
    expect(kernelIdentity().capabilityCheckedApps.has("notes")).toBe(false);
    expect(kernelIdentity().displayScopes("notes")).toEqual([]);
  });

  it("accepts a complete list and still keeps the shared scope off a display", () => {
    configureFixtureIdentity({
      apps: [DISPLAY_APP],
      capabilitySnapshots: { notes: NOTES_SNAPSHOT },
    });
    expect(
      kernelIdentity()
        .apps[0]?.capabilities?.map((capability) => capability.name),
    ).toContain("write_shared_note");
    expect(kernelIdentity().displayScopes("notes")).toEqual(["notes:read"]);
    // Through a role, the display reaches the read scopes the role carries and no other.
    expect(kernelIdentity().displayScopes("notes", [ROLE_GRANT])).toEqual(["notes:read"]);
    expect(kernelIdentity().displayScopes("notes", [WRITE_ROLE_GRANT])).toEqual([]);
    expect(kernelIdentity().displayScopes("other", [ROLE_GRANT])).toEqual([]);
  });

  it("keeps a scope off a display when any listed capability requires a write", () => {
    const app: KernelAppDefinition = {
      ...DISPLAY_APP,
      capabilities: [
        { name: "list_notes", title: "List notes", action: "notes.list_notes", requiredScope: "notes:read", sideEffects: ["read"] },
        { name: "write_shared_note", title: "Write a shared note", action: "notes.write_shared_note", requiredScope: "notes:shared", sideEffects: ["write"] },
      ],
    };
    configureFixtureIdentity({
      apps: [app],
      capabilitySnapshots: { notes: NOTES_SNAPSHOT.filter((row) => row.name === "list_notes" || row.name === "write_shared_note") },
    });
    expect(kernelIdentity().displayScopes("notes")).toEqual(["notes:read"]);
  });

  it("never turns a scope no listed capability requires into a read scope", () => {
    const app: KernelAppDefinition = {
      ...DISPLAY_APP,
      capabilities: [
        { name: "list_notes", title: "List notes", action: "notes.list_notes", requiredScope: "notes:read", sideEffects: ["read"] },
      ],
    };
    configureFixtureIdentity({ apps: [app], capabilitySnapshots: { notes: NOTES_SNAPSHOT.filter((row) => row.name === "list_notes") } });
    expect(kernelIdentity().displayScopes("notes", [ROLE_GRANT])).toEqual(["notes:read"]);
  });
});

describe("an app whose capability list was not checked", () => {
  it("gives a display no scopes, and enroll answers that plainly", async () => {
    // No committed snapshot: the list may hide a write, so it grants nothing.
    configureFixtureIdentity({ apps: [DISPLAY_APP], displayAccessTokenLifetimeSeconds: 300 });
    expect(kernelIdentity().capabilityCheckedApps.has("notes")).toBe(false);
    expect(kernelIdentity().displayScopes("notes")).toEqual([]);

    const pair = await authorizeDevice();
    const display = await enroll(pair.user_code);
    await grantDisplayRole(store, { displayId: display.id, roleName: ROLE.name, grantedBy: PERSON, now });
    now = new Date(now.getTime() + 5000);
    const issued = await tokens(pair.device_code);
    expect(issued.scope).toBe("");
    const { payload } = await jwtVerify(issued.access_token, signing.publicKey, {
      issuer: ISSUER,
      audience: APP_AUDIENCE,
      currentDate: now,
    });
    expect(payload["scopes"]).toEqual([]);
  });
});

describe("an app with no capabilities", () => {
  it("gives a display no scopes, and enroll answers that plainly", async () => {
    configureFixtureIdentity({
      apps: [{ ...DISPLAY_APP, capabilities: [] }],
      displayAccessTokenLifetimeSeconds: 300,
      // An empty list is the app's declaration that a display reads nothing;
      // it is not checked for completeness because it cannot leak a scope.
      capabilitySnapshots: { notes: NOTES_SNAPSHOT },
    });
    const pair = await authorizeDevice();
    const display = await enroll(pair.user_code);
    await grantDisplayRole(store, { displayId: display.id, roleName: ROLE.name, grantedBy: PERSON, now });
    now = new Date(now.getTime() + 5000);
    const issued = await tokens(pair.device_code);
    expect(issued.scope).toBe("");
    const { payload } = await jwtVerify(issued.access_token, signing.publicKey, { issuer: ISSUER, audience: APP_AUDIENCE, currentDate: now });
    expect(payload["scopes"]).toEqual([]);
  });
});

describe("the display mint refuses a stopped principal", () => {
  it("refuses a suspended display's bound code and a revoked display's refresh", async () => {
    const pair = await authorizeDevice();
    const display = await enroll(pair.user_code);
    await grantDisplayRole(store, { displayId: display.id, roleName: ROLE.name, grantedBy: PERSON, now });
    await suspendDisplay(store, { displayId: display.id, now });
    now = new Date(now.getTime() + 5000);
    expect(await (await poll(pair.device_code)).json()).toMatchObject({ error: "invalid_grant" });

    await resumeDisplay(store, { displayId: display.id });
    const fresh = await authorizeDevice();
    await enroll(fresh.user_code, "Lobby", display.id);
    now = new Date(now.getTime() + 5000);
    const issued = await tokens(fresh.device_code);
    await revokeDisplay(store, { displayId: display.id, now });
    now = new Date(now.getTime() + 5000);
    expect(await (await refresh(issued.refresh_token)).json()).toMatchObject({ error: "invalid_grant" });
  });
});


describe("a code or refresh token from another client", () => {
  it("refuses the device code", async () => {
    const pair = await authorizeDevice();
    const other = { ...CLIENT, id: "app_01OTHER" };
    const request: TokenRequest = {
      grantType: "urn:ietf:params:oauth:grant-type:device_code",
      clientId: other.id,
      clientSecret: SECRET,
      deviceCode: pair.device_code,
      code: undefined,
      codeVerifier: undefined,
      redirectUri: undefined,
      refreshToken: undefined,
      scope: undefined,
      resource: undefined,
      subjectToken: undefined,
      subjectTokenType: undefined,
      actSub: undefined,
    };
    const { exchangeDeviceCode } = await import("../src/protocol/device.js");
    await expect(exchangeDeviceCode(deps.token, request, other, now)).rejects.toMatchObject({ code: "invalid_grant" });
  });

  it("ends the display family on a refresh in another client's hands", async () => {
    const pair = await authorizeDevice();
    const display = await enroll(pair.user_code);
    await grantDisplayRole(store, { displayId: display.id, roleName: ROLE.name, grantedBy: PERSON, now });
    now = new Date(now.getTime() + 5000);
    const issued = await tokens(pair.device_code);
    const other = { ...CLIENT, id: "app_01OTHER" };
    const request: TokenRequest = {
      grantType: "refresh_token",
      clientId: other.id,
      clientSecret: SECRET,
      refreshToken: issued.refresh_token,
      deviceCode: undefined,
      code: undefined,
      codeVerifier: undefined,
      redirectUri: undefined,
      scope: undefined,
      resource: undefined,
      subjectToken: undefined,
      subjectTokenType: undefined,
      actSub: undefined,
    };
    const { displayRefreshTokenGrant } = await import("../src/protocol/device.js");
    await expect(displayRefreshTokenGrant(deps.token, request, other, now)).rejects.toMatchObject({
      code: "invalid_grant",
    });
    expect(store.revokedFamilies.size).toBe(1);
  });
});

describe("a display's sign-out at /revoke", () => {
  it("ends the display's refresh family, so a copy of its cookie redeems nothing (SEC-22)", async () => {
    const pair = await authorizeDevice();
    const display = await enroll(pair.user_code);
    await grantDisplayRole(store, { displayId: display.id, roleName: ROLE.name, grantedBy: PERSON, now });
    now = new Date(now.getTime() + 5000);
    const issued = await tokens(pair.device_code);

    const revoked = await post("/revoke", { token: issued.refresh_token, client_id: CLIENT_ID, client_secret: SECRET });
    expect(revoked.status).toBe(200);
    expect(await (await refresh(issued.refresh_token)).json()).toMatchObject({ error: "invalid_grant" });
  });

  it("leaves the family alone when another client presents its token", async () => {
    const pair = await authorizeDevice();
    const display = await enroll(pair.user_code);
    await grantDisplayRole(store, { displayId: display.id, roleName: ROLE.name, grantedBy: PERSON, now });
    now = new Date(now.getTime() + 5000);
    const issued = await tokens(pair.device_code);

    const { revokeRefreshToken } = await import("../src/protocol/token.js");
    const other: ClientRow = { ...CLIENT, id: "app_01OTHER" };
    const clients = Object.assign(Object.create(deps.token.clients) as typeof deps.token.clients, {
      findById: async (id: string) => (id === other.id ? other : deps.token.clients.findById(id)),
    });
    await revokeRefreshToken(
      { ...deps.token, clients },
      { grantType: "refresh_token", clientId: other.id, clientSecret: SECRET, refreshToken: issued.refresh_token } as TokenRequest,
    );
    now = new Date(now.getTime() + 1000);
    expect((await refresh(issued.refresh_token)).status).toBe(200);
  });
});
