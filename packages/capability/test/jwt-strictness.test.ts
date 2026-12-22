/**
 * The verifier enforces the declared claim set and lifetimes (`JWT-05`: 15
 * minutes user, 5 service), requires `roles`/`scopes`, refuses a non-object
 * `act`, and gives every refusal one generic detail. `JWT-03`, `JWT-04`,
 * `JWT-05`, `JWT-07`. Signature pinning (`JWT-02`) is in `jwt.test.ts`.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { JWT_LIFETIME_CEILINGS, createKernelVerifier } from "../src/jwt.js";
import { problemDetails } from "../src/index.js";

type SigningKey = Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];

const NOW = new Date("2026-10-20T12:00:00.000Z");
const ISSUER = "https://os.acme.com";
const AUDIENCE = "https://crm.acme.com";
const JWKS_URI = "https://os.acme.com/.well-known/jwks.json";

/** `JWT-07`: one detail for every failure. */
const GENERIC = "The token could not be verified.";

interface LogRecord {
  event: string;
  fields: Record<string, string | number | boolean>;
}

let privateKey: SigningKey;
let jwksBody: string;
const realFetch = globalThis.fetch;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256", { extractable: true });
  privateKey = pair.privateKey;
  const jwk = await exportJWK(pair.publicKey);
  jwksBody = JSON.stringify({ keys: [{ ...jwk, kid: "k1", alg: "RS256", use: "sig" }] });
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
});

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.useRealTimers();
});

function serveJwks(): void {
  globalThis.fetch = (async () =>
    new Response(jwksBody, { headers: { "content-type": "application/json" } })) as typeof fetch;
}

function verifier(logs?: LogRecord[]) {
  serveJwks();
  return createKernelVerifier({
    issuer: ISSUER,
    audience: AUDIENCE,
    jwksUri: JWKS_URI,
    logger: {
      internal: (event: string, fields: Record<string, string | number | boolean>) => {
        logs?.push({ event, fields });
      },
    },
  });
}

/** A token valid except for the caller's overrides: inside both ceilings, with `roles`/`scopes` (`JWT-04`). */
async function mint(
  claims: Record<string, unknown> = {},
  lifetime = "10m",
): Promise<string> {
  return new SignJWT({
    sub: "usr_alice",
    jti: "tok_real_01",
    principal_type: "user",
    roles: [],
    scopes: ["crm:read"],
    ...claims,
  })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(lifetime)
    .sign(privateKey);
}

describe("JWT-05 lifetimes are enforced inside verification", () => {
  const { user_access: user, service_access: service } = JWT_LIFETIME_CEILINGS;

  it("exports the contract's ceilings: 15 minutes user, 5 service", () => {
    expect(JWT_LIFETIME_CEILINGS).toMatchObject({ user_access: 15 * 60, service_access: 5 * 60 });
    expect(Object.isFrozen(JWT_LIFETIME_CEILINGS)).toBe(true);
  });

  it("accepts a user token exactly at its ceiling", async () => {
    const ctx = await verifier().verify(await mint({}, `${user}s`), "fresh");
    expect(ctx.principal).toMatchObject({ sub: "usr_alice", type: "user" });
  });

  it("accepts a service token exactly at its ceiling", async () => {
    const ctx = await verifier().verify(
      await mint({ principal_type: "service" }, `${service}s`),
      "fresh",
    );
    expect(ctx.principal.type).toBe("service");
  });

  it.each([
    ["a user token a second over its ceiling", "user", `${user + 1}s`],
    ["a correctly signed one-day user token", "user", "1d"],
    ["a service token a second over its ceiling", "service", `${service + 1}s`],
  ])("refuses %s", async (_name, principal_type, lifetime) => {
    await expect(verifier().verify(await mint({ principal_type }, lifetime), "fresh")).rejects.toMatchObject({
      code: "invalid_token",
      detail: GENERIC,
    });
  });
});

describe("JWT-05: a token expires after it is issued", () => {
  it("refuses an exp before the iat, both inside the clock skew", async () => {
    const now = Math.floor(NOW.getTime() / 1000);
    const token = await new SignJWT({ sub: "usr_alice", jti: "tok_real_01", principal_type: "user", roles: [], scopes: [] })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt(now + 50)
      .setExpirationTime(now + 40)
      .sign(privateKey);
    const logs: LogRecord[] = [];
    await expect(verifier(logs).verify(token, "fresh")).rejects.toMatchObject({ code: "invalid_token", detail: GENERIC });
    expect(logs.find((line) => line.event === "token_claims_invalid")?.fields.reason).toBe("exp_before_iat");
  });
});

describe("JWT-03 and JWT-06 step 6: sub, exp and principal_type", () => {
  it("refuses a token with no sub claim", async () => {
    await expect(verifier().verify(await mint({ sub: undefined }), "fresh")).rejects.toMatchObject({
      code: "invalid_token",
      detail: GENERIC,
    });
  });

  it("refuses a token with no exp claim", async () => {
    const token = await new SignJWT({ sub: "usr_alice", jti: "tok_real_01", principal_type: "user", roles: [], scopes: [] })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .sign(privateKey);
    await expect(verifier().verify(token, "fresh")).rejects.toMatchObject({ code: "invalid_token", detail: GENERIC });
  });

  it.each([undefined, "admin", "", 7, ["user"], null])("refuses principal_type %j", async (principal_type) => {
    await expect(verifier().verify(await mint({ principal_type }), "fresh")).rejects.toMatchObject({
      code: "invalid_token",
      detail: GENERIC,
    });
  });
});

describe("JWT-04 required platform claims", () => {
  // `AUD-06a`: an authenticated token must carry a `jti`; `null` is the operator bootstrap's alone (`AUD-06d`).
  it.each([
    ["no roles claim", { roles: undefined }],
    ["no scopes claim", { scopes: undefined }],
    ["no jti claim", { jti: undefined }],
    ["a roles claim that is not all strings", { roles: ["crm.user", 7] }],
    ["a scopes claim that is not an array", { scopes: "crm:read" }],
    ["an email claim on a service principal", { principal_type: "service", email: "svc@acme.com" }],
  ])("refuses a token with %s", async (_name, claims) => {
    await expect(verifier().verify(await mint(claims), "fresh")).rejects.toMatchObject({
      code: "invalid_token",
      detail: GENERIC,
    });
  });
});

describe("JWT-04 the act claim's declared shape", () => {
  it("accepts a correctly shaped act and builds the effective principal", async () => {
    const ctx = await verifier().verify(
      await mint({ act: { sub: "usr_bob", principal_type: "user" } }),
      "fresh",
    );
    expect(ctx.acting_for).toEqual({ sub: "usr_bob", type: "user" });
  });

  // A string or null `act` is refused, never read as undelegated.
  it.each([
    ["a string-valued act", "usr_bob"],
    ["a null act", null],
    ["an act missing its principal_type", { sub: "usr_bob" }],
    ["an act missing its sub", { principal_type: "user" }],
  ])("refuses %s", async (_name, act) => {
    await expect(verifier().verify(await mint({ act }), "fresh")).rejects.toMatchObject({
      code: "invalid_token",
      detail: GENERIC,
    });
  });
});

describe("JWT-07: one generic detail, diagnostics in the log", () => {
  it("does not distinguish expiry in the rendered response", async () => {
    const now = Math.floor(NOW.getTime() / 1000);
    const token = await new SignJWT({
      sub: "usr_alice",
      jti: "tok_real_01",
      principal_type: "user",
      roles: [],
      scopes: ["crm:read"],
    })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt(now - 1200)
      .setExpirationTime(now - 10)
      .sign(privateKey);

    const err = await verifier()
      .verify(token, "fresh")
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "invalid_token", detail: GENERIC });

    const env = problemDetails({ err, correlation_id: "cor_1", typeBaseUri: "https://acme.com/errors" });
    expect(env.status).toBe(401);
    expect(env.detail).toBe(GENERIC);
    expect(JSON.stringify(env)).not.toContain("expir");
  });

  it("logs the refusal reason and only the loggable identifiers", async () => {
    const logs: LogRecord[] = [];
    await verifier(logs)
      .verify(await mint({}, "1d"), "fresh")
      .catch(() => undefined);

    const entry = logs.find((l) => l.event === "token_claims_invalid");
    expect(entry?.fields.reason).toBe("lifetime_exceeded");
    // `JWT-08`: `sub` and `jti` are loggable identifiers and nothing else is.
    expect(entry?.fields.jti).toBe("tok_real_01");
    expect(entry?.fields.sub).toBe("usr_alice");
    expect(JSON.stringify(logs)).not.toContain("crm:read");
  });

  it("carries the request's correlation id on both failure log lines", async () => {
    const logs: LogRecord[] = [];
    const v = verifier(logs);
    await v.verify(await mint({}, "1d"), "fresh", { correlation_id: "cor_req" }).catch(() => undefined);
    await v.verify("not.a.jwt", "fresh", { correlation_id: "cor_req" }).catch(() => undefined);
    expect(logs.map((l) => [l.event, l.fields.correlation_id])).toEqual([
      ["token_claims_invalid", "cor_req"],
      ["token_verification_failed", "cor_req"],
    ]);
  });
});
