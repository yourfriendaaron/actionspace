/**
 * A metadata-document client through the kernel's HTTP surface, on in-memory
 * stores: nothing is fetched or written before sign-in, a refusal is never
 * redirected or fetched twice, the consent page shows where the code goes and
 * warns when only this machine can receive it, a POST that resolves another
 * document than the page showed asks again, only the page's own Approve
 * decision records a consent, the caller's window is taken before any registry
 * read, and the session and flow cookies are told apart by their envelopes.
 */

import { captureLogger } from "@yourfriendaaron/capability/testing";
import type { CaptureLogger } from "@yourfriendaaron/capability/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createClientMetadataResolver } from "../src/protocol/client-metadata.js";
import type { ClientMetadataFetchOutcome } from "../src/protocol/client-metadata.js";
import { newPkcePair, signState } from "../src/protocol/oauth.js";
import { configureKernelSurfaces, kernelSurfaces, resetKernelSurfaces } from "../src/surfaces/config.js";
import { CORRELATION_HEADER, createProtocolSurface, sessionCookieName } from "../src/surfaces/protocol-surface.js";
import { resetKernelIdentity } from "../src/identity/policy.js";
import type { ClientRow } from "../src/db/identity/protocol.js";
import { AGENT_AUDIENCE, APP_AUDIENCE, ISSUER, configureFixtureIdentity } from "./identity-fixture.js";
import {
  LOOPBACK,
  PUBLIC_ADDRESS,
  consentFormFields,
  countingLimiter,
  fixtureSessionCookie,
  fixtureSigningKey,
  fixtureSurfacesConfig,
  memoryStores,
  returnedTo,
  startClientHost,
} from "./client-metadata-fixture.js";
import type { ClientHost, MemoryStores } from "./client-metadata-fixture.js";

const SUBJECT = "usr_01SURFACEPERSON";
const REDIRECT = "http://127.0.0.1:33418/callback";
const STATE_SECRET = Buffer.alloc(32, 9);

const NOTES_APP: ClientRow = {
  id: "app_01SURFACENOTES",
  name: "notes",
  audience: APP_AUDIENCE,
  redirectUris: ["https://app.fixture.test/callback"],
  isAgentClient: false,
  clientSecretHash: undefined,
  clientSecretMac: undefined,
};

let host: ClientHost;
let stores: MemoryStores;
let audited: { outcome: ClientMetadataFetchOutcome; correlationId: string | undefined }[];
let submitted: {
  subject: string;
  clientId: string;
  grantedScopeCount: number;
  correlationId: string | undefined;
}[];
let documentFields: Record<string, unknown>;

beforeAll(async () => {
  host = await startClientHost();
});

afterAll(async () => {
  resetKernelSurfaces();
  resetKernelIdentity();
  await host.close();
});

beforeEach(() => {
  host.routes.clear();
  host.hits.length = 0;
  audited = [];
  submitted = [];
  documentFields = { client_name: "Surface Agent", redirect_uris: [REDIRECT] };
  host.routes.set("/agent.json", (_req, res) => {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ client_id: host.url("/agent.json"), token_endpoint_auth_method: "none", ...documentFields }));
  });
  stores = memoryStores({
    clients: [NOTES_APP],
    principals: [],
    scopes: (subject, app) => (subject === SUBJECT && app === "notes" ? ["notes:read", "notes:write"] : []),
    users: [{ subject: SUBJECT, email: "person@fixture.test" }],
  });
});

async function surface(
  authorizeLimitLimiter: ReturnType<typeof countingLimiter> = countingLimiter(),
  options: { provider?: boolean; skipConsentWhenApproved?: boolean; logger?: CaptureLogger } = {},
) {
  configureFixtureIdentity(options.skipConsentWhenApproved === true ? { skipConsentWhenApproved: true } : {});
  configureKernelSurfaces(fixtureSurfacesConfig(ISSUER));
  const limiter = countingLimiter();
  const signing = await fixtureSigningKey();
  const clientMetadata = {
    resolver: createClientMetadataResolver(
      { origins: [{ origin: host.origin, resource: "notes", audience: AGENT_AUDIENCE, scopes: ["notes:read", "notes:write"] }] },
      { limiter, logger: captureLogger(), resolve: async () => [PUBLIC_ADDRESS], ca: host.ca, testDial: () => LOOPBACK },
    ),
    record: async (outcome: ClientMetadataFetchOutcome, correlationId?: string) => {
      audited.push({ outcome, correlationId });
    },
  };
  return createProtocolSurface({
    signingKeys: { jwks: async () => ({ keys: [] }) },
    authorize: {
      ...stores,
      clientMetadata,
      granters: async () => [{ subject: "usr_01FIXTUREADMIN", email: "admin@fixture.test", displayName: "Ada Admin" }],
    },
    token: {
      ...stores,
      activeSigningKey: async () => signing.material,
      clientSecrets: {
        check: async () => {
          throw new Error("a metadata client has no secret");
        },
      },
      issuer: ISSUER,
      clientMetadata,
    },
    stateSecret: STATE_SECRET,
    onConsentSubmitted: async (subject, clientId, grantedScopeCount, correlationId) => {
      submitted.push({ subject, clientId, grantedScopeCount, correlationId });
    },
    authorizeLimit: { limiter: authorizeLimitLimiter, trustedProxyHops: 0 },
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    ...(options.skipConsentWhenApproved === true ? { onConsentRenewed: async () => undefined } : {}),
    ...(options.provider === true
      ? {
          provider: {
            authorizeEndpoint: "https://idp.fixture.test/authorize",
            tokenEndpoint: "https://idp.fixture.test/token",
            clientId: "kernel",
            clientSecret: "idp-secret",
            redirectUri: `${ISSUER}/authorize/callback`,
          },
          // The confused-cookie refusals happen before a session is established.
          establishSession: async () => {
            throw new Error("the callback never reached the sign-in leg");
          },
        }
      : {}),
  });
}

function authorizeUrl(clientId: string, overrides: Record<string, string> = {}): string {
  return `/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    scope: "notes:read notes:write",
    state: "st-surface",
    code_challenge: newPkcePair().challenge,
    code_challenge_method: "S256",
    resource: AGENT_AUDIENCE,
    ...overrides,
  })}`;
}

const signedIn = () => ({ headers: { cookie: fixtureSessionCookie(STATE_SECRET, SUBJECT) } });

describe("before sign-in", () => {
  it("fetches nothing and writes no row for a client_id URL", async () => {
    const app = await surface();
    const response = await app.request(authorizeUrl(host.url("/agent.json")));
    // No sign-in leg in this composition: the request stops after the check.
    expect(response.headers.get("location")).toBeNull();
    expect(host.hits).toHaveLength(0);
    expect(stores.clients.rows.has(host.url("/agent.json"))).toBe(false);
    expect(audited).toHaveLength(0);
  });

  it("answers a refused client_id URL as a body, never a redirect", async () => {
    const app = await surface();
    const response = await app.request(authorizeUrl("https://other.fixture.test/agent.json"));
    expect(response.status).toBe(400);
    expect(response.headers.get("location")).toBeNull();
    expect(((await response.json()) as Record<string, unknown>)["error"]).toBe("unauthorized_client");
    expect(host.hits).toHaveLength(0);
  });
});

describe("a refusal after sign-in", () => {
  it("fetches the document once for an error sent back to the client, and audits it under the request's correlation id", async () => {
    const app = await surface();
    const response = await app.request(authorizeUrl(host.url("/agent.json"), { response_type: "token" }), signedIn());
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("location") ?? "");
    expect(location.searchParams.get("error")).toBe("unsupported_response_type");
    expect(location.searchParams.get("iss")).toBe(ISSUER);
    expect(host.hits).toEqual(["/agent.json"]);
    expect(audited.map((entry) => entry.correlationId)).toEqual([response.headers.get(CORRELATION_HEADER)]);
  });

  it("answers a refused document as a body, fetched once", async () => {
    documentFields = { ...documentFields, client_id: "https://other.fixture.test/agent.json" };
    const app = await surface();
    const response = await app.request(authorizeUrl(host.url("/agent.json")), signedIn());
    expect(response.status).toBe(400);
    expect(response.headers.get("location")).toBeNull();
    expect(host.hits).toEqual(["/agent.json"]);
    expect(audited.map((entry) => entry.outcome.reason)).toEqual(["client_id_mismatch"]);
  });
});

describe("a request value too long for the flow cookie", () => {
  it("refuses a multi-kilobyte state as invalid_request before anything is read", async () => {
    const app = await surface();
    const response = await app.request(authorizeUrl(host.url("/agent.json"), { state: "s".repeat(1025) }), signedIn());
    expect(response.status).toBe(400);
    expect(((await response.json()) as Record<string, unknown>)["error"]).toBe("invalid_request");
    expect(host.hits).toHaveLength(0);
  });

  it("refuses a long code_challenge, and values long only together, the same way", async () => {
    const app = await surface();
    const escaped = { state: '"'.repeat(1000), scope: "\u0000".repeat(300) };
    for (const extra of [{ code_challenge: "c".repeat(1025) }, { state: "s".repeat(1000), scope: "x".repeat(1000) }, escaped]) {
      const response = await app.request(authorizeUrl(host.url("/agent.json"), extra), signedIn());
      expect(response.status).toBe(400);
      expect(((await response.json()) as Record<string, unknown>)["error"]).toBe("invalid_request");
    }
    expect(host.hits).toHaveLength(0);
  });
});

describe("the consent page", () => {
  it("shows where the document is published and where the code goes", async () => {
    documentFields = { ...documentFields, redirect_uris: ["https://agent.fixture.test/callback"] };
    const app = await surface();
    const response = await app.request(
      authorizeUrl(host.url("/agent.json"), { redirect_uri: "https://agent.fixture.test/callback" }),
      signedIn(),
    );
    const html = await response.text();
    expect(html).toContain("Authorize Surface Agent");
    expect(html).toContain(new URL(host.origin).host);
    expect(html).toContain("agent.fixture.test");
    expect(html).not.toContain("returns to a program on your own computer");
  });

  it("warns when the requested redirect is on this machine", async () => {
    const app = await surface();
    const html = await (await app.request(authorizeUrl(host.url("/agent.json")), signedIn())).text();
    expect(html).toContain("127.0.0.1:33418");
    expect(html).toContain("returns to a program on your own computer");
  });

  it("warns for a loopback redirect even when the document also lists one off this machine", async () => {
    documentFields = { ...documentFields, redirect_uris: [REDIRECT, "https://agent.fixture.test/callback"] };
    const app = await surface();
    const loopback = await (await app.request(authorizeUrl(host.url("/agent.json")), signedIn())).text();
    expect(loopback).toContain("returns to a program on your own computer");
    const remote = await (
      await app.request(authorizeUrl(host.url("/agent.json"), { redirect_uri: "https://agent.fixture.test/callback" }), signedIn())
    ).text();
    expect(remote).not.toContain("returns to a program on your own computer");
  });
});

describe("the person's own window at /authorize (CAP-17)", () => {
  it("is spent per client and person by the page and by its answer, and refuses both once spent", async () => {
    const limiter = countingLimiter(2);
    const logger = captureLogger();
    const app = await surface(limiter, { logger });
    const url = authorizeUrl(host.url("/agent.json"));
    const page = await (await app.request(url, signedIn())).text();
    const answer = () =>
      app.request("/authorize", {
        method: "POST",
        headers: { ...signedIn().headers, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ ...consentFormFields(page), decision: "approve" }).toString(),
      });
    expect((await answer()).status).toBe(200);
    expect([...limiter.taken.values()]).toEqual([2]);
    for (const refused of [await app.request(url, signedIn()), await answer()]) {
      expect(refused.status).toBe(429);
      expect(refused.headers.get("retry-after")).toBe("42");
      expect(refused.headers.get("location")).toBeNull();
    }
    expect(submitted).toHaveLength(1);
  });
});

/** Approves the consent page for `url` as the person, so the stored approval covers its scopes. */
async function approve(app: Awaited<ReturnType<typeof surface>>, url: string): Promise<void> {
  const page = await (await app.request(url, signedIn())).text();
  const posted = await app.request("/authorize", {
    method: "POST",
    headers: {
      cookie: fixtureSessionCookie(STATE_SECRET, SUBJECT),
      "sec-fetch-site": "same-origin",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ ...consentFormFields(page), decision: "approve" }).toString(),
  });
  expect(returnedTo(await posted.text()).searchParams.get("code")).toBeTruthy();
}

describe("a covered approval under skipConsentWhenApproved", () => {
  it("issues the code without the page for the redirect the document lists", async () => {
    const app = await surface(countingLimiter(), { skipConsentWhenApproved: true });
    await approve(app, authorizeUrl(host.url("/agent.json")));
    const again = await app.request(authorizeUrl(host.url("/agent.json")), signedIn());
    expect(again.status).toBe(302);
    expect(new URL(again.headers.get("location") ?? "").searchParams.get("code")).toBeTruthy();
  });

  it("shows the page and issues no code for a loopback redirect on a port the document does not list (JWT-16)", async () => {
    const app = await surface(countingLimiter(), { skipConsentWhenApproved: true });
    await approve(app, authorizeUrl(host.url("/agent.json")));
    const otherPort = await app.request(authorizeUrl(host.url("/agent.json"), { redirect_uri: "http://127.0.0.1:40123/callback" }), signedIn());
    expect(otherPort.status).toBe(200);
    expect(otherPort.headers.get("location")).toBeNull();
    const html = await otherPort.text();
    expect(html).toContain("Authorize Surface Agent");
    expect(html).toContain("127.0.0.1:40123");
    expect(html).not.toContain("code=");
  });

  it("answers the no-access page and no code to a person who lost their role, whatever they approved before", async () => {
    let holds = true;
    stores = memoryStores({
      clients: [NOTES_APP],
      principals: [],
      scopes: (subject, app) => (holds && subject === SUBJECT && app === "notes" ? ["notes:read", "notes:write"] : []),
      users: [{ subject: SUBJECT, email: "person@fixture.test" }],
    });
    const app = await surface(countingLimiter(), { skipConsentWhenApproved: true });
    await approve(app, authorizeUrl(host.url("/agent.json")));
    holds = false;
    const response = await app.request(authorizeUrl(host.url("/agent.json")), signedIn());
    expect(response.status).toBe(403);
    expect(response.headers.get("location")).toBeNull();
    const html = await response.text();
    expect(html).toContain("<title>No access to Notes</title>");
    expect(html).not.toContain("code=");
  });
});

describe("a signed-in person with no role on the app", () => {
  it("gets the no-access page naming the app and who can grant it, with no consent form", async () => {
    stores = memoryStores({
      clients: [NOTES_APP],
      principals: [],
      scopes: () => [],
      users: [{ subject: "usr_01FIXTURESTRANGER", email: "stranger@fixture.test" }],
    });
    const logger = captureLogger();
    const app = await surface(countingLimiter(), { logger });
    const stranger = fixtureSessionCookie(STATE_SECRET, "usr_01FIXTURESTRANGER");
    const response = await app.request(authorizeUrl(host.url("/agent.json")), { headers: { cookie: stranger } });
    expect(response.status).toBe(403);
    expect(response.headers.get("location")).toBeNull();
    const correlationId = response.headers.get(CORRELATION_HEADER) ?? "";
    logger.expectEvent("kernel.protocol.refused", { stage: "authorize", reason: "no_access", correlation_id: correlationId });
    const html = await response.text();
    expect(html).toContain("<title>No access to Notes</title>");
    // The client is named with the host its document is published at, as the consent page names it.
    expect(html).toContain("Surface Agent");
    expect(html).toContain(new URL(host.origin).host);
    expect(html).toContain("Ada Admin");
    expect(html).toContain("mailto:admin@fixture.test");
    expect(html).not.toContain('name="decision"');

    // A hand-made approval records nothing and issues no code.
    const posted = await app.request("/authorize", {
      method: "POST",
      headers: { cookie: stranger, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...Object.fromEntries(new URL(authorizeUrl(host.url("/agent.json")), ISSUER).searchParams), decision: "approve" }).toString(),
    });
    expect(posted.status).toBe(403);
    expect(posted.headers.get("location")).toBeNull();
    expect(stores.consents.rows.size).toBe(0);
    expect(submitted).toHaveLength(0);
  });
});

describe("a POST that resolves another document than the page showed", () => {
  it("asks again and records nothing", async () => {
    const app = await surface();
    const page = await (await app.request(authorizeUrl(host.url("/agent.json")), signedIn())).text();
    const fields = consentFormFields(page);
    expect(fields["client_metadata_fingerprint"]).toMatch(/^[0-9a-f]{64}$/);

    documentFields = { ...documentFields, client_name: "Surface Agent, swapped" };
    const posted = await app.request("/authorize", {
      method: "POST",
      headers: {
        cookie: fixtureSessionCookie(STATE_SECRET, SUBJECT),
        "sec-fetch-site": "same-origin",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ ...fields, decision: "approve" }).toString(),
    });
    expect(posted.status).toBe(200);
    const html = await posted.text();
    expect(html).toContain("Authorize Surface Agent, swapped");
    expect(html).not.toContain("url=");
    expect(stores.consents.rows.size).toBe(0);
    expect(consentFormFields(html)["client_metadata_fingerprint"]).not.toBe(fields["client_metadata_fingerprint"]);
  });
});

describe("the consent decision", () => {
  it("issues no code when no decision, or an unrecognized one, is posted", async () => {
    const app = await surface();
    const page = await (await app.request(authorizeUrl(host.url("/agent.json")), signedIn())).text();
    const fields = consentFormFields(page);

    for (const decision of [undefined, "bogus"]) {
      const posted = await app.request("/authorize", {
        method: "POST",
        headers: {
          cookie: fixtureSessionCookie(STATE_SECRET, SUBJECT),
          "sec-fetch-site": "same-origin",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ ...fields, ...(decision === undefined ? {} : { decision }) }).toString(),
      });
      // The consent page again: nothing is recorded and no code is issued.
      expect(posted.status, String(decision)).toBe(200);
      const html = await posted.text();
      expect(html).toContain("Authorize Surface Agent");
      expect(html).not.toContain("url=");
      expect(stores.consents.rows.size).toBe(0);
    }
  });

  it("records one consent submission with the granted scope count after issuing the code", async () => {
    const app = await surface();
    const page = await (await app.request(authorizeUrl(host.url("/agent.json")), signedIn())).text();
    const posted = await app.request("/authorize", {
      method: "POST",
      headers: {
        cookie: fixtureSessionCookie(STATE_SECRET, SUBJECT),
        "sec-fetch-site": "same-origin",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ ...consentFormFields(page), decision: "approve" }).toString(),
    });
    expect(posted.status).toBe(200);
    expect(returnedTo(await posted.text()).searchParams.get("code")).toBeTruthy();
    expect(submitted).toEqual([
      {
        subject: SUBJECT,
        clientId: host.url("/agent.json"),
        grantedScopeCount: 2,
        correlationId: posted.headers.get(CORRELATION_HEADER),
      },
    ]);
  });
});

describe("a sessionless POST", () => {
  it("takes the caller's window before any registry read", async () => {
    const app = await surface(countingLimiter(0));
    const response = await app.request("/authorize", {
      method: "POST",
      headers: { "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        response_type: "code",
        client_id: host.url("/agent.json"),
        redirect_uri: REDIRECT,
        scope: "notes:read",
        state: "st-surface",
        code_challenge: newPkcePair().challenge,
        code_challenge_method: "S256",
        resource: AGENT_AUDIENCE,
      }).toString(),
    });
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("42");
    expect(((await response.json()) as Record<string, unknown>)["error"]).toBe("temporarily_unavailable");
    // No client row read, no document fetched, no audit row.
    expect(host.hits).toHaveLength(0);
    expect(stores.clients.rows.has(host.url("/agent.json"))).toBe(false);
    expect(audited).toHaveLength(0);
  });
});

describe("the signed cookies' kinds", () => {
  it("refuses a flow envelope presented as the session cookie", async () => {
    const app = await surface();
    const clientId = host.url("/agent.json");
    // A provider-leg envelope that even names a subject: still no session.
    const flow = signState(STATE_SECRET, {
      kind: "provider",
      sub: SUBJECT,
      returnTo: "/authorize",
      verifier: "v",
      stateNonce: "n",
      params: {},
    });
    const confused = await app.request(authorizeUrl(clientId), {
      headers: { cookie: `${sessionCookieName()}=${flow}` },
    });
    // It reads as no session at all: the sessionless leg's own answer.
    const anonymous = await app.request(authorizeUrl(clientId));
    expect(confused.status).toBe(anonymous.status);
    expect(await confused.text()).toBe(await anonymous.text());
    expect(confused.status).toBe(400);
    expect(host.hits).toHaveLength(0);
  });

  it("refuses a session envelope presented as the flow cookie", async () => {
    const app = await surface(countingLimiter(), { provider: true });
    // A session envelope whose nonce would match: without the kind check the
    // callback would walk on to the provider exchange.
    const session = signState(STATE_SECRET, { kind: "session", sub: SUBJECT, stateNonce: "st-surface" });
    const response = await app.request("/authorize/callback?state=st-surface", {
      headers: { cookie: `${kernelSurfaces().cookieNames.flow}=${session}` },
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body["error"]).toBe("invalid_request");
    expect(body["error_description"]).toBe("The sign-in state did not verify.");
  });
});
