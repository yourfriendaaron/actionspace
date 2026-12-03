/**
 * `createTestTokens` (`./testing`): the tokens an app test takes in place of a
 * mocked verifier (`SEC-27`). The verifier it hands back is the real one, so a
 * good token builds a context and each bad one is refused for its own reason.
 */
import { describe, expect, it } from "vitest";
import { JWT_LIFETIME_CEILINGS, createKernelVerifier } from "../src/jwt.js";
import { captureLogger, createTestTokens } from "../src/testing.js";
import { silentLogger } from "./helpers.js";

describe("createTestTokens", () => {
  it("mints a token the real verifier accepts, with the claims the test names", async () => {
    const tokens = await createTestTokens();
    const ctx = await tokens.verifier(silentLogger).verify(await tokens.mint({ sub: "usr_alice", scopes: ["crm:read"] }), "fresh");
    expect(ctx.principal).toEqual({ sub: "usr_alice", type: "user" });
    expect(ctx.scopes).toEqual(["crm:read"]);
    expect(ctx.token.iss).toBe(tokens.issuer);
    expect(ctx.token.aud).toBe(tokens.audience);
  });

  it("gives every token its own jti and defaults that pass", async () => {
    const tokens = await createTestTokens({ issuer: "https://os.acme.com", audience: "https://crm.acme.com" });
    const verifier = tokens.verifier(silentLogger);
    const [a, b] = await Promise.all([verifier.verify(await tokens.mint(), "fresh"), verifier.verify(await tokens.mint(), "fresh")]);
    expect(a.principal.sub).toBe("usr_test");
    expect(a.token.jti).not.toBe(b.token.jti);
    expect(a.token.iss).toBe("https://os.acme.com");
  });

  it("issues a default lifetime inside both JWT-05 ceilings", async () => {
    const tokens = await createTestTokens();
    // real time: the mint stamps the token on the wall clock, a minute inside the ceiling, and the case bounds it by its own earlier read.
    const before = Math.floor(Date.now() / 1000);
    // Read through the real verifier, which holds the token to the ceiling of its principal type.
    for (const principal_type of ["user", "service"]) {
      const ctx = await tokens.verifier(silentLogger).verify(await tokens.mint({ principal_type }), "fresh");
      expect(ctx.token.exp - before).toBeGreaterThan(0);
      expect(ctx.token.exp - before).toBeLessThanOrEqual(Math.min(JWT_LIFETIME_CEILINGS.user_access, JWT_LIFETIME_CEILINGS.service_access));
    }
  });

  it("mints a token signed by a key the verifier does not hold, which is refused", async () => {
    const tokens = await createTestTokens();
    const logger = captureLogger();
    await expect(tokens.verifier(logger).verify(await tokens.mintWithWrongKey(), "fresh")).rejects.toMatchObject({ code: "invalid_token" });
    logger.expectEvent("token_verification_failed", { reason: "signature_invalid" });
  });

  it("lets a test mint an expired token or one for another app, each refused", async () => {
    const tokens = await createTestTokens();
    const now = Math.floor(Date.now() / 1000);
    const cases: [Record<string, unknown>, string, Record<string, string>][] = [
      [{ iat: now - 600, exp: now - 300 }, "token_verification_failed", { reason: "expired" }],
      [{ aud: "https://billing.test" }, "token_verification_failed", { reason: "claims_invalid" }],
      [{ principal_type: "robot" }, "token_claims_invalid", { reason: "principal_type_invalid" }],
    ];
    for (const [claims, event, fields] of cases) {
      const logger = captureLogger();
      await expect(tokens.verifier(logger).verify(await tokens.mint(claims), "fresh")).rejects.toMatchObject({ code: "invalid_token" });
      logger.expectEvent(event, fields);
    }
  });

  it("makes a key no other call trusts", async () => {
    const [mine, theirs] = await Promise.all([createTestTokens(), createTestTokens()]);
    await expect(theirs.verifier(silentLogger).verify(await mine.mint(), "fresh")).rejects.toMatchObject({ code: "invalid_token" });
  });

  it("serves the key to a verifier the test builds itself", async () => {
    const tokens = await createTestTokens();
    const verifier = createKernelVerifier({ issuer: tokens.issuer, audience: tokens.audience, jwksUri: tokens.jwksUri, logger: silentLogger });
    expect((await verifier.verify(await tokens.mint({ principal_type: "service" }), "fresh")).principal.type).toBe("service");
  });
});
