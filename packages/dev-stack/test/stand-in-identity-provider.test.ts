/**
 * The stand-in identity provider's protocol (`contracts/guides/environments.md`
 * "The local real stack"): one full authorization-code-with-PKCE flow verified against the served
 * JWKS, then each refusal: at start, at the authorize endpoint and at the token
 * endpoint.
 */
import { createHash, randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRemoteJWKSet, decodeProtectedHeader, jwtVerify } from "jose";
import { loadEnvironmentManifest } from "@yourfriendaaron/capability";
import type { EnvironmentManifest, EnvironmentManifestRelyingParty } from "@yourfriendaaron/capability";
import {
  STAND_IN_ACR,
  STAND_IN_LIFETIME_SECONDS,
  STAND_IN_SIGNING_ALGORITHM,
  StandInRefused,
  assertStandInAllowed,
  standInIdentities,
  startStandInIdentityProvider,
} from "../src/index.js";
import type {
  StandInEvent,
  StandInIdentityProvider,
  StandInIdentityProviderOptions,
} from "../src/index.js";

const ALGORITHMS = [STAND_IN_SIGNING_ALGORITHM];

function localManifestSource(): EnvironmentManifest {
  return {
    environment: "local",
    issuer: "https://kernel.dev.acme.test",
    apps: [{ name: "ledger", base_url: "https://ledger.dev.acme.test" }],
    resources: ["https://ledger.dev.acme.test"],
    clients: [
      { id: "ledger-web", kind: "app", redirect_uris: ["https://ledger.dev.acme.test/callback"] },
      { id: "desktop-host", kind: "native", redirect_uris: ["http://127.0.0.1:8976/callback"] },
    ],
    hostnames: ["kernel.dev.acme.test", "ledger.dev.acme.test"],
    identity_provider: { kind: "local_stand_in", relying_party: { ...KERNEL } },
    seed: {
      identities: [
        { id: "admin", purpose: "Operator paths", grants: ["admin"] },
        { id: "user", purpose: "Ordinary use", grants: ["member"] },
        { id: "no-grant", purpose: `Refusal & "paths"`, grants: [] },
      ],
      clients: [{ id: "desktop-host", purpose: "Connector and agent flows", grants: ["ledger:read"] }],
    },
    secrets: [],
  };
}

function localManifest(): Readonly<EnvironmentManifest> {
  return loadEnvironmentManifest(localManifestSource(), { productionHostnames: ["kernel.acme.example.com"] });
}

const KERNEL: EnvironmentManifestRelyingParty = {
  client_id: "kernel-local",
  redirect_uri: "https://kernel.dev.acme.test/authorize/callback",
};

const running: StandInIdentityProvider[] = [];

async function start(
  overrides: Partial<StandInIdentityProviderOptions> = {},
): Promise<{ provider: StandInIdentityProvider; events: StandInEvent[] }> {
  const events: StandInEvent[] = [];
  const provider = await startStandInIdentityProvider({
    manifest: localManifest(),
    port: 0,
    onEvent: (event) => events.push(event),
    ...overrides,
  });
  running.push(provider);
  return { provider, events };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(running.splice(0).map((provider) => provider.close()));
});

function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

function authorizeParams(challenge: string, overrides: Record<string, string | undefined> = {}): URLSearchParams {
  const params: Record<string, string | undefined> = {
    client_id: KERNEL.client_id,
    redirect_uri: KERNEL.redirect_uri,
    response_type: "code",
    response_mode: "query",
    scope: "openid profile offline_access",
    state: "state-1",
    nonce: "nonce-1",
    code_challenge: challenge,
    code_challenge_method: "S256",
    ...overrides,
  };
  const out = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined) out.set(name, value);
  }
  return out;
}

function getAuthorize(provider: StandInIdentityProvider, params: URLSearchParams): Promise<Response> {
  return fetch(`${provider.endpoints.authorization}?${params.toString()}`, { redirect: "manual" });
}

/** The chooser page's single-use login challenge, read out of its hidden field. */
async function loginChallengeOf(provider: StandInIdentityProvider, params: URLSearchParams): Promise<string> {
  const page = await getAuthorize(provider, params);
  expect(page.status).toBe(200);
  const held = /name="login_challenge" value="([^"]+)"/.exec(await page.text());
  if (held === null) throw new Error("the chooser page issued no login challenge");
  return held[1] ?? "";
}

function postForm(url: string, params: URLSearchParams): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: params.toString(),
    redirect: "manual",
  });
}

/**
 * Chooses `identity` on a fresh chooser page and returns the code sent back to
 * the relying party: the page is fetched, so its login challenge is issued and
 * spent by this one submission.
 */
async function signIn(
  provider: StandInIdentityProvider,
  challenge: string,
  identity = "admin",
  overrides: Record<string, string | undefined> = {},
): Promise<string> {
  const params = authorizeParams(challenge, overrides);
  params.set("login_challenge", await loginChallengeOf(provider, authorizeParams(challenge, overrides)));
  params.set("identity", identity);
  const response = await postForm(provider.endpoints.authorization, params);
  expect(response.status).toBe(303);
  const location = new URL(response.headers.get("location") ?? "");
  const code = location.searchParams.get("code");
  if (code === null) throw new Error("no code was sent back");
  return code;
}

function tokenParams(code: string, verifier: string | undefined, overrides: Record<string, string> = {}): URLSearchParams {
  const params = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: KERNEL.client_id,
    redirect_uri: KERNEL.redirect_uri,
    code,
    ...overrides,
  });
  if (verifier !== undefined) params.set("code_verifier", verifier);
  return params;
}

async function tokenError(response: Response): Promise<unknown> {
  const body = (await response.json()) as Record<string, unknown>;
  expect(body["id_token"]).toBeUndefined();
  return body["error"];
}

describe("the authorization code flow with PKCE", () => {
  it("signs a seeded identity in and issues an ID token that verifies against the served JWKS", async () => {
    const { provider, events } = await start();
    const { verifier, challenge } = pkce();

    const discovery = (await (await fetch(provider.endpoints.discovery)).json()) as Record<string, unknown>;
    expect(discovery).toMatchObject({
      issuer: provider.issuer,
      authorization_endpoint: provider.endpoints.authorization,
      token_endpoint: provider.endpoints.token,
      jwks_uri: provider.endpoints.jwks,
      response_types_supported: ["code"],
      code_challenge_methods_supported: ["S256"],
      id_token_signing_alg_values_supported: ["RS256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_basic"],
    });

    const chooser = await getAuthorize(provider, authorizeParams(challenge));
    expect(chooser.status).toBe(200);
    expect(chooser.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(chooser.headers.get("cache-control")).toBe("no-store");
    expect(chooser.headers.get("content-security-policy")).toContain(
      "form-action 'self' https://kernel.dev.acme.test;",
    );
    const html = await chooser.text();
    expect(html).toContain('<meta name="robots" content="noindex, nofollow">');
    const heldChallenge = /name="login_challenge" value="([^"]+)"/.exec(html);
    expect(heldChallenge).not.toBeNull();
    for (const id of ["admin", "user", "no-grant"]) {
      expect(html).toContain(`<button type="submit" name="identity" value="${id}">`);
    }
    expect(html).toContain("Refusal &amp; &quot;paths&quot;");
    expect(html).not.toMatch(/type="password"/);

    const params = authorizeParams(challenge);
    params.set("login_challenge", heldChallenge?.[1] ?? "");
    params.set("identity", "user");
    const submitted = await postForm(provider.endpoints.authorization, params);
    expect(submitted.status).toBe(303);
    const location = new URL(submitted.headers.get("location") ?? "");
    expect(`${location.origin}${location.pathname}`).toBe(KERNEL.redirect_uri);
    expect(location.searchParams.get("state")).toBe("state-1");
    const code = location.searchParams.get("code") ?? "";
    expect(code).not.toBe("");

    const tokenResponse = await postForm(provider.endpoints.token, tokenParams(code, verifier));
    expect(tokenResponse.status).toBe(200);
    expect(tokenResponse.headers.get("cache-control")).toBe("no-store");
    const tokens = (await tokenResponse.json()) as Record<string, unknown>;
    expect(tokens["token_type"]).toBe("Bearer");
    expect(tokens["refresh_token"]).toBeUndefined();
    const idToken = tokens["id_token"] as string;

    const jwksBody = (await (await fetch(provider.endpoints.jwks)).json()) as { keys: Record<string, unknown>[] };
    expect(jwksBody.keys).toHaveLength(1);
    expect(Object.keys(jwksBody.keys[0] ?? {}).sort()).toEqual(["alg", "e", "kid", "kty", "n", "use"]);
    expect(decodeProtectedHeader(idToken).kid).toBe(jwksBody.keys[0]?.["kid"]);

    // real time: the provider stamps the token on the wall clock, and the case bounds it below by its own earlier read.
    const before = Math.floor(Date.now() / 1000);
    const { payload, protectedHeader } = await jwtVerify(
      idToken,
      createRemoteJWKSet(new URL(provider.endpoints.jwks)),
      { issuer: provider.issuer, audience: KERNEL.client_id, algorithms: ALGORITHMS },
    );
    expect(protectedHeader.alg).toBe("RS256");
    expect(payload).toMatchObject({
      iss: provider.issuer,
      sub: "user",
      aud: KERNEL.client_id,
      nonce: "nonce-1",
      name: "user",
      preferred_username: "user@stand-in.test",
    });
    expect(payload["email"]).toBeUndefined();
    expect(typeof payload.jti).toBe("string");
    expect((payload.exp ?? 0) - (payload.iat ?? 0)).toBe(STAND_IN_LIFETIME_SECONDS.id_token);
    expect(payload.iat).toBeLessThanOrEqual(before + 1);

    expect(events).toEqual([
      { event: "stand_in.listening", issuer: provider.issuer },
      { event: "stand_in.code_issued", client_id: KERNEL.client_id, identity: "user" },
      { event: "stand_in.token_issued", client_id: KERNEL.client_id, identity: "user", token_id: payload.jti },
    ]);
    const logged = JSON.stringify(events);
    for (const secret of [code, verifier, challenge, idToken, tokens["access_token"] as string, "state-1", "nonce-1"]) {
      expect(logged).not.toContain(secret);
    }
  });

  it("issues the email claims under the email scope and an adopter's provider-specific claims, never a protocol claim", async () => {
    const { provider } = await start({
      emailDomain: "acme.test",
      additionalClaims: (identity) => ({ oid: `oid-${identity.id}`, tid: "tenant-1", sub: "forged", aud: "forged" }),
    });
    const { verifier, challenge } = pkce();
    const code = await signIn(provider, challenge, "admin", { scope: "openid email", nonce: undefined });
    const tokens = (await (await postForm(provider.endpoints.token, tokenParams(code, verifier))).json()) as {
      id_token: string;
    };
    const { payload } = await jwtVerify(tokens.id_token, createRemoteJWKSet(new URL(provider.endpoints.jwks)), {
      issuer: provider.issuer,
      audience: KERNEL.client_id,
      algorithms: ALGORITHMS,
    });
    expect(payload).toMatchObject({
      sub: "admin",
      aud: KERNEL.client_id,
      email: "admin@acme.test",
      email_verified: true,
      oid: "oid-admin",
      tid: "tenant-1",
    });
    expect(payload["nonce"]).toBeUndefined();
    expect(payload["preferred_username"]).toBeUndefined();
  });

  it("takes the client id from HTTP Basic and reads no secret beside it", async () => {
    const { provider } = await start();
    const { verifier, challenge } = pkce();
    const code = await signIn(provider, challenge);
    const params = tokenParams(code, verifier);
    params.delete("client_id");
    const response = await fetch(provider.endpoints.token, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: `Basic ${Buffer.from(`${KERNEL.client_id}:anything`).toString("base64")}`,
      },
      body: params.toString(),
    });
    expect(response.status).toBe(200);
  });

  it("signs with a fresh key on every start", async () => {
    const first = await start();
    const second = await start();
    const kid = async (provider: StandInIdentityProvider): Promise<unknown> =>
      ((await (await fetch(provider.endpoints.jwks)).json()) as { keys: Record<string, unknown>[] }).keys[0]?.["kid"];
    expect(await kid(first.provider)).not.toBe(await kid(second.provider));
  });
});

describe("step-up (max_age, acr_values, auth_time)", () => {
  async function idTokenClaims(
    provider: StandInIdentityProvider,
    overrides: Record<string, string | undefined>,
  ): Promise<Record<string, unknown>> {
    const { verifier, challenge } = pkce();
    const code = await signIn(provider, challenge, "admin", overrides);
    const tokens = (await (await postForm(provider.endpoints.token, tokenParams(code, verifier))).json()) as {
      id_token: string;
    };
    const { payload } = await jwtVerify(tokens.id_token, createRemoteJWKSet(new URL(provider.endpoints.jwks)), {
      issuer: provider.issuer,
      audience: KERNEL.client_id,
      algorithms: ALGORITHMS,
    });
    return payload as Record<string, unknown>;
  }

  it("forces a fresh login under max_age=0 and reports when it happened and the context requested", async () => {
    const { provider } = await start();
    const discovery = (await (await fetch(provider.endpoints.discovery)).json()) as Record<string, unknown>;
    expect(discovery["acr_values_supported"]).toEqual(Object.values(STAND_IN_ACR));
    // real time: the provider stamps auth_time on the wall clock, and the case bounds it below by its own earlier read.
    const before = Math.floor(Date.now() / 1000);
    const payload = await idTokenClaims(provider, {
      max_age: "0",
      prompt: "login",
      acr_values: `urn:unknown ${STAND_IN_ACR.phishing_resistant}`,
    });
    expect(payload["acr"]).toBe(STAND_IN_ACR.phishing_resistant);
    expect(payload["auth_time"]).toBeGreaterThanOrEqual(before);
    expect(payload["nonce"]).toBe("nonce-1");
  });

  it("reports the single-factor context when none it supports is requested, and none at all when told to omit it", async () => {
    const { provider } = await start();
    expect((await idTokenClaims(provider, {}))["acr"]).toBe(STAND_IN_ACR.single_factor);
    const omitting = await start({ omitAcr: true });
    const payload = await idTokenClaims(omitting.provider, { max_age: "0", acr_values: STAND_IN_ACR.phishing_resistant });
    expect(payload["acr"]).toBeUndefined();
    expect(typeof payload["auth_time"]).toBe("number");
  });

  it("refuses a max_age that is not a whole number of seconds, back at the relying party", async () => {
    const { provider, events } = await start();
    const { challenge } = pkce();
    const response = await getAuthorize(provider, authorizeParams(challenge, { max_age: "-1" }));
    expect(response.status).toBe(303);
    expect(new URL(response.headers.get("location") ?? "").searchParams.get("error")).toBe("invalid_request");
    expect(events).toContainEqual({ event: "stand_in.authorize_refused", reason: "max_age_invalid" });
  });

  it("keeps acr a protocol claim an adopter's claims cannot set", async () => {
    const { provider } = await start({ additionalClaims: () => ({ acr: "forged", amr: ["forged"] }) });
    const payload = await idTokenClaims(provider, {});
    expect(payload["acr"]).toBe(STAND_IN_ACR.single_factor);
    expect(payload["amr"]).toBeUndefined();
  });
});

describe("the start refusal", () => {
  async function refusal(overrides: Partial<StandInIdentityProviderOptions>): Promise<string> {
    try {
      await start(overrides);
    } catch (error) {
      if (error instanceof StandInRefused) return error.reason;
      throw error;
    }
    throw new Error("the stand-in started");
  }

  it("refuses a manifest whose environment is not local", async () => {
    const production = { ...localManifestSource(), environment: "production" as const };
    expect(await refusal({ manifest: production })).toBe("environment_not_local");
    expect(() => assertStandInAllowed(production)).toThrow(StandInRefused);
  });

  it("refuses a manifest whose identity provider is a tenant", async () => {
    const { seed: _seed, ...unseeded } = localManifestSource();
    const tenant: EnvironmentManifest = {
      ...unseeded,
      identity_provider: { kind: "tenant", tenant: "acme-test", relying_party: { ...KERNEL } },
    };
    expect(await refusal({ manifest: loadEnvironmentManifest(tenant, { productionHostnames: [] }) })).toBe(
      "identity_provider_not_stand_in",
    );
  });

  it("refuses a manifest with no seeded identity, a repeated one or an id that is not a plain token", async () => {
    const { seed: _seed, ...unseeded } = localManifestSource();
    expect(await refusal({ manifest: unseeded })).toBe("no_seeded_identity");
    const source = localManifestSource();
    const entry = { id: "admin", purpose: "Operator paths", grants: [] };
    const repeated = { ...source, seed: { identities: [entry, entry], clients: [] } };
    expect(() => standInIdentities(repeated)).toThrow(
      expect.objectContaining({ name: "StandInRefused", reason: "duplicate_seeded_identity" }),
    );
    // The synthetic address lowercases the id, so a case-only difference is
    // still one identity.
    const cased = {
      ...source,
      seed: { identities: [{ ...entry, id: "Alice" }, { ...entry, id: "alice" }], clients: [] },
    };
    expect(() => standInIdentities(cased)).toThrow(
      expect.objectContaining({ name: "StandInRefused", reason: "duplicate_seeded_identity" }),
    );
    for (const id of ["a b", "a/b", "-admin", "a".repeat(65)]) {
      expect(
        await refusal({ manifest: { ...source, seed: { identities: [{ ...entry, id }], clients: [] } } }),
      ).toBe("seeded_identity_invalid");
    }
  });

  it("refuses a manifest the loader would refuse, naming each finding and its field and never a value", async () => {
    const edits: [(manifest: EnvironmentManifest) => void, string][] = [
      [(manifest) => manifest.clients[0]?.redirect_uris.push("https://*.dev.acme.test/callback"), "wildcard at clients[0].redirect_uris[1]"],
      [(manifest) => manifest.seed?.identities.push({ id: "admin", purpose: "Twice", grants: [] }), "duplicate at seed.identities[3].id"],
      [(manifest) => manifest.seed?.identities.push({ id: 'a"><script>', purpose: "Markup", grants: [] }), "placeholder at seed.identities[3].id"],
      [(manifest) => manifest.resources.push("http://ledger.dev.acme.test"), "not_https at resources[1]"],
      [(manifest) => Object.assign(manifest, { notes: "not-a-manifest-field" }), "shape_invalid at notes"],
    ];
    for (const [edit, named] of edits) {
      const manifest = localManifestSource();
      edit(manifest);
      const refused = await start({ manifest }).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(StandInRefused);
      expect((refused as StandInRefused).reason).toBe("manifest_invalid");
      expect((refused as StandInRefused).message).toContain(named);
      expect((refused as StandInRefused).message).not.toContain("acme");
      expect((refused as StandInRefused).message).not.toContain("script");
    }
  });

  it("refuses a manifest whose relying party is not the kernel's callback at its issuer", async () => {
    const withRelyingParty = (relying_party: unknown): EnvironmentManifest =>
      ({ ...localManifestSource(), identity_provider: { kind: "local_stand_in", relying_party } }) as EnvironmentManifest;
    for (const redirect_uri of [
      "https://ledger.dev.acme.test/callback",
      "http://kernel.dev.acme.test/authorize/callback",
      "https://kernel.dev.acme.test/authorize/callback#fragment",
      "https://kernel.dev.acme.test:443/authorize/callback",
      "not a url",
    ]) {
      expect(await refusal({ manifest: withRelyingParty({ client_id: "kernel-local", redirect_uri }) })).toBe(
        "relying_party_invalid",
      );
    }
    for (const relyingParty of [{ client_id: "", redirect_uri: KERNEL.redirect_uri }, { client_id: "kernel-local" }, undefined]) {
      expect(await refusal({ manifest: withRelyingParty(relyingParty) })).toBe("relying_party_invalid");
    }
  });

  it("registers the manifest's relying party and no other", async () => {
    const { provider } = await start();
    expect(provider.relyingParty).toEqual(KERNEL);
  });

  it("refuses a port or an email domain that is not one", async () => {
    expect(await refusal({ port: 70_000 })).toBe("port_invalid");
    expect(await refusal({ port: 1.5 })).toBe("port_invalid");
    expect(await refusal({ emailDomain: "Acme Test" })).toBe("email_domain_invalid");
  });

  it("names the rule and never a manifest value", () => {
    const production = { ...localManifestSource(), environment: "production" as const };
    try {
      assertStandInAllowed(production);
    } catch (error) {
      expect((error as Error).message).not.toContain("acme");
    }
  });
});

describe("the seeded identities", () => {
  it("are the manifest's seed, in order, with a stable subject and a synthetic address", () => {
    expect(standInIdentities(localManifest())).toEqual([
      { id: "admin", sub: "admin", email: "admin@stand-in.test", name: "admin", purpose: "Operator paths" },
      { id: "user", sub: "user", email: "user@stand-in.test", name: "user", purpose: "Ordinary use" },
      {
        id: "no-grant",
        sub: "no-grant",
        email: "no-grant@stand-in.test",
        name: "no-grant",
        purpose: `Refusal & "paths"`,
      },
    ]);
  });
});

describe("the authorize endpoint's refusals", () => {
  /** A refusal that is not sent back: a page, no redirect, no code. */
  async function expectPage(response: Response): Promise<void> {
    expect(response.status).toBe(400);
    expect(response.headers.get("location")).toBeNull();
    expect(await response.text()).toContain("Sign-in refused (stand-in)");
  }

  it("refuses an unknown client, a manifest client included, without redirecting", async () => {
    const { provider, events } = await start();
    const { challenge } = pkce();
    for (const client_id of ["someone-else", "ledger-web", "desktop-host", "KERNEL-LOCAL", undefined]) {
      await expectPage(await getAuthorize(provider, authorizeParams(challenge, { client_id })));
    }
    const params = authorizeParams(challenge, { client_id: "ledger-web" });
    params.set("identity", "admin");
    await expectPage(await postForm(provider.endpoints.authorization, params));
    expect(events.slice(1)).toEqual(
      Array.from({ length: 6 }, () => ({ event: "stand_in.authorize_refused", reason: "unknown_client" })),
    );
  });

  it("refuses a redirect URI that is not the registered string, without redirecting", async () => {
    const { provider, events } = await start();
    const { challenge } = pkce();
    for (const redirect_uri of [
      "https://kernel.dev.acme.test/authorize/callback/",
      "https://kernel.dev.acme.test/authorize/callback?next=1",
      "https://KERNEL.dev.acme.test/authorize/callback",
      "https://kernel.dev.acme.test/authorize",
      "https://ledger.dev.acme.test/callback",
      "http://127.0.0.1:8976/callback",
      undefined,
    ]) {
      await expectPage(await getAuthorize(provider, authorizeParams(challenge, { redirect_uri })));
      const params = authorizeParams(challenge, { redirect_uri });
      params.set("identity", "admin");
      await expectPage(await postForm(provider.endpoints.authorization, params));
    }
    expect(new Set(events.slice(1).map((event) => ("reason" in event ? event.reason : event.event)))).toEqual(
      new Set(["redirect_uri_mismatch"]),
    );
  });

  it("refuses a repeated parameter", async () => {
    const { provider } = await start();
    const params = authorizeParams(pkce().challenge);
    params.append("redirect_uri", KERNEL.redirect_uri);
    await expectPage(await getAuthorize(provider, params));
  });

  it("sends a request without PKCE S256, the openid scope or the code response type back as an error, with no code", async () => {
    const { provider, events } = await start();
    const { challenge } = pkce();
    const cases: [Record<string, string | undefined>, string, string][] = [
      [{ code_challenge: undefined }, "invalid_request", "pkce_challenge_missing"],
      [{ code_challenge: "too-short" }, "invalid_request", "pkce_challenge_missing"],
      [{ code_challenge_method: undefined }, "invalid_request", "pkce_method_not_s256"],
      [{ code_challenge_method: "plain" }, "invalid_request", "pkce_method_not_s256"],
      [{ scope: "profile" }, "invalid_scope", "openid_scope_missing"],
      [{ response_type: "token" }, "unsupported_response_type", "unsupported_response_type"],
      [{ response_type: "code id_token" }, "unsupported_response_type", "unsupported_response_type"],
      [{ response_mode: "fragment" }, "invalid_request", "unsupported_response_mode"],
    ];
    for (const [overrides, error] of cases) {
      const params = authorizeParams(challenge, overrides);
      params.set("identity", "admin");
      for (const response of [
        await getAuthorize(provider, authorizeParams(challenge, overrides)),
        await postForm(provider.endpoints.authorization, params),
      ]) {
        expect(response.status).toBe(303);
        const location = new URL(response.headers.get("location") ?? "");
        expect(`${location.origin}${location.pathname}`).toBe(KERNEL.redirect_uri);
        expect(location.searchParams.get("error")).toBe(error);
        expect(location.searchParams.get("state")).toBe("state-1");
        expect(location.searchParams.has("code")).toBe(false);
      }
    }
    expect(events.slice(1).map((event) => ("reason" in event ? event.reason : event.event))).toEqual(
      cases.flatMap(([, , reason]) => [reason, reason]),
    );
  });

  it("refuses an identity the seed does not hold and issues no code", async () => {
    const { provider, events } = await start();
    const { challenge } = pkce();
    for (const identity of ["root", "ADMIN", "desktop-host", ""]) {
      const params = authorizeParams(challenge);
      params.set("login_challenge", await loginChallengeOf(provider, authorizeParams(challenge)));
      params.set("identity", identity);
      await expectPage(await postForm(provider.endpoints.authorization, params));
    }
    const missing = authorizeParams(challenge);
    missing.set("login_challenge", await loginChallengeOf(provider, authorizeParams(challenge)));
    await expectPage(await postForm(provider.endpoints.authorization, missing));
    expect(events.slice(1)).toEqual(
      Array.from({ length: 5 }, () => ({ event: "stand_in.authorize_refused", reason: "unknown_identity" })),
    );
  });

  it("refuses a submission without a login challenge, with a spent one, or with one never issued", async () => {
    const { provider, events } = await start();
    const { challenge } = pkce();
    // No challenge at all: a form composed somewhere other than the chooser page.
    const crossSite = authorizeParams(challenge);
    crossSite.set("identity", "admin");
    await expectPage(await postForm(provider.endpoints.authorization, crossSite));
    // A spent one: the page's own first submission consumed it.
    const issued = await loginChallengeOf(provider, authorizeParams(challenge));
    const spent = authorizeParams(challenge);
    spent.set("login_challenge", issued);
    spent.set("identity", "admin");
    expect((await postForm(provider.endpoints.authorization, spent)).status).toBe(303);
    const replay = authorizeParams(challenge);
    replay.set("login_challenge", issued);
    replay.set("identity", "user");
    await expectPage(await postForm(provider.endpoints.authorization, replay));
    // A value no page issued.
    const foreign = authorizeParams(challenge);
    foreign.set("identity", "admin");
    foreign.set("login_challenge", randomBytes(32).toString("base64url"));
    await expectPage(await postForm(provider.endpoints.authorization, foreign));
    expect(events.filter((event) => event.event === "stand_in.authorize_refused")).toEqual(
      Array.from({ length: 3 }, () => ({ event: "stand_in.authorize_refused", reason: "login_challenge_invalid" })),
    );
  });

  it("issues no code on a GET", async () => {
    const { provider } = await start();
    const params = authorizeParams(pkce().challenge);
    params.set("identity", "admin");
    const response = await getAuthorize(provider, params);
    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
  });
});

describe("the token endpoint's refusals", () => {
  it("refuses a missing PKCE verifier and spends the code", async () => {
    const { provider, events } = await start();
    const { verifier, challenge } = pkce();
    const code = await signIn(provider, challenge);
    const missing = await postForm(provider.endpoints.token, tokenParams(code, undefined));
    expect(missing.status).toBe(400);
    expect(await tokenError(missing)).toBe("invalid_request");
    const retried = await postForm(provider.endpoints.token, tokenParams(code, verifier));
    expect(retried.status).toBe(400);
    expect(await tokenError(retried)).toBe("invalid_grant");
    expect(events.slice(2)).toEqual([
      { event: "stand_in.token_refused", reason: "pkce_verifier_missing" },
      { event: "stand_in.token_refused", reason: "code_unknown_or_used" },
    ]);
  });

  it("refuses a PKCE verifier that does not hash to the challenge", async () => {
    const { provider, events } = await start();
    const { verifier, challenge } = pkce();
    for (const wrong of [pkce().verifier, challenge, `${verifier}x`, "short", "a".repeat(129)]) {
      const code = await signIn(provider, challenge);
      const response = await postForm(provider.endpoints.token, tokenParams(code, wrong));
      expect(response.status).toBe(400);
      expect(await tokenError(response)).toBe("invalid_grant");
    }
    expect(events.filter((event) => event.event === "stand_in.token_refused")).toEqual(
      Array.from({ length: 5 }, () => ({ event: "stand_in.token_refused", reason: "pkce_verifier_mismatch" })),
    );
  });

  it("refuses a replayed code", async () => {
    const { provider, events } = await start();
    const { verifier, challenge } = pkce();
    const code = await signIn(provider, challenge);
    expect((await postForm(provider.endpoints.token, tokenParams(code, verifier))).status).toBe(200);
    const replay = await postForm(provider.endpoints.token, tokenParams(code, verifier));
    expect(replay.status).toBe(400);
    expect(await tokenError(replay)).toBe("invalid_grant");
    expect(events.at(-1)).toEqual({ event: "stand_in.token_refused", reason: "code_unknown_or_used" });
  });

  it("refuses a code that was never issued, and a missing one", async () => {
    const { provider } = await start();
    const { verifier } = pkce();
    const unknown = await postForm(provider.endpoints.token, tokenParams("never-issued", verifier));
    expect(unknown.status).toBe(400);
    expect(await tokenError(unknown)).toBe("invalid_grant");
    const params = tokenParams("x", verifier);
    params.delete("code");
    const missing = await postForm(provider.endpoints.token, params);
    expect(missing.status).toBe(400);
    expect(await tokenError(missing)).toBe("invalid_request");
  });

  it("refuses an expired code", async () => {
    const { provider, events } = await start();
    const { verifier, challenge } = pkce();
    const code = await signIn(provider, challenge);
    const issuedAt = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(issuedAt + STAND_IN_LIFETIME_SECONDS.authorization_code * 1000 + 1);
    const response = await postForm(provider.endpoints.token, tokenParams(code, verifier));
    expect(response.status).toBe(400);
    expect(await tokenError(response)).toBe("invalid_grant");
    expect(events.at(-1)).toEqual({ event: "stand_in.token_refused", reason: "code_expired" });
  });

  it("refuses an unknown client and leaves the code unspent", async () => {
    const { provider } = await start();
    const { verifier, challenge } = pkce();
    const code = await signIn(provider, challenge);
    for (const client_id of ["someone-else", "ledger-web"]) {
      const response = await postForm(provider.endpoints.token, tokenParams(code, verifier, { client_id }));
      expect(response.status).toBe(401);
      expect(await tokenError(response)).toBe("invalid_client");
    }
    const absent = tokenParams(code, verifier);
    absent.delete("client_id");
    expect((await postForm(provider.endpoints.token, absent)).status).toBe(401);
    expect((await postForm(provider.endpoints.token, tokenParams(code, verifier))).status).toBe(200);
  });

  it("refuses a redirect URI that is not the registered string", async () => {
    const { provider, events } = await start();
    const { verifier, challenge } = pkce();
    for (const redirect_uri of ["https://kernel.dev.acme.test/authorize/callback/", "https://ledger.dev.acme.test/callback"]) {
      const code = await signIn(provider, challenge);
      const response = await postForm(provider.endpoints.token, tokenParams(code, verifier, { redirect_uri }));
      expect(response.status).toBe(400);
      expect(await tokenError(response)).toBe("invalid_grant");
    }
    expect(events.at(-1)).toEqual({ event: "stand_in.token_refused", reason: "redirect_uri_mismatch" });
  });

  it("refuses any grant but the authorization code, a body that is not a form, and a repeated parameter", async () => {
    const { provider } = await start();
    const { verifier, challenge } = pkce();
    const code = await signIn(provider, challenge);
    for (const grant_type of ["refresh_token", "client_credentials", "password"]) {
      const response = await postForm(provider.endpoints.token, tokenParams(code, verifier, { grant_type }));
      expect(response.status).toBe(400);
      expect(await tokenError(response)).toBe("unsupported_grant_type");
    }
    const json = await fetch(provider.endpoints.token, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(Object.fromEntries(tokenParams(code, verifier))),
    });
    expect(json.status).toBe(400);
    const repeated = tokenParams(code, verifier);
    repeated.append("code", code);
    expect((await postForm(provider.endpoints.token, repeated)).status).toBe(400);
    const oversized = tokenParams(code, verifier, { padding: "x".repeat(20_000) });
    expect((await postForm(provider.endpoints.token, oversized)).status).toBe(400);
    expect((await fetch(provider.endpoints.token)).status).toBe(405);
  });
});

describe("where it listens", () => {
  it("binds the loopback address and names it as the issuer", async () => {
    const { provider } = await start();
    expect(provider.issuer).toBe(`http://127.0.0.1:${String(provider.port)}`);
    expect(provider.port).toBeGreaterThan(0);
  });

  it("answers no request addressed to another host name", async () => {
    const { provider } = await start();
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const request = httpRequest(
        {
          host: "127.0.0.1",
          port: provider.port,
          path: "/.well-known/openid-configuration",
          headers: { host: `rebound.example.test:${String(provider.port)}` },
        },
        (response) => {
          response.resume();
          resolve(response.statusCode);
        },
      );
      request.on("error", reject);
      request.end();
    });
    expect(status).toBe(421);
  });

  it("answers nothing else and stops when closed", async () => {
    const { provider } = await start();
    expect((await fetch(`${provider.issuer}/userinfo`)).status).toBe(404);
    expect((await fetch(provider.endpoints.jwks, { method: "POST" })).status).toBe(405);
    await provider.close();
    running.splice(0);
    await expect(fetch(provider.endpoints.discovery)).rejects.toThrow();
  });
});

describe("the event sink", () => {
  it("fails the start, and leaves nothing listening, when it throws on the first event", async () => {
    let issuer = "";
    await expect(
      startStandInIdentityProvider({
        manifest: localManifest(),
        port: 0,
        onEvent: (event) => {
          if (event.event === "stand_in.listening") issuer = event.issuer;
          throw new Error("sink down");
        },
      }),
    ).rejects.toThrow("sink down");
    await expect(fetch(`${issuer}/jwks`)).rejects.toThrow();
  });

  it("answers 500 with a closed event naming the failure's class and system code", async () => {
    const events: StandInEvent[] = [];
    const { provider } = await start({
      onEvent: (event) => {
        events.push(event);
        if (event.event === "stand_in.authorize_refused") {
          throw Object.assign(new RangeError("request held a secret"), { code: "ERR_TEST" });
        }
      },
    });
    const response = await getAuthorize(provider, authorizeParams("challenge", { client_id: "unknown-client" }));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "server_error" });
    expect(events.at(-1)).toEqual({ event: "stand_in.request_failed", error_name: "RangeError", error_code: "ERR_TEST" });
    expect(JSON.stringify(events)).not.toContain("secret");
  });
});
