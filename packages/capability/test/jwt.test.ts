/**
 * The verifier threads the claim status (`AUTHZ-08`'s second trigger) onto the
 * context; `jwt.ts` is the only mint of an `AuthzContext`. The JWKS endpoint is
 * an in-process stub, and two `JWT-06` checks prove the fixture verifies for real.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { KERNEL_ALGORITHMS, createKernelVerifier } from "../src/jwt.js";
import { silentLogger } from "./helpers.js";

/** `jose`'s own key type: `CryptoKey` is a DOM name not in `lib`, and `KeyObject` is runtime-dependent. */
type SigningKey = Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];

const ISSUER = "https://os.acme.com";
const AUDIENCE = "https://crm.acme.com";
const JWKS_URI = "https://os.acme.com/.well-known/jwks.json";

let privateKey: SigningKey;
let jwksBody: string;
const realFetch = globalThis.fetch;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256", { extractable: true });
  privateKey = pair.privateKey;
  const jwk = await exportJWK(pair.publicKey);
  jwksBody = JSON.stringify({ keys: [{ ...jwk, kid: "k1", alg: "RS256", use: "sig" }] });
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

function serveJwks(): void {
  globalThis.fetch = (async () =>
    new Response(jwksBody, { headers: { "content-type": "application/json" } })) as typeof fetch;
}

async function mint(claims: Record<string, unknown> = {}): Promise<string> {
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
    .setIssuedAt(typeof claims["iat"] === "number" ? claims["iat"] : undefined)
    // Inside `JWT-05`'s 15-minute user ceiling.
    .setExpirationTime("10m")
    .sign(privateKey);
}

function verifier() {
  serveJwks();
  return createKernelVerifier({ logger: silentLogger, issuer: ISSUER, audience: AUDIENCE, jwksUri: JWKS_URI });
}

describe("the fixture verifies rather than waves through", () => {
  it("builds a context from a good token", async () => {
    // A verifier that rejected everything would pass every refusal below.
    // Only Date is faked, so the JWKS fetch still runs.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-10-20T12:00:00.000Z") });
    const iat = Date.parse("2026-10-20T11:59:55.000Z") / 1000;
    const token = await mint({ iat });
    const ctx = await verifier().verify(token, "fresh").finally(() => vi.useRealTimers());
    expect(ctx.principal).toEqual({ sub: "usr_alice", type: "user" });
    expect(ctx.scopes).toEqual(["crm:read"]);
    expect(ctx.token.jti).toBe("tok_real_01");
    // The kernel's subject-token exchange compares this against a person's session cut-off.
    expect(ctx.token.iat).toBe(iat);
  });

  it("refuses a token minted for another app (JWT-06 step 4)", async () => {
    const token = await new SignJWT({
      sub: "usr_alice",
      jti: "t",
      principal_type: "user",
      roles: [],
      scopes: [],
    })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(ISSUER)
      .setAudience("https://billing.acme.com")
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(privateKey);
    await expect(verifier().verify(token, "fresh")).rejects.toMatchObject({
      code: "invalid_token",
    });
  });

  it("refuses a token from another issuer (JWT-06 step 3)", async () => {
    const token = await new SignJWT({
      sub: "usr_alice",
      jti: "t",
      principal_type: "user",
      roles: [],
      scopes: [],
    })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer("https://evil.example")
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(privateKey);
    await expect(verifier().verify(token, "fresh")).rejects.toMatchObject({
      code: "invalid_token",
    });
  });
});

describe("the claim status reaches the context (AUTHZ-08's carve-out)", () => {
  // "degraded": re-resolution failed on a valid token (`IDN-09` lets claims stand until `exp`); a verifier
  // hardcoding `"fresh"` fails open.
  it.each(["fresh", "degraded"] as const)('records "%s" when the caller says so', async (status) => {
    const ctx = await verifier().verify(await mint(), status);
    expect(ctx.claims).toBe(status);
  });

  it("does not read the answer out of the token", async () => {
    // A `claims` payload claim must not decide this, or a token asserts its own freshness.
    const ctx = await verifier().verify(await mint({ claims: "fresh" }), "degraded");
    expect(ctx.claims).toBe("degraded");
  });

  it("carries the same status under delegation", async () => {
    // Delegation rebuilds the effective principal, the one branch that could drop a field.
    const ctx = await verifier().verify(
      await mint({ act: { sub: "usr_bob", principal_type: "user" } }),
      "degraded",
    );
    expect(ctx.acting_for.sub).toBe("usr_bob");
    expect(ctx.claims).toBe("degraded");
  });
});

/**
 * `JWT-02`'s kernel-to-app set, pinned as a value: `jose` refuses `none` and
 * selects keys by `alg`, so a behavioural test cannot see a widened set.
 * `KERNEL_ALGORITHMS` is the verifier's whole algorithm policy.
 */
describe("the pinned algorithm set (JWT-02, SEC-03)", () => {
  it("is exactly the two algorithms the contract names", () => {
    // `SEC-03`: no symmetric algorithm beside them (algorithm confusion) and no `none` (the same attack).
    expect([...KERNEL_ALGORITHMS]).toEqual(["RS256", "EdDSA"]);
  });
});

describe("the six required standard claims (JWT-03)", () => {
  it("refuses a token carrying no iat", async () => {
    // No `.setIssuedAt()`: `iat` is mandatory (`KernelJwtClaimsSchema`), and `JWT-05`'s ceiling is computed from it.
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
      .setExpirationTime("10m")
      .sign(privateKey);

    await expect(verifier().verify(token, "fresh")).rejects.toMatchObject({
      code: "invalid_token",
    });
  });

  it("still refuses one dated in the future", async () => {
    // The presence check must precede the skew check, not replace it.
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
      .setIssuedAt(Math.floor(Date.now() / 1000) + 600)
      // Inside the ceiling, so only the future `iat` is under test.
      .setExpirationTime("15m")
      .sign(privateKey);

    await expect(verifier().verify(token, "fresh")).rejects.toMatchObject({
      code: "invalid_token",
    });
  });
});
