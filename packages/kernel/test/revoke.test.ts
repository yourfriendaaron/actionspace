/**
 * `POST /revoke` and the token surface's refusals through the HTTP route
 * (RFC 7009, `SEC-22`): the RFC's `token` parameter wins over the shared
 * form's `refresh_token` and an empty one is none, a request with no token is
 * `400 invalid_request`, a token issued to another client answers `200`
 * without revoking, one family writes one sign-out row however often it is
 * revoked, refusals log under the endpoint's own stage, a subject token the
 * verifier refuses is `400 invalid_grant` with one `auth_failed` (`OBS-05b`),
 * and a metadata client with no fresh document is answered `503` with
 * `Retry-After`.
 */

import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import type { ClientRow } from "../src/db/identity/protocol.js";
import { issueAuthorizationCode, validateAuthorizationRequest } from "../src/protocol/authorize.js";
import type { AuthorizationRequest } from "../src/protocol/authorize.js";
import { ClientMetadataThrottled } from "../src/protocol/client-metadata.js";
import type { ClientMetadataResolver } from "../src/protocol/client-metadata.js";
import { hashClientSecret, newPkcePair, sha256Hex } from "../src/protocol/oauth.js";
import { InvalidToken } from "@yourfriendaaron/capability";
import { TOKEN_EXCHANGE_GRANT, authorizationCodeGrant } from "../src/protocol/token.js";
import { ACCOUNT_STANDING_RETRY_AFTER_SECONDS } from "../src/protocol/token-issue.js";
import type { TokenDeps, TokenRequest } from "../src/protocol/token.js";
import { mountTokenSurface } from "../src/surfaces/protocol-token.js";
import type { ProtocolSurfaceDeps } from "../src/surfaces/protocol-shared.js";
import { APP_AUDIENCE, ISSUER, configureFixtureIdentity } from "./identity-fixture.js";
import { fixtureSigningKey, memoryStores } from "./client-metadata-fixture.js";

/** The kernel session that approved a code (`issueAuthorizationCode`); no cut-off stands in these stores. */
const APPROVING_SESSION = { issuedAt: new Date("2026-01-01T00:00:00.000Z") };

const SUBJECT = "usr_01REVOKEPERSON";
const REDIRECT = "https://app.fixture.test/callback";
const SECRET = "fixture-secret";

const NOTES: ClientRow = {
  id: "app_01REVOKENOTES",
  name: "notes",
  audience: APP_AUDIENCE,
  redirectUris: [REDIRECT],
  isAgentClient: false,
  clientSecretHash: hashClientSecret(SECRET),
  clientSecretMac: undefined,
};
const OTHER: ClientRow = { ...NOTES, id: "app_01REVOKEOTHER" };

let stores: ReturnType<typeof memoryStores>;
let tokenDeps: TokenDeps;
let ended: { subject: string; correlationId: string | undefined }[];
let logged: Record<string, unknown>[];
let events: string[];

function surface(
  token: TokenDeps = tokenDeps,
  onSessionEnded: NonNullable<ProtocolSurfaceDeps["onSessionEnded"]> = async (
    subject: string,
    correlationId?: string,
  ) => {
    ended.push({ subject, correlationId });
  },
): Hono {
  const app = new Hono();
  mountTokenSurface(app, {
    token,
    logger: {
      internal: (event: string, fields: Record<string, unknown>) => {
        logged.push(fields);
        events.push(event);
      },
    },
    onSessionEnded,
  } as unknown as ProtocolSurfaceDeps);
  return app;
}

function post(app: Hono, path: string, fields: Record<string, string>, headers: Record<string, string> = {}) {
  return app.request(path, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(fields).toString(),
  });
}

const basic = (clientId: string) => `Basic ${Buffer.from(`${clientId}:${SECRET}`).toString("base64")}`;

/** One code leg for the notes client, redeemed for its first refresh token. */
async function refreshTokenFor(): Promise<string> {
  const deps = { ...stores };
  const pkce = newPkcePair();
  const request: AuthorizationRequest = {
    responseType: "code",
    clientId: NOTES.id,
    redirectUri: REDIRECT,
    scope: "notes:read",
    state: "st-revoke",
    codeChallenge: pkce.challenge,
    codeChallengeMethod: "S256",
    resource: APP_AUDIENCE,
  };
  const resolved = await validateAuthorizationRequest(deps, request, SUBJECT);
  const { code } = await issueAuthorizationCode(deps, request, resolved, APPROVING_SESSION);
  const redemption: TokenRequest = {
    grantType: "authorization_code",
    clientId: NOTES.id,
    clientSecret: SECRET,
    code,
    codeVerifier: pkce.verifier,
    redirectUri: REDIRECT,
    refreshToken: undefined,
    scope: undefined,
    resource: APP_AUDIENCE,
    subjectToken: undefined,
    subjectTokenType: undefined,
    actSub: undefined,
  };
  const tokens = await authorizationCodeGrant(tokenDeps, redemption);
  return tokens.refresh_token!;
}

beforeEach(async () => {
  configureFixtureIdentity();
  const signing = await fixtureSigningKey();
  stores = memoryStores({
    clients: [NOTES, OTHER],
    principals: [],
    scopes: (subject, app) => (subject === SUBJECT && app === "notes" ? ["notes:read"] : []),
    users: [{ subject: SUBJECT, email: "person@fixture.test" }],
  });
  tokenDeps = {
    ...stores,
    activeSigningKey: async () => signing.material,
    clientSecrets: { check: async (_id: string, secret: string) => secret === SECRET },
    issuer: ISSUER,
  } as TokenDeps;
  ended = [];
  logged = [];
  events = [];
});

describe("POST /revoke", () => {
  it("revokes the family under `token`, writes one sign-out row, and a second revoke writes none", async () => {
    const refreshToken = await refreshTokenFor();
    const app = surface();
    const first = await post(app, "/revoke", { token: refreshToken }, { authorization: basic(NOTES.id) });
    expect(first.status).toBe(200);
    expect(ended).toHaveLength(1);
    expect(ended[0]?.subject).toBe(SUBJECT);
    expect(ended[0]?.correlationId).toBe(first.headers.get("x-correlation-id"));

    const again = await post(app, "/revoke", { token: refreshToken }, { authorization: basic(NOTES.id) });
    expect(again.status).toBe(200);
    expect(ended).toHaveLength(1);

    const refresh = await post(
      app,
      "/token",
      { grant_type: "refresh_token", refresh_token: refreshToken, resource: APP_AUDIENCE },
      { authorization: basic(NOTES.id) },
    );
    expect(refresh.status).toBe(400);
    expect(((await refresh.json()) as Record<string, unknown>)["error"]).toBe("invalid_grant");
  });

  it.each([
    ["renewed", true],
    ["anything-else", false],
  ])("a revoke carrying revocation_reason=%s ends the family and is recorded as a renewal: %s", async (reason, renewed) => {
    const refreshToken = await refreshTokenFor();
    const calls: unknown[] = [];
    const app = surface(tokenDeps, async (subject, _correlationId, kind) => {
      calls.push([subject, kind]);
    });
    const answer = await post(app, "/revoke", { token: refreshToken, revocation_reason: reason }, { authorization: basic(NOTES.id) });
    expect(answer.status).toBe(200);
    expect(calls).toEqual([[SUBJECT, renewed ? "renewed" : "signed_out"]]);
    const row = await stores.refreshTokens.findByHash(sha256Hex(refreshToken));
    expect(row?.revokedReason).toBe(renewed ? "renewed" : "logout");
    const refresh = await post(
      app,
      "/token",
      { grant_type: "refresh_token", refresh_token: refreshToken, resource: APP_AUDIENCE },
      { authorization: basic(NOTES.id) },
    );
    expect(refresh.status).toBe(400);
  });

  it("a client that holds no secret cannot call its revoke a renewal: it is recorded as a sign-out", async () => {
    const refreshToken = await refreshTokenFor();
    const calls: unknown[] = [];
    const clients = { ...stores.clients, findById: async () => ({ ...NOTES, clientSecretHash: undefined }) };
    const app = surface({ ...tokenDeps, clients } as TokenDeps, async (subject, _correlationId, kind) => {
      calls.push([subject, kind]);
    });
    const answer = await post(app, "/revoke", { client_id: NOTES.id, token: refreshToken, revocation_reason: "renewed" });
    expect(answer.status).toBe(200);
    expect(calls).toEqual([[SUBJECT, "signed_out"]]);
    expect((await stores.refreshTokens.findByHash(sha256Hex(refreshToken)))?.revokedReason).toBe("logout");
  });

  it("answers 200 with the family revoked when the audit write fails, logging one line", async () => {
    const refreshToken = await refreshTokenFor();
    const app = surface(tokenDeps, async () => {
      throw new Error("audit store down");
    });
    const response = await post(app, "/revoke", { token: refreshToken }, { authorization: basic(NOTES.id) });
    expect(response.status).toBe(200);
    expect(logged).toEqual([
      expect.objectContaining({
        page: "revoke",
        stage: "audit",
        correlation_id: response.headers.get("x-correlation-id"),
      }),
    ]);
    // The family is gone whatever the row: the refresh is refused.
    const refresh = await post(
      app,
      "/token",
      { grant_type: "refresh_token", refresh_token: refreshToken, resource: APP_AUDIENCE },
      { authorization: basic(NOTES.id) },
    );
    expect(refresh.status).toBe(400);
    expect(((await refresh.json()) as Record<string, unknown>)["error"]).toBe("invalid_grant");
  });

  it("answers a malformed multipart body at /token as 400 invalid_request", async () => {
    const app = surface();
    const response = await app.request("/token", {
      method: "POST",
      headers: { "content-type": "multipart/form-data; boundary=----broken" },
      body: "not a multipart body",
    });
    expect(response.status).toBe(400);
    expect(((await response.json()) as Record<string, unknown>)["error"]).toBe("invalid_request");
    expect(logged.at(-1)).toMatchObject({ stage: "token", reason: "invalid_request" });
  });

  it("refuses a form over the kernel's form cap 413 at /token and /revoke, before the body is parsed or a client authenticated", async () => {
    const app = surface();
    const before = logged.length;
    for (const path of ["/token", "/revoke"]) {
      const response = await app.request(path, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `token=${"x".repeat(32 * 1024)}`,
      });
      expect(response.status).toBe(413);
    }
    expect(logged.length).toBe(before);
  });

  it("falls back to `refresh_token` when `token` is absent or empty", async () => {
    const refreshToken = await refreshTokenFor();
    const app = surface();
    const response = await post(
      app,
      "/revoke",
      { token: "", refresh_token: refreshToken },
      { authorization: basic(NOTES.id) },
    );
    expect(response.status).toBe(200);
    expect(ended.map((entry) => entry.subject)).toEqual([SUBJECT]);
  });

  it("answers 400 invalid_request with no token, logged under the revoke stage", async () => {
    const app = surface();
    for (const fields of [{}, { token: "" }, { token: "", refresh_token: "" }]) {
      const response = await post(app, "/revoke", fields, { authorization: basic(NOTES.id) });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "invalid_request", error_description: "token is required." });
    }
    expect(logged.map((fields) => [fields["stage"], fields["reason"]])).toEqual([
      ["revoke", "invalid_request"],
      ["revoke", "invalid_request"],
      ["revoke", "invalid_request"],
    ]);
    expect(ended).toHaveLength(0);
  });

  it("answers 200 for a token issued to another client, and leaves its family live", async () => {
    const refreshToken = await refreshTokenFor();
    const app = surface();
    const response = await post(app, "/revoke", { token: refreshToken }, { authorization: basic(OTHER.id) });
    expect(response.status).toBe(200);
    expect(ended).toHaveLength(0);
    const refresh = await post(
      app,
      "/token",
      { grant_type: "refresh_token", refresh_token: refreshToken, resource: APP_AUDIENCE },
      { authorization: basic(NOTES.id) },
    );
    expect(refresh.status).toBe(200);
  });

  it("refuses a client that fails authentication with 401 and its challenge, under the revoke stage", async () => {
    const app = surface();
    const response = await post(app, "/revoke", { token: "any" }, {
      authorization: `Basic ${Buffer.from(`${NOTES.id}:wrong`).toString("base64")}`,
    });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe('Basic realm="kernel"');
    expect(logged).toEqual([expect.objectContaining({ stage: "revoke", reason: "invalid_client" })]);
  });
});

describe("a token exchange whose subject token the verifier refuses", () => {
  it("is 400 invalid_grant, with one auth_failed carrying the verifier's reason beside its refusal line (OBS-05b)", async () => {
    const refusing = {
      ...tokenDeps,
      verifySubjectToken: async () => {
        throw new InvalidToken("canary-subject-token", "expired");
      },
    } as TokenDeps;
    const response = await post(
      surface(refusing),
      "/token",
      { grant_type: TOKEN_EXCHANGE_GRANT, subject_token: "canary-subject-token", resource: APP_AUDIENCE },
      { authorization: basic(NOTES.id) },
    );
    expect(response.status).toBe(400);
    expect(((await response.json()) as Record<string, unknown>)["error"]).toBe("invalid_grant");
    const correlationId = response.headers.get("x-correlation-id");
    expect(events.filter((event) => event === "auth_failed")).toHaveLength(1);
    expect(events).toEqual(["auth_failed", "kernel.protocol.refused"]);
    expect(logged[0]).toEqual({ surface: "protocol", correlation_id: correlationId, reason: "expired" });
    expect(logged[1]).toMatchObject({ stage: "token", reason: "invalid_grant", correlation_id: correlationId });
    expect(JSON.stringify(logged)).not.toContain("canary");
  });

  it("never answers invalid_grant when the key set is unreachable, and still writes its one auth_failed", async () => {
    const unreachable = {
      ...tokenDeps,
      verifySubjectToken: async () => {
        throw new InvalidToken(undefined, "key_set_unavailable");
      },
    } as TokenDeps;
    const response = await post(
      surface(unreachable),
      "/token",
      { grant_type: TOKEN_EXCHANGE_GRANT, subject_token: "canary-subject-token", resource: APP_AUDIENCE },
      { authorization: basic(NOTES.id) },
    );
    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(((await response.json()) as Record<string, unknown>)["error"]).not.toBe("invalid_grant");
    expect(events.filter((event) => event === "auth_failed")).toHaveLength(1);
    expect(logged[0]).toMatchObject({ surface: "protocol", reason: "key_set_unavailable" });
  });

  it("writes no auth_failed for a refusal that is not an authentication failure", async () => {
    const response = await post(surface(), "/revoke", {}, { authorization: basic(NOTES.id) });
    expect(response.status).toBe(400);
    expect(events).toEqual(["kernel.protocol.refused"]);
  });
});

describe("a kernel failure behind /token and /revoke", () => {
  class StoreDown extends Error {
    override name = "StoreDown";
  }
  const PRESENTED = "Zk3-presented_value-no-shape-knows-9Qx";

  it.each(["/token", "/revoke"])("logs %s's failure once, with its class and none of the values the caller sent (OBS-06, SEC-05)", async (path) => {
    const down = async (): Promise<never> => {
      throw new StoreDown(`no answer for ${PRESENTED} from ${NOTES.id} with ${SECRET}, code ${PRESENTED}`);
    };
    const app = surface({ ...tokenDeps, clients: { findById: down } } as unknown as TokenDeps);
    const response = await post(app, path, { grant_type: "refresh_token", refresh_token: PRESENTED, resource: APP_AUDIENCE }, { authorization: basic(NOTES.id) });
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error: "server_error" });
    expect(events).toEqual(["surface_error", "kernel.protocol.refused"]);
    expect(logged[0]).toEqual({
      surface: "protocol",
      correlation_id: response.headers.get("x-correlation-id"),
      status: 500,
      error_code: "internal_error",
      error_name: "StoreDown",
      error_message: "no answer for [REDACTED] from [REDACTED] with [REDACTED], code [REDACTED]",
    });
  });

  it("writes no second line for a refusal", async () => {
    await post(surface(), "/token", { grant_type: "refresh_token", refresh_token: "unknown" }, { authorization: basic(NOTES.id) });
    expect(events).toEqual(["kernel.protocol.refused"]);
  });
});

describe("a metadata client with no fresh document", () => {
  const throttledResolver: ClientMetadataResolver = {
    config: { origins: [{ origin: "https://client.fixture.test", resource: "notes", audience: APP_AUDIENCE, scopes: ["notes:read"] }] },
    isMetadataClientId: () => true,
    check: () => undefined,
    resolve: async () => {
      throw new ClientMetadataThrottled("client", 42);
    },
    keySet: async () => ({ keys: [] }),
  };

  it("is answered 503 temporarily_unavailable with Retry-After at /token and /revoke", async () => {
    const app = surface({ ...tokenDeps, clientMetadata: { resolver: throttledResolver } });
    const clientId = "https://client.fixture.test/agent.json";
    for (const [path, fields, stage] of [
      ["/token", { grant_type: "refresh_token", client_id: clientId, refresh_token: "any" }, "token"],
      ["/revoke", { client_id: clientId, token: "any" }, "revoke"],
    ] as const) {
      const response = await post(app, path, fields);
      expect(response.status, path).toBe(503);
      expect(response.headers.get("retry-after")).toBe("42");
      expect(((await response.json()) as Record<string, unknown>)["error"]).toBe("temporarily_unavailable");
      expect(logged.at(-1)).toMatchObject({ stage, reason: "client_metadata_throttled" });
    }
  });
});

describe("a refresh while the identity provider gives no answer past the grace", () => {
  it("is answered 503 temporarily_unavailable with Retry-After, logged as account_standing_unavailable, and the token stays live", async () => {
    const refreshToken = await refreshTokenFor();
    let verdict: "unavailable" | "enabled" = "unavailable";
    const app = surface({ ...tokenDeps, accounts: { provider: "fixture", verdict: async () => verdict } });
    const redeem = () =>
      post(app, "/token", { grant_type: "refresh_token", refresh_token: refreshToken, resource: APP_AUDIENCE }, { authorization: basic(NOTES.id) });
    const refused = await redeem();
    expect(refused.status).toBe(503);
    expect(refused.headers.get("retry-after")).toBe(String(ACCOUNT_STANDING_RETRY_AFTER_SECONDS));
    expect(((await refused.json()) as Record<string, unknown>)["error"]).toBe("temporarily_unavailable");
    expect(logged.at(-1)).toMatchObject({ stage: "token", reason: "account_standing_unavailable" });
    verdict = "enabled";
    expect((await redeem()).status).toBe(200);
  });
});
