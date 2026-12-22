/**
 * A local HTTPS host standing in for a client's public origin, and in-memory
 * stores for the authorize and token flows. The certificate is made per run
 * for the fixture's own host name; the resolver answers a public address and
 * the pinned connection dials the fixture on loopback (`testDial`), so every
 * check runs as it would against a real host and nothing leaves the machine.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import type { CryptoKey, JWTHeaderParameters } from "jose";
import { createKernelLogger } from "../src/log-events.js";
import { signState } from "../src/protocol/oauth.js";
import type { KernelSurfacesConfig } from "../src/surfaces/config.js";
import { sessionCookieName } from "../src/surfaces/protocol-surface.js";
import type { RateLimiter } from "@yourfriendaaron/capability";
import type { ResolvedAddress } from "../src/protocol/client-metadata-fetch.js";
import type {
  AuthorizationCodeRow,
  AuthorizationCodeStore,
  ClientRow,
  ClientStore,
  ConsentRow,
  ConsentStore,
  NewRefreshToken,
  RefreshTokenRow,
  RefreshTokenStore,
  ServicePrincipalRow,
  ServicePrincipalStore,
} from "../src/db/identity/protocol.js";
import type { GrantStore } from "../src/db/identity/grants.js";
import type { KernelUserStore } from "../src/db/identity/users.js";
import type { SigningKeyMaterial } from "../src/db/identity/keys.js";

export const CLIENT_HOST = "client.fixture.test";

/** A public address the resolver answers; never dialled. */
export const PUBLIC_ADDRESS: ResolvedAddress = { address: "93.184.215.14", family: 4 };

export const LOOPBACK: ResolvedAddress = { address: "127.0.0.1", family: 4 };

export type Route = (req: IncomingMessage, res: ServerResponse) => void;

export interface ClientHost {
  origin: string;
  url(path: string): string;
  ca: string;
  routes: Map<string, Route>;
  hits: string[];
  close(): Promise<void>;
}

/** A self-signed certificate for `CLIENT_HOST`, made with the system's openssl. */
function fixtureCertificate(): { key: string; cert: string } {
  const dir = mkdtempSync(join(tmpdir(), "cimd-fixture-"));
  try {
    // A named curve: macOS's LibreSSL otherwise writes explicit curve parameters,
    // which Node's OpenSSL 3 refuses in a TLS handshake (`decode_error`).
    execFileSync(
      "openssl",
      [
        "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-pkeyopt", "ec_param_enc:named_curve", "-nodes",
        "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"), "-days", "1",
        "-subj", `/CN=${CLIENT_HOST}`, "-addext", `subjectAltName=DNS:${CLIENT_HOST}`,
      ],
      { stdio: "ignore" },
    );
    return { key: readFileSync(join(dir, "key.pem"), "utf8"), cert: readFileSync(join(dir, "cert.pem"), "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function startClientHost(): Promise<ClientHost> {
  const { key, cert } = fixtureCertificate();
  const routes = new Map<string, Route>();
  const hits: string[] = [];
  const server: Server = createServer({ key, cert }, (req, res) => {
    const path = req.url ?? "/";
    hits.push(path);
    const route = routes.get(path);
    if (route === undefined) {
      res.writeHead(404).end();
      return;
    }
    route(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const origin = `https://${CLIENT_HOST}:${port}`;
  return {
    origin,
    url: (path) => `${origin}${path}`,
    ca: cert,
    routes,
    hits,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export function json(body: unknown, headers: Record<string, string> = {}): Route {
  return (_req, res) => {
    res.writeHead(200, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  };
}

/** Counts every take per key; refuses past `allow`. */
export function countingLimiter(allow = Number.POSITIVE_INFINITY): RateLimiter & { taken: Map<string, number> } {
  const taken = new Map<string, number>();
  return {
    taken,
    take: async ({ capability, principalSub }) => {
      const key = `${capability}|${principalSub}`;
      const count = (taken.get(key) ?? 0) + 1;
      taken.set(key, count);
      return count > allow ? { allowed: false, retry_after_seconds: 42 } : { allowed: true };
    },
  };
}

/** Counts every take per key and honours the first count of the limit it is handed (`30/minute,...` allows 30). */
export function windowLimiter(): RateLimiter & { taken: Map<string, number> } {
  const taken = new Map<string, number>();
  return {
    taken,
    take: async ({ capability, principalSub, limit }) => {
      const key = `${capability}|${principalSub}`;
      const count = (taken.get(key) ?? 0) + 1;
      taken.set(key, count);
      const allow = Number(/^(\d+)\//.exec(limit)?.[1] ?? "0");
      return count > allow ? { allowed: false, retry_after_seconds: 42 } : { allowed: true };
    },
  };
}

export interface MemoryStores {
  clients: ClientStore & { rows: Map<string, ClientRow> };
  servicePrincipals: ServicePrincipalStore;
  consents: ConsentStore & { rows: Map<string, ConsentRow> };
  codes: AuthorizationCodeStore;
  refreshTokens: RefreshTokenStore & { rows: Map<string, RefreshTokenRow> };
  grants: GrantStore;
  users: KernelUserStore;
}

export function memoryStores(input: {
  clients: ClientRow[];
  principals: ServicePrincipalRow[];
  scopes: (subject: string, app: string) => string[];
  users: { subject: string; email: string }[];
}): MemoryStores {
  const clientRows = new Map(input.clients.map((row) => [row.id, row]));
  const principals = new Map(input.principals.map((row) => [row.id, row]));
  const consents = new Map<string, ConsentRow>();
  const codes = new Map<string, AuthorizationCodeRow>();
  const refresh = new Map<string, RefreshTokenRow>();
  const revokedFamilies = new Set<string>();
  // A parent's child redeemed on the normal path (`redeemed_child`).
  const redeemedChild = new Map<string, string>();
  const byId = (id: string) => [...refresh.values()].find((candidate) => candidate.id === id);
  const issueInto = (row: NewRefreshToken, rotatedFrom: string | undefined): boolean => {
    if (revokedFamilies.has(row.familyId)) return false;
    refresh.set(row.tokenHash, {
      ...row,
      lastRedeemedAt: undefined,
      retiredAt: undefined,
      revokedAt: undefined,
      revokedReason: undefined,
      rotatedFrom,
    });
    return true;
  };
  const unused = () => Promise.reject(new Error("not used by these tests"));
  return {
    clients: {
      rows: clientRows,
      findById: async (id) => clientRows.get(id),
      findByNameAndAudience: async (name, audience) =>
        [...clientRows.values()].find((row) => row.name === name && row.audience === audience),
      listWebClients: async () => [],
      registerWebClient: unused,
      registerConnectorClient: unused,
      retireAgentClient: unused,
      // The runtime role's row policies, in memory: a metadata row with no secret, never over a registered one.
      upsertMetadataClient: async ({ id, audience, redirectUris }) => {
        const existing = clientRows.get(id);
        if (existing !== undefined && existing.kind !== "metadata") return undefined;
        const row: ClientRow = {
          id,
          name: id,
          audience,
          redirectUris: [...redirectUris],
          isAgentClient: true,
          clientSecretHash: undefined,
          clientSecretMac: undefined,
          kind: "metadata",
        };
        clientRows.set(id, row);
        return row;
      },
    },
    servicePrincipals: {
      findById: async (id) => principals.get(id),
      insert: unused,
      revoke: unused,
      // The store's conditional stamps, in memory.
      suspend: async (id, now) => {
        const row = principals.get(id);
        if (row === undefined || row.suspendedAt !== undefined || row.revokedAt !== undefined) return false;
        principals.set(id, { ...row, suspendedAt: now });
        return true;
      },
      resume: async (id) => {
        const row = principals.get(id);
        if (row === undefined || row.suspendedAt === undefined || row.revokedAt !== undefined) return false;
        principals.set(id, { ...row, suspendedAt: undefined });
        return true;
      },
      list: async () =>
        [...principals.values()].map((row) => ({
          id: row.id,
          name: row.name,
          scopes: [...row.scopes],
          agentClient: clientRows.get(row.id)?.isAgentClient === true && clientRows.get(row.id)?.kind !== "metadata",
          suspendedAt: row.suspendedAt,
          revokedAt: row.revokedAt,
        })),
    },
    consents: {
      rows: consents,
      find: async (subject, clientId) => consents.get(`${subject}|${clientId}`),
      // One synchronous step, as the SQL is one statement.
      record: async (row, replaced) => {
        const key = `${row.subject}|${row.clientId}`;
        const stored = consents.get(key);
        const kept =
          stored !== undefined && stored.clientMetadataFingerprint === row.clientMetadataFingerprint
            ? stored.grantedScopes.filter((scope) => !replaced.includes(scope))
            : [];
        consents.set(key, { ...row, grantedScopes: [...new Set([...kept, ...row.grantedScopes])] });
      },
    },
    codes: {
      insert: async (row) => {
        codes.set(row.codeHash, { ...row, redeemedAt: undefined, consumedAt: undefined });
      },
      findByHash: async (hash) => codes.get(hash),
      consume: async (hash, now) => {
        const row = codes.get(hash);
        if (row === undefined || row.consumedAt !== undefined) return false;
        row.consumedAt = now;
        return true;
      },
    },
    refreshTokens: {
      rows: refresh,
      insert: async (row) => issueInto(row, undefined),
      // A snapshot, as a read is: a later write does not reach a row already read.
      findByHash: async (hash) => {
        const row = refresh.get(hash);
        return row === undefined ? undefined : { ...row };
      },
      // Each method runs to completion without yielding, as the store's one statement does.
      rotate: async (read, row, now) => {
        if (read.rotatedFrom !== undefined) {
          const claim = redeemedChild.get(read.rotatedFrom);
          if (claim !== undefined && claim !== read.id) return "spent";
          redeemedChild.set(read.rotatedFrom, read.id);
        }
        const presented = byId(read.id);
        if (presented === undefined || presented.retiredAt !== undefined || presented.revokedAt !== undefined) return "spent";
        presented.retiredAt = now;
        presented.lastRedeemedAt ??= now;
        if (presented.rotatedFrom !== undefined) {
          for (const sibling of refresh.values()) {
            if (
              sibling.rotatedFrom === presented.rotatedFrom &&
              sibling.id !== presented.id &&
              sibling.retiredAt === undefined &&
              sibling.revokedAt === undefined
            ) {
              sibling.retiredAt = now;
            }
          }
        }
        return issueInto(row, presented.id) ? "rotated" : "revoked";
      },
      overlap: async (presentedId, row, now, overlap) => {
        const parent = byId(presentedId);
        if (
          parent === undefined ||
          parent.familyId !== row.familyId ||
          parent.clientId !== row.clientId ||
          parent.revokedAt !== undefined ||
          redeemedChild.has(parent.id) ||
          parent.retiredAt === undefined ||
          now.getTime() - parent.retiredAt.getTime() >= overlap.seconds * 1000 ||
          parent.expiresAt.getTime() <= now.getTime()
        ) {
          return false;
        }
        const children = [...refresh.values()].filter((child) => child.rotatedFrom === parent.id);
        if (!children.some((child) => child.retiredAt === undefined && child.revokedAt === undefined)) return false;
        if (children.length >= 1 + overlap.successors) return false;
        return issueInto(row, parent.id);
      },
      retire: unused,
      unretire: unused,
      revokeFamily: async (familyId, reason, now) => {
        if (revokedFamilies.has(familyId)) return false;
        revokedFamilies.add(familyId);
        for (const row of refresh.values()) {
          if (row.familyId === familyId && row.revokedAt === undefined) {
            row.revokedAt = now;
            row.revokedReason = reason;
          }
        }
        return true;
      },
      revokeClientFamilies: async (clientId, reason, now) => {
        for (const code of codes.values()) if (code.clientId === clientId) code.consumedAt ??= now;
        const families = new Set(
          [...refresh.values()]
            .filter((row) => row.clientId === clientId && row.revokedAt === undefined && !revokedFamilies.has(row.familyId))
            .map((row) => row.familyId),
        );
        for (const familyId of families) revokedFamilies.add(familyId);
        for (const row of refresh.values()) {
          if (row.clientId === clientId && row.revokedAt === undefined) {
            row.revokedAt = now;
            row.revokedReason = reason;
          }
        }
        return families.size;
      },
      revokeSubjectFamilies: async (subject, reason, now) => {
        const families = new Set(
          [...refresh.values()]
            .filter((row) => row.subject === subject && row.revokedAt === undefined && !revokedFamilies.has(row.familyId))
            .map((row) => row.familyId),
        );
        for (const familyId of families) revokedFamilies.add(familyId);
        for (const row of refresh.values()) {
          if (row.subject === subject && row.revokedAt === undefined) {
            row.revokedAt = now;
            row.revokedReason = reason;
          }
        }
        return families.size;
      },
    },
    grants: {
      findAppByName: unused,
      findUserBySubject: unused,
      upsertApp: unused,
      listRoles: unused,
      findRole: unused,
      upsertRole: unused,
      grantRole: unused,
      revokeRole: unused,
      countHoldersForUpdate: unused,
      listGrantsForSubject: unused,
      listScopesForSubject: async (subject, app) => input.scopes(subject, app),
      listRoleNamesForSubject: async () => [],
    },
    users: {
      upsertByExternalSubject: unused,
      endSessions: unused,
      findBySubject: async (subject) => {
        const user = input.users.find((candidate) => candidate.subject === subject);
        return user === undefined
          ? undefined
          : { subject: user.subject, idpSub: user.subject, email: user.email, displayName: undefined, firstSeenAt: new Date(0), lastSeenAt: new Date(0) };
      },
      findByExternalSubject: unused,
    },
  };
}

/** The signing key, and its public half for a test to verify what was minted. */
export async function fixtureSigningKey(): Promise<{ material: SigningKeyMaterial; publicKey: CryptoKey }> {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  return { material: { keyId: "fixture-key", algorithm: "RS256", privateKey }, publicKey };
}

/** The surfaces' configuration the protocol surface reads, with nothing it serves fetched. */
export function fixtureSurfacesConfig(issuer: string): KernelSurfacesConfig {
  return {
    productName: "Fixture OS",
    errorTypeBaseUri: () => "https://errors.fixture.test",
    audience: () => issuer,
    port: () => 3001,
    assets: {
      consentStylesheet: new URL("https://assets.fixture.test/consent.css"),
      adminStylesheet: new URL("https://assets.fixture.test/admin.css"),
      liveScript: new URL("https://assets.fixture.test/admin-live.js"),
      fonts: new URL("https://assets.fixture.test/fonts/"),
      icons: [],
    },
    identityProvider: () => async () => ({ idpSub: "idp-fixture", email: "person@fixture.test" }),
    logger: () => createKernelLogger({ write: () => undefined }),
  };
}

/** The signed session cookie the surface reads, for `subject`. */
export function fixtureSessionCookie(stateSecret: Buffer, subject: string): string {
  return `${sessionCookieName()}=${signState(stateSecret, { kind: "session", sub: subject })}`;
}

/** The client's redirect from the consent form's return page (its `meta refresh`). */
export function returnedTo(html: string): URL {
  const match = /content="0;url=([^"]+)"/.exec(html);
  if (match === null) throw new Error("no return link on the page");
  return new URL(match[1]!.replace(/&amp;/g, "&"));
}

/** The hidden fields of the consent form, as the browser would submit them. */
export function consentFormFields(html: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const match of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"\/>/g)) {
    fields[match[1]!] = match[2]!.replace(/&amp;/g, "&").replace(/&quot;/g, '"');
  }
  return fields;
}

export interface AssertionIssuer {
  /** The issuer's identifier: the host's origin and `path`, as an assertion's `iss` carries it. */
  issuer: string;
  /** Signs an ID-JAG with the issuer's ES256 key; `claims` and `header` override the defaults. */
  sign(claims?: Record<string, unknown>, header?: Record<string, unknown>): Promise<string>;
  /** Signs with a key of `alg` the published set does not hold, under the published `kid`. */
  signWithStrangerKey(alg: "ES256" | "HS256", claims?: Record<string, unknown>): Promise<string>;
  /** Replaces the signing key with a new one under a new `kid`, and publishes only it. */
  rotate(): Promise<void>;
}

/**
 * An identity-assertion issuer on the fixture host: its discovery document at
 * `<path>/.well-known/openid-configuration` and its key set at `<path>/jwks`,
 * holding the ES256 key it signs with. The defaults are a valid assertion for
 * `audience`, `clientId` and `email`, issued at `now` and good for five minutes.
 */
export async function startAssertionIssuer(
  host: ClientHost,
  path: string,
  defaults: { audience: string; clientId: string; email: string; now: Date },
): Promise<AssertionIssuer> {
  const issuer = host.url(path);
  let kid = "";
  let privateKey: CryptoKey | undefined;
  /** A new key pair under a new `kid`; only its public half is published. */
  const rotate = async () => {
    const pair = await generateKeyPair("ES256");
    kid = randomUUID();
    privateKey = pair.privateKey;
    host.routes.set(`${path}/jwks`, json({ keys: [{ ...(await exportJWK(pair.publicKey)), kid, alg: "ES256", use: "sig" }] }));
  };
  host.routes.set(`${path}/.well-known/openid-configuration`, json({ issuer, jwks_uri: host.url(`${path}/jwks`) }));
  await rotate();
  const build = (claims: Record<string, unknown>, header: Record<string, unknown>) => {
    const now = Math.floor(defaults.now.getTime() / 1000);
    return new SignJWT({
      iss: issuer,
      sub: "idp-user-1",
      aud: defaults.audience,
      client_id: defaults.clientId,
      email: defaults.email,
      jti: randomUUID(),
      iat: now,
      exp: now + 300,
      ...claims,
    }).setProtectedHeader({ alg: "ES256", typ: "oauth-id-jag+jwt", kid, ...header } as JWTHeaderParameters);
  };
  return {
    issuer,
    sign: (claims = {}, header = {}) => build(claims, header).sign(privateKey!),
    signWithStrangerKey: async (alg, claims = {}) =>
      build(claims, { alg }).sign(alg === "HS256" ? new Uint8Array(32).fill(7) : (await generateKeyPair("ES256")).privateKey),
    rotate,
  };
}
