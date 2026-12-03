/**
 * The mint and scope guards (`JWT-17`, `JWT-05`): every refusal in
 * `mintToken`, the scope intersection, and the lifetime bounds, as one table
 * each. `notes:owner` is the fixture's human-only scope.
 */
import type { MintTokenInput } from "../src/identity/claims.js";
import { APP_AUDIENCE, configureFixtureIdentity } from "./identity-fixture.js";
import { LIFETIME_CEILING_SECONDS, MintError, assertLifetime, mintToken, resolveScopes } from "../src/identity/claims.js";
import { fixtureSigningKey } from "./client-metadata-fixture.js";
import { beforeEach, describe, expect, it } from "vitest";

const ISSUER = "https://kernel.fixture.test";

let signing: Awaited<ReturnType<typeof fixtureSigningKey>>;

/** A user mint that passes every guard. */
function userMint(overrides: Partial<MintTokenInput> = {}): MintTokenInput {
  return {
    signingKey: signing.material,
    audience: APP_AUDIENCE,
    subject: "usr_01CLAIMSPERSON",
    principalType: "user",
    scopes: ["notes:read"],
    issuanceCeiling: ["notes:read", "notes:write"],
    email: "person@fixture.test",
    issuer: ISSUER,
    ...overrides,
  };
}

/**
 * A delegated service mint that passes every guard. The person's `email`
 * default is dropped rather than set to `undefined`: an optional key either
 * holds a value or is absent, and `mintToken` reads both the same way.
 */
function delegatedMint(overrides: Partial<MintTokenInput> = {}): MintTokenInput {
  const { email, ...rest } = overrides;
  const { email: _persons, ...input } = userMint({
    subject: "app_01CLAIMSAGENT",
    principalType: "service",
    act: { sub: "usr_01CLAIMSPERSON", principal_type: "user" },
    actingGrant: ["notes:read"],
    ...rest,
  });
  return email === undefined ? input : { ...input, email };
}

/** A service's own token: no `act`, no acting grant, `scopes` within its ceiling. */
function ownServiceMint(scopes: string[]): MintTokenInput {
  const { act: _act, actingGrant: _grant, ...mint } = delegatedMint({ scopes, issuanceCeiling: scopes });
  return mint;
}

/** A user mint with the `email` key absent, not merely empty. */
function userMintWithoutEmail(): MintTokenInput {
  const { email: _absent, ...mint } = userMint();
  return mint;
}

/** A delegated mint carrying `act` but no `actingGrant` key at all. */
function delegatedMintWithoutActingGrant(): MintTokenInput {
  const { actingGrant: _absent, ...mint } = delegatedMint();
  return mint;
}

beforeEach(async () => {
  configureFixtureIdentity();
  signing = await fixtureSigningKey();
});

describe("mintToken's guards", () => {
  // Each input is built inside its test: the signing key exists only once
  // `beforeEach` has run, and a describe body runs before any hook.
  const refusals: [string, () => MintTokenInput, RegExp][] = [
    ["a user without email", () => userMintWithoutEmail(), /email/],
    ["a user with an empty email", () => userMint({ email: "" }), /email/],
    ["a service with email", () => delegatedMint({ email: "agent@fixture.test" }), /email/],
    ["a token acting for itself", () => delegatedMint({ act: { sub: "app_01CLAIMSAGENT", principal_type: "service" } }), /act for itself/],
    ["an act claim without the acting grant", () => delegatedMintWithoutActingGrant(), /actingGrant/],
    ["a mint without a ceiling", () => delegatedMint({ issuanceCeiling: undefined as unknown as string[] }), /ceiling/],
    ["a human-only scope to a service", () => delegatedMint({ scopes: ["notes:owner"], actingGrant: ["notes:owner"], issuanceCeiling: ["notes:owner"] }), /human-only/],
    ["a kernel admin-only scope to a service's own token", () => ownServiceMint(["kernel:grant.write"]), /no machine may hold/],
    ["a scope outside the vocabulary to a service's own token", () => ownServiceMint(["other:read"]), /no machine may hold/],
    ["a scope above the issuance ceiling", () => userMint({ scopes: ["notes:write", "kernel:audit.read"] }), /issuance ceiling/],
    ["a scope outside the acting grant", () => delegatedMint({ scopes: ["notes:read", "notes:write"] }), /acting principal's grant/],
    ["a non-positive lifetime", () => userMint({ lifetimeSeconds: 0 }), /lifetimeSeconds/],
  ];

  for (const [caseName, makeInput, message] of refusals) {
    it(`refuses ${caseName}`, async () => {
      await expect(mintToken(makeInput()), caseName).rejects.toThrow(MintError);
      await expect(mintToken(makeInput()), caseName).rejects.toThrow(message);
    });
  }

  it("carries the acting grant's bounds and the person as the effective principal", async () => {
    const { claims } = await mintToken(delegatedMint());
    expect(claims["scopes"]).toEqual(["notes:read"]);
    expect(claims["act"]).toEqual({ sub: "usr_01CLAIMSPERSON", principal_type: "user" });
    expect(claims["principal_type"]).toBe("service");
    expect("email" in claims).toBe(false);
  });

  it("clamps a lifetime above the ceiling and honours one below it", async () => {
    const clamped = await mintToken(userMint({ lifetimeSeconds: LIFETIME_CEILING_SECONDS.user_access + 3_600 }));
    expect(Number(clamped.claims["exp"]) - Number(clamped.claims["iat"])).toBe(LIFETIME_CEILING_SECONDS.user_access);
    const asked = await mintToken(userMint({ lifetimeSeconds: 60 }));
    expect(Number(asked.claims["exp"]) - Number(asked.claims["iat"])).toBe(60);
    const defaulted = await mintToken(userMint());
    expect(Number(defaulted.claims["exp"]) - Number(defaulted.claims["iat"])).toBe(LIFETIME_CEILING_SECONDS.user_access);
  });
});

describe("resolveScopes", () => {
  it("requires an issuance ceiling", () => {
    expect(() =>
      resolveScopes({
        requested: ["notes:read"],
        effectivePrincipalGrant: ["notes:read"],
        issuanceCeiling: undefined as unknown as string[],
      }),
    ).toThrow(/ceiling/);
  });

  it("intersects requested, effective grant, ceiling and acting grant in the requested order, deduplicated", () => {
    expect(
      resolveScopes({
        requested: ["notes:write", "notes:read", "notes:write", "notes:owner", "kernel:audit.read"],
        effectivePrincipalGrant: ["notes:read", "notes:write", "notes:owner"],
        issuanceCeiling: ["notes:read", "notes:write"],
        actingClientGrant: ["notes:write", "notes:read"],
      }),
    ).toEqual(["notes:write", "notes:read"]);
  });

  it("bounds by the acting grant only when one is given", () => {
    const input = {
      requested: ["notes:read", "notes:write"] as const,
      effectivePrincipalGrant: ["notes:read", "notes:write"] as const,
      issuanceCeiling: ["notes:read", "notes:write"] as const,
    };
    expect(resolveScopes({ ...input, actingClientGrant: ["notes:read"] })).toEqual(["notes:read"]);
    expect(resolveScopes(input)).toEqual(["notes:read", "notes:write"]);
  });
});

describe("assertLifetime", () => {
  const issuedAt = new Date("2026-10-20T12:00:00.000Z");

  it("accepts a lifetime at the ceiling and refuses one second past it", () => {
    const kind = "user_access" as const;
    expect(() =>
      assertLifetime(kind, issuedAt, new Date(issuedAt.getTime() + LIFETIME_CEILING_SECONDS[kind] * 1000)),
    ).not.toThrow();
    expect(() =>
      assertLifetime(kind, issuedAt, new Date(issuedAt.getTime() + (LIFETIME_CEILING_SECONDS[kind] + 1) * 1000)),
    ).toThrow(/exceeds the .* ceiling/);
  });

  it("refuses a non-positive or non-finite lifetime", () => {
    for (const expiresAt of [issuedAt, new Date(issuedAt.getTime() - 1_000), new Date("nonsense")]) {
      expect(() => assertLifetime("authorization_code", issuedAt, expiresAt)).toThrow(/after issued_at/);
    }
  });
});
