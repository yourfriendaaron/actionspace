/**
 * The Entra adapter against a fixture issuer, with no network: the JWKS is
 * served by a fetch the test holds. People are keyed on `(tid, oid)`, the
 * issuer is checked per token against the tenant allow-list, and an unknown
 * `kid` refetches the key set once the cooldown has passed. The `"object"`
 * subject pins the behaviour of a kernel whose people are keyed on `oid`.
 */

import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type { CryptoKey, JWK, JWTPayload } from "jose";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createEntraVerifier,
  entraIssuerFor,
  GUEST_UPN_MARKER,
  SignInRefused,
  SignInVerificationFailed,
} from "../src/adapters/entra/verify.js";
import type { EntraVerifierConfig } from "../src/adapters/entra/verify.js";

const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";
const AUDIENCE = "api://kernel-fixture";
const DOMAIN = "example.com";
const JWKS_URI = "https://login.fixture.test/keys";

interface FixtureKey {
  kid: string;
  privateKey: CryptoKey;
  jwk: JWK;
}

async function fixtureKey(kid: string): Promise<FixtureKey> {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid, alg: "RS256", use: "sig" };
  return { kid, privateKey, jwk };
}

let keyA: FixtureKey;
let keyB: FixtureKey;

beforeAll(async () => {
  keyA = await fixtureKey("kid-a");
  keyB = await fixtureKey("kid-b");
});

afterEach(() => {
  vi.useRealTimers();
});

/** A JWKS endpoint the test controls: what it publishes, and how often it was read. */
function fixtureJwks(published: FixtureKey[]) {
  const state = { keys: published, fetches: 0 };
  const fetch = async (url: string): Promise<Response> => {
    expect(url).toBe(JWKS_URI);
    state.fetches += 1;
    return new Response(JSON.stringify({ keys: state.keys.map((key) => key.jwk) }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { state, fetch };
}

async function token(key: FixtureKey, claims: JWTPayload, issuer = entraIssuerFor(TENANT_A)): Promise<string> {
  return new SignJWT({
    oid: "oid-chloe",
    tid: TENANT_A,
    preferred_username: `chloe@${DOMAIN}`,
    name: "Chloe",
    ...claims,
  })
    .setProtectedHeader({ alg: "RS256", kid: key.kid })
    .setIssuer(issuer)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(key.privateKey);
}

function verifier(fetch: EntraVerifierConfig["fetch"], overrides: Partial<EntraVerifierConfig> = {}) {
  return createEntraVerifier({
    tenants: [{ id: TENANT_A }],
    audience: AUDIENCE,
    allowedEmailDomain: DOMAIN,
    jwksUri: JWKS_URI,
    ...(fetch === undefined ? {} : { fetch }),
    ...overrides,
  });
}

async function reasonOf(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(SignInVerificationFailed);
  return (error as SignInVerificationFailed).signInReason;
}

describe("the Entra adapter keys a person on (tid, oid)", () => {
  it("keys the person on the tenant and object id, never sub or email", async () => {
    const { fetch } = fixtureJwks([keyA]);
    const identity = await verifier(fetch)(await token(keyA, { sub: "pairwise-sub" }));
    expect(identity).toEqual({ idpSub: `${TENANT_A}:oid-chloe`, email: `chloe@${DOMAIN}`, displayName: "Chloe" });
  });

  // The token's name is kept as any person's name is: control and format characters go, cut to 200 code points.
  it("keeps the token's name as a person's name", async () => {
    const { fetch } = fixtureJwks([keyA]);
    const named = async (name: string) => (await verifier(fetch)(await token(keyA, { name }))).displayName;
    expect(await named("Chloe\u202E  Example")).toBe("Chloe Example");
    expect(await named("\u200B")).toBeUndefined();
    expect(await named(`${"a".repeat(199)}\u{1F600}tail`)).toBe(`${"a".repeat(199)}\u{1F600}`);
  });

  it("keys the same oid in two tenants as two people", async () => {
    const { fetch } = fixtureJwks([keyA]);
    const verify = verifier(fetch, { tenants: [{ id: TENANT_A }, { id: TENANT_B }] });
    const inA = await verify(await token(keyA, {}));
    const inB = await verify(await token(keyA, { tid: TENANT_B }, entraIssuerFor(TENANT_B)));
    expect(inA.idpSub).not.toBe(inB.idpSub);
    expect(inB.idpSub).toBe(`${TENANT_B}:oid-chloe`);
  });

  it("refuses a token with no tid as carrying no stable subject", async () => {
    const { fetch } = fixtureJwks([keyA]);
    expect(await reasonOf(verifier(fetch)(await token(keyA, { tid: undefined })))).toBe("missing_subject");
  });

  it("refuses a token with no oid", async () => {
    const { fetch } = fixtureJwks([keyA]);
    expect(await reasonOf(verifier(fetch)(await token(keyA, { oid: undefined })))).toBe("missing_subject");
  });

  it("keys on oid alone under the object subject, with one tenant and no tid needed", async () => {
    const { fetch } = fixtureJwks([keyA]);
    const verify = verifier(fetch, { stableSubject: "object" });
    expect((await verify(await token(keyA, { tid: undefined }))).idpSub).toBe("oid-chloe");
    expect((await verify(await token(keyA, {}))).idpSub).toBe("oid-chloe");
    expect(() => verifier(fetch, { stableSubject: "object", tenants: [{ id: TENANT_A }, { id: TENANT_B }] })).toThrow(
      /exactly one tenant/,
    );
  });
});

describe("the Entra adapter checks the issuer on every token against the tenant allow-list", () => {
  it("refuses a token another tenant issued", async () => {
    const { fetch } = fixtureJwks([keyA]);
    const foreign = await token(keyA, { tid: TENANT_B }, entraIssuerFor(TENANT_B));
    expect(await reasonOf(verifier(fetch)(foreign))).toBe("issuer_mismatch");
  });

  it("refuses a tid that contradicts the issuer the token carries, under either subject", async () => {
    const { fetch } = fixtureJwks([keyA]);
    const contradicting = await token(keyA, { tid: TENANT_B });
    expect(await reasonOf(verifier(fetch)(contradicting))).toBe("issuer_mismatch");
    expect(await reasonOf(verifier(fetch, { stableSubject: "object" })(contradicting))).toBe("issuer_mismatch");
  });

  it("refuses the multi-tenant endpoints as tenants or issuers", () => {
    const { fetch } = fixtureJwks([keyA]);
    for (const id of ["common", "organizations", "consumers", "Common"]) {
      expect(() => verifier(fetch, { tenants: [{ id }] })).toThrow(/not a tenant/);
    }
    expect(() =>
      verifier(fetch, { tenants: [{ id: TENANT_A, issuer: "https://login.microsoftonline.com/organizations/v2.0" }] }),
    ).toThrow(/not a tenant/);
    expect(() => verifier(fetch, { tenants: [] })).toThrow(/no tenant/);
  });

  it("refuses a token for another audience", async () => {
    const { fetch } = fixtureJwks([keyA]);
    const other = await new SignJWT({ oid: "oid-chloe", tid: TENANT_A, preferred_username: `chloe@${DOMAIN}` })
      .setProtectedHeader({ alg: "RS256", kid: keyA.kid })
      .setIssuer(entraIssuerFor(TENANT_A))
      .setAudience("api://another-app")
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(keyA.privateKey);
    expect(await reasonOf(verifier(fetch)(other))).toBe("audience_mismatch");
  });
});

describe("the Entra adapter refetches its key set on an unknown kid", () => {
  it("fetches once, then again for a kid it does not hold once the cooldown has passed", async () => {
    const jwks = fixtureJwks([keyA]);
    const verify = verifier(jwks.fetch, { jwksCooldownMs: 1_000 });
    await verify(await token(keyA, {}));
    expect(jwks.state.fetches).toBe(1);

    // The provider rotates to a key this process has never seen.
    jwks.state.keys = [keyA, keyB];
    vi.useFakeTimers({ now: Date.now() + 2_000, toFake: ["Date"] });
    const identity = await verify(await token(keyB, {}));
    expect(identity.idpSub).toBe(`${TENANT_A}:oid-chloe`);
    expect(jwks.state.fetches).toBe(2);
  });

  it("refuses an unknown kid within the cooldown without refetching", async () => {
    const jwks = fixtureJwks([keyA]);
    const verify = verifier(jwks.fetch);
    await verify(await token(keyA, {}));
    jwks.state.keys = [keyA, keyB];
    expect(await reasonOf(verify(await token(keyB, {})))).toBe("jwks_unavailable");
    expect(jwks.state.fetches).toBe(1);
  });

  it("reads an unreachable key set as jwks_unavailable", async () => {
    const verify = verifier(async () => new Response("down", { status: 503 }));
    expect(await reasonOf(verify(await token(keyA, {})))).toBe("jwks_unavailable");
  });
});

describe("the Entra adapter's guest and domain gate", () => {
  it("refuses a guest by the marker before the domain, naming only the domain", async () => {
    const { fetch } = fixtureJwks([keyA]);
    const guest = await token(keyA, { preferred_username: `mallory_evil.test${GUEST_UPN_MARKER}@${DOMAIN}`, uti: "uti-1" });
    const error = await verifier(fetch)(guest).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(SignInRefused);
    expect((error as SignInRefused).refusal).toEqual({
      reason: "guest_marker",
      idpSub: `${TENANT_A}:oid-chloe`,
      emailDomain: DOMAIN,
      providerTokenId: "uti-1",
    });
  });

  it("refuses any present address claim outside the domain", async () => {
    const { fetch } = fixtureJwks([keyA]);
    const foreign = await token(keyA, { upn: "chloe@elsewhere.test" });
    const error = await verifier(fetch)(foreign).catch((thrown: unknown) => thrown);
    expect((error as SignInRefused).refusal.reason).toBe("foreign_domain");
    // A directory admin can set a mail value whose local part is another address; it passed the suffix test alone.
    const nested = await token(keyA, { email: `ada@elsewhere.test@${DOMAIN}` });
    expect(((await verifier(fetch)(nested).catch((thrown: unknown) => thrown)) as SignInRefused).refusal.reason).toBe(
      "foreign_domain",
    );
    const bare = await token(keyA, { preferred_username: `@${DOMAIN}` });
    expect(((await verifier(fetch)(bare).catch((thrown: unknown) => thrown)) as SignInRefused).refusal.reason).toBe(
      "foreign_domain",
    );
  });
});
