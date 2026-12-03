/**
 * The identity-assertion grant (ID-JAG over RFC 7523's jwt-bearer) through
 * the kernel's `/token`, on in-memory stores: a metadata client whose entry
 * opts in presents an ES256 assertion from the composition's one trusted
 * issuer, served with its discovery document and key set from a local HTTPS
 * fixture, and gets an access token for the person the assertion's email
 * names, with no consent page and no refresh token. Every refusal is
 * `invalid_grant` naming its cause, in the consumer guide's order, and an
 * unregistered issuer is refused before anything is fetched. An address no
 * stored one matches, in an alias domain, is looked up in the identity
 * provider's directory, and each account at the issuer stays linked to the
 * one person it first signed in.
 */

import { captureLogger } from "@yourfriendaaron/capability/testing";
import { jwtVerify } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createClientMetadataResolver } from "../src/protocol/client-metadata.js";
import { ALIAS_LOOKUP_DEADLINE_MS, createIssuerKeys, identityAssertionAliases } from "../src/protocol/identity-assertion.js";
import { createAssertionNameFill } from "../src/runtime.js";
import { KERNEL_LOG_EVENTS } from "../src/log-events.js";
import { configureKernelSurfaces, resetKernelSurfaces } from "../src/surfaces/config.js";
import { createProtocolSurface } from "../src/surfaces/protocol-surface.js";
import { resetKernelIdentity } from "../src/identity/policy.js";
import type { KernelIdentityConfig } from "../src/identity/policy.js";
import type { ClientRow } from "../src/db/identity/protocol.js";
import type { RoleRow } from "../src/db/identity/grants.js";
import type { KernelUserRow } from "../src/db/identity/users.js";
import type { IdentityAssertionStore, LinkOutcome } from "../src/db/identity/identity-assertions.js";
import { AccountDirectoryUnavailable } from "../src/identity/account-standing.js";
import type { AccountVerdict, AddressOwner } from "../src/identity/account-standing.js";
import type { IdentityAssertionAccess, IdentityAssertionAliases } from "../src/protocol/token-types.js";
import { AGENT_AUDIENCE, APP_AUDIENCE, ISSUER, MANIFEST, NOTES_APP as NOTES_APP_DEFINITION, configureFixtureIdentity } from "./identity-fixture.js";
import {
  LOOPBACK,
  PUBLIC_ADDRESS,
  countingLimiter,
  fixtureSigningKey,
  fixtureSurfacesConfig,
  memoryStores,
  startAssertionIssuer,
  startClientHost,
} from "./client-metadata-fixture.js";
import type { AssertionIssuer, ClientHost, MemoryStores } from "./client-metadata-fixture.js";

const JWT_BEARER = "urn:ietf:params:oauth:grant-type:jwt-bearer";
const PERSON = "usr_01IDJAGPERSON";
const STATE_SECRET = Buffer.alloc(32, 5);
/** The clock every leg reads: the kernel, the key cache and the issuer's `iat`. */
const NOW = new Date("2026-11-18T12:00:00.000Z");
const NOW_S = Math.floor(NOW.getTime() / 1000);

const NOTES_APP: ClientRow = {
  id: "app_01IDJAGNOTES",
  name: "notes",
  audience: APP_AUDIENCE,
  redirectUris: ["https://app.fixture.test/callback"],
  isAgentClient: false,
  clientSecretHash: undefined,
  clientSecretMac: undefined,
};

let host: ClientHost;
let idp: AssertionIssuer;
let clientId: string;
let stores: MemoryStores;
let people: KernelUserRow[];
let spent: Set<string>;
let verdicts: Map<string, AccountVerdict>;
/** The links the store holds: `issuer sub` to the person and whether it is live. */
let links: Map<string, { subject: string; live: boolean }>;
/** The directory's answer per address, and every address it was asked. */
let directory: Map<string, readonly AddressOwner[] | Error | "hang">;
let asked: string[];

function person(subject: string, email: string, extra: Partial<KernelUserRow> = {}): KernelUserRow {
  return { subject, idpSub: `idp-${subject}`, email, displayName: undefined, firstSeenAt: new Date(0), lastSeenAt: new Date(0), ...extra };
}

beforeAll(async () => {
  host = await startClientHost();
  clientId = host.url("/agent.json");
  idp = await startAssertionIssuer(host, "/idp", { audience: ISSUER, clientId, email: "person@fixture.test", now: NOW });
});

afterAll(async () => {
  resetKernelSurfaces();
  resetKernelIdentity();
  await host.close();
});

beforeEach(() => {
  host.hits.length = 0;
  host.routes.set("/agent.json", (_req, res) => {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ client_id: clientId, client_name: "Assistant", redirect_uris: ["https://assistant.fixture.test/cb"], token_endpoint_auth_method: "none" }));
  });
  people = [
    person(PERSON, "Person@Fixture.test"),
    person("usr_01IDJAGNOROLE", "norole@fixture.test"),
    person("usr_01IDJAGTWINA", "twin@fixture.test"),
    person("usr_01IDJAGTWINB", "TWIN@fixture.test"),
    person("usr_01IDJAGDISABLED", "disabled@fixture.test"),
  ];
  spent = new Set();
  links = new Map();
  directory = new Map();
  asked = [];
  verdicts = new Map([["idp-usr_01IDJAGDISABLED", "refused"]]);
  stores = memoryStores({
    clients: [NOTES_APP],
    principals: [],
    scopes: (subject, app) => (subject !== "usr_01IDJAGNOROLE" && app === "notes" ? ["notes:read", "notes:write"] : []),
    users: [],
  });
  stores.users = {
    ...stores.users,
    findBySubject: async (subject) => people.find((row) => row.subject === subject),
    findByExternalSubject: async (idpSub) => people.find((row) => row.idpSub === idpSub),
  };
});

/** The link table's rules in memory: one person per account for good, one live account per person. */
function memoryLink(issuer: string, sub: string, subject: string): LinkOutcome {
  const key = `${issuer} ${sub}`;
  const held = links.get(key);
  const otherLive = [...links.entries()].some(([other, link]) => other !== key && other.startsWith(`${issuer} `) && link.subject === subject && link.live);
  if (held === undefined) {
    if (otherLive) return "other_account";
    links.set(key, { subject, live: true });
    return "linked";
  }
  if (held.subject !== subject) return "other_person";
  if (!held.live && !otherLive) held.live = true;
  return held.live ? "linked" : "other_account";
}

/** `end_person_sessions`' release, as `users.endSessions` runs it. */
function release(subject: string): void {
  for (const link of links.values()) if (link.subject === subject) link.live = false;
}

function memoryAliases(deadlineMs?: number): IdentityAssertionAliases {
  return {
    domains: new Set(["fixture.test"]),
    ...(deadlineMs === undefined ? {} : { deadlineMs }),
    ownersOfAddress: async (address, { signal }) => {
      asked.push(address);
      const answer = directory.get(address) ?? [];
      if (answer instanceof Error) throw answer;
      if (answer === "hang") {
        return await new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
      }
      return answer;
    },
  };
}

/** The store the runtime builds, in memory: one spend per issuer and id, and the address lookup. */
function memoryAssertionStore(): IdentityAssertionStore {
  return {
    spend: async (issuer, jti) => {
      const key = `${issuer} ${jti}`;
      if (spent.has(key)) return false;
      spent.add(key);
      return true;
    },
    findUsersByEmail: async (email) => people.filter((row) => row.email.toLowerCase() === email.toLowerCase()).slice(0, 2),
    link: async (issuer, sub, subject) => memoryLink(issuer, sub, subject),
  };
}

async function surface(
  options: {
    optedIn?: boolean;
    trusted?: string | false;
    cooldownSeconds?: number;
    aliases?: IdentityAssertionAliases;
    identity?: Partial<KernelIdentityConfig>;
    firstSignIn?: IdentityAssertionAccess["firstSignIn"];
    nameUnnamed?: IdentityAssertionAccess["nameUnnamed"];
  } = {},
) {
  configureFixtureIdentity(options.identity);
  configureKernelSurfaces(fixtureSurfacesConfig(ISSUER));
  const signing = await fixtureSigningKey();
  const fetchOptions = { logger: captureLogger(), resolve: async () => [PUBLIC_ADDRESS], ca: host.ca, testDial: () => LOOPBACK };
  const now = () => NOW;
  const clientMetadata = {
    resolver: createClientMetadataResolver(
      {
        origins: [
          {
            origin: host.origin,
            resource: "notes",
            audience: AGENT_AUDIENCE,
            scopes: ["notes:read", "notes:write"],
            ...(options.optedIn === false ? {} : { identity_assertion: true }),
          },
        ],
      },
      { limiter: countingLimiter(), ...fetchOptions, now },
    ),
    record: async () => undefined,
  };
  const trusted = options.trusted ?? idp.issuer;
  const app = createProtocolSurface({
    signingKeys: { jwks: async () => ({ keys: [] }) },
    authorize: { ...stores, clientMetadata },
    token: {
      ...stores,
      accounts: { provider: "fixture", verdict: async (idpSub) => verdicts.get(idpSub) ?? "enabled" },
      activeSigningKey: async () => signing.material,
      clientSecrets: {
        check: async () => {
          throw new Error("a metadata client has no secret");
        },
      },
      issuer: ISSUER,
      now,
      clientMetadata,
      ...(trusted === false
        ? {}
        : {
            identityAssertion: {
              issuer: trusted,
              keyFor: createIssuerKeys(
                // Catches: a limit spread in as `undefined` replacing its default, which
                // made every fetch time out at once: every test here passes them so.
                { issuer: trusted, timeoutMs: undefined, cooldownSeconds: options.cooldownSeconds },
                { ...fetchOptions, now },
              ),
              store: memoryAssertionStore(),
              ...(options.aliases === undefined ? {} : { aliases: options.aliases }),
              ...(options.firstSignIn === undefined ? {} : { firstSignIn: options.firstSignIn }),
              ...(options.nameUnnamed === undefined ? {} : { nameUnnamed: options.nameUnnamed }),
            },
          }),
    },
    stateSecret: STATE_SECRET,
    authorizeLimit: { limiter: countingLimiter(), trustedProxyHops: 0 },
  });
  return { app, signing };
}

async function present(app: Awaited<ReturnType<typeof surface>>["app"], assertion: string, extra: Record<string, string> = {}) {
  const response = await app.request("/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: JWT_BEARER, client_id: clientId, assertion, resource: AGENT_AUDIENCE, ...extra }).toString(),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** An unsigned JWT with `alg: none`, which jose will not produce. */
function unsigned(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  // eslint-disable-next-line actionspace/no-multi-algorithm-validator -- the attack under test: an unsigned assertion, which the grant must refuse
  return `${part({ alg: "none", typ: "oauth-id-jag+jwt", kid: "issuer-key" })}.${part(claims)}.`;
}

const idpHits = () => host.hits.filter((path) => path.startsWith("/idp"));

describe("an assertion from the trusted issuer", () => {
  // Catches: the grant not wired to `/token`, or minting for the wrong person or app.
  it("signs in the person its email names, for the entry's app, with no refresh token", async () => {
    const { app, signing } = await surface();
    const { status, body } = await present(app, await idp.sign());
    expect(status).toBe(200);
    expect(body["token_type"]).toBe("Bearer");
    expect(body["scope"]).toBe("notes:read notes:write");
    expect(typeof body["expires_in"]).toBe("number");
    // Catches: a refresh token issued, which the guide forbids for this grant.
    expect("refresh_token" in body).toBe(false);
    const { payload: claims } = await jwtVerify(String(body["access_token"]), signing.publicKey, { algorithms: ["RS256"], currentDate: NOW });
    expect(claims.aud).toBe(AGENT_AUDIENCE);
    expect(claims.iss).toBe(ISSUER);
    // `IDN-04`: the metadata client acts; the person is the effective principal.
    expect(claims.sub).toBe(clientId);
    expect(claims["act"]).toMatchObject({ sub: PERSON, principal_type: "user" });
    expect(idpHits()).toEqual(["/idp/.well-known/openid-configuration", "/idp/jwks"]);
  });

  // Catches: keying the person on the assertion's `sub`, which is the issuer's id, not the kernel's.
  it("finds the person by email, never by sub", async () => {
    const { app, signing } = await surface();
    const { status, body } = await present(app, await idp.sign({ sub: "usr_01IDJAGNOROLE" }));
    expect(status).toBe(200);
    const { payload } = await jwtVerify(String(body["access_token"]), signing.publicKey, { algorithms: ["RS256"], currentDate: NOW });
    expect(payload["act"]).toMatchObject({ sub: PERSON });
  });

  // Catches: a person the kernel holds no name for, as an assertion's first
  // sign-in makes them, left nameless; a name looked up for a named person,
  // which costs a directory call per token; or one looked up for a refused one.
  it("asks the directory for the name of a person it holds none for, once the exchange is accepted", async () => {
    const named: string[] = [];
    const nameUnnamed: NonNullable<IdentityAssertionAccess["nameUnnamed"]> = async (row) => {
      named.push(row.subject);
    };
    const { app } = await surface({ nameUnnamed });
    expect((await present(app, await idp.sign())).status).toBe(200);
    expect(named).toEqual([PERSON]);

    people[0] = person(PERSON, "Person@Fixture.test", { displayName: "Pat Person" });
    expect((await present(app, await idp.sign())).status).toBe(200);
    expect((await present(app, await idp.sign({ email: "norole@fixture.test" }))).status).toBe(400);
    expect(named).toEqual([PERSON]);
  });

  // Catches: an audience compared by jose's array rule loosely, or the kernel issuer not required.
  it("takes the kernel's issuer as aud in a one-element array", async () => {
    const { app } = await surface();
    expect((await present(app, await idp.sign({ aud: [ISSUER] }))).status).toBe(200);
  });

  // Catches: skew applied in the wrong direction, refusing an assertion a slow clock just expired.
  it("allows 60 s of clock skew on exp", async () => {
    const { app } = await surface();
    expect((await present(app, await idp.sign({ iat: NOW_S - 330, exp: NOW_S - 30 }))).status).toBe(200);
  });

  // Catches: a key the issuer rotated in refused until the cached set expires, and an
  // unknown kid fetching the key set on every request instead of once per cooldown.
  it("fetches the key set again for an unknown kid, at most once per cooldown", async () => {
    const { app: eager } = await surface({ cooldownSeconds: 0 });
    expect((await present(eager, await idp.sign())).status).toBe(200);
    await idp.rotate();
    expect((await present(eager, await idp.sign())).status).toBe(200);
    expect(idpHits()).toEqual(["/idp/.well-known/openid-configuration", "/idp/jwks", "/idp/jwks"]);

    host.hits.length = 0;
    const { app: cooled } = await surface();
    expect((await present(cooled, await idp.sign())).status).toBe(200);
    await idp.rotate();
    expect((await present(cooled, await idp.sign())).body).toEqual({
      error: "invalid_grant",
      error_description: "No key in the assertion issuer's key set matches the assertion.",
    });
    expect(idpHits()).toEqual(["/idp/.well-known/openid-configuration", "/idp/jwks"]);
  });

  // Catches: the client's scope narrowing ignored, or a scope outside the entry's ceiling minted.
  it("narrows to the requested scope", async () => {
    const { app } = await surface();
    const { status, body } = await present(app, await idp.sign(), { scope: "notes:read" });
    expect(status).toBe(200);
    expect(body["scope"]).toBe("notes:read");
  });
});

describe("a refused assertion", () => {
  // Catches: the issuer checked only after discovery, so any `iss` makes the kernel fetch a URL it names.
  it("refuses an unregistered issuer before anything is fetched", async () => {
    const { app } = await surface();
    const { status, body } = await present(app, await idp.sign({ iss: host.url("/evil") }));
    expect(status).toBe(400);
    expect(body).toEqual({ error: "invalid_grant", error_description: "The assertion's issuer is not the one this kernel trusts." });
    expect(host.hits.filter((path) => path !== "/agent.json")).toEqual([]);
  });

  // Catches: a replayed assertion minting twice.
  it("refuses the same assertion presented twice", async () => {
    const { app } = await surface();
    const assertion = await idp.sign();
    expect((await present(app, assertion)).status).toBe(200);
    expect((await present(app, assertion)).body).toEqual({ error: "invalid_grant", error_description: "The assertion has already been used." });
  });

  it.each([
    // Catches: an assertion meant for another authorization server accepted here.
    ["an aud that is not the kernel's issuer", { aud: "https://other.fixture.test" }, "The assertion's audience is not this authorization server's issuer."],
    ["an aud array with no kernel issuer", { aud: ["https://other.fixture.test"] }, "The assertion's audience is not this authorization server's issuer."],
    // Catches: jose's containment rule admitting an assertion made for this server and another.
    ["an aud array naming another server beside the kernel", { aud: [ISSUER, "https://other.fixture.test"] }, "The assertion's audience is not this authorization server's issuer."],
    // Catches: one client redeeming an assertion issued to another.
    ["a client_id for another client", { client_id: "https://other.fixture.test/agent.json" }, "The assertion's client_id is not the client making this request."],
    // Catches: skew or expiry not enforced.
    ["an expired assertion", { iat: NOW_S - 600, exp: NOW_S - 120 }, "The assertion has expired."],
    // Catches: a future-dated assertion, which jose does not refuse without a maximum age.
    ["a future iat", { iat: NOW_S + 120, exp: NOW_S + 600 }, "The assertion's iat is in the future."],
    // Catches: an assertion with no subject accepted.
    ["no sub", { sub: undefined }, "The assertion carries no sub claim."],
    // Catches: a replay check skipped when the id is missing.
    ["no jti", { jti: undefined }, "The assertion carries no jti claim."],
  ])("refuses %s", async (_name, claims, description) => {
    const { app } = await surface();
    expect((await present(app, await idp.sign(claims))).body).toEqual({ error: "invalid_grant", error_description: description });
  });

  // Catches: another JWT type (an ID token, an access token) accepted as an assertion.
  it("refuses a typ that is not oauth-id-jag+jwt", async () => {
    const { app } = await surface();
    expect((await present(app, await idp.sign({}, { typ: "JWT" }))).body).toEqual({
      error: "invalid_grant",
      error_description: "The assertion's typ header is not oauth-id-jag+jwt.",
    });
  });

  // Catches: `SEC-03`: an unsigned or HMAC assertion verified.
  it("refuses alg none and HS256", async () => {
    const { app } = await surface();
    const claims = { iss: idp.issuer, sub: "s", aud: ISSUER, client_id: clientId, email: "person@fixture.test", jti: "j", iat: NOW_S, exp: NOW_S + 60 };
    const refusal = { error: "invalid_grant", error_description: "The assertion's signing algorithm is not accepted; ES256 and RS256 are." };
    expect((await present(app, unsigned(claims))).body).toEqual(refusal);
    expect((await present(app, await idp.signWithStrangerKey("HS256"))).body).toEqual(refusal);
  });

  // Catches: a signature by a key the issuer never published accepted under its kid.
  it("refuses an assertion signed by a key the issuer does not publish", async () => {
    const { app } = await surface();
    expect((await present(app, await idp.signWithStrangerKey("ES256"))).body).toEqual({
      error: "invalid_grant",
      error_description: "The assertion's signature does not verify.",
    });
  });

  // Catches: an address that names nobody, or names someone the provider disabled, still signed in.
  it("refuses an unknown email and a person disabled at the identity provider", async () => {
    const { app } = await surface();
    expect((await present(app, await idp.sign({ email: "nobody@fixture.test" }))).body).toEqual({
      error: "invalid_grant",
      error_description: "No kernel user has the assertion's email address.",
    });
    expect((await present(app, await idp.sign({ email: "disabled@fixture.test" }))).body["error"]).toBe("invalid_grant");
  });

  // Catches: the first of two people sharing an address picked.
  it("refuses an email two kernel users share, case ignored", async () => {
    const { app } = await surface();
    expect((await present(app, await idp.sign({ email: "twin@fixture.test" }))).body).toEqual({
      error: "invalid_grant",
      error_description: "More than one kernel user has the assertion's email address.",
    });
  });

  // Catches: auto-connect handing a person with no role an empty token instead of the no-access refusal.
  it("refuses a person with no role on the app", async () => {
    const { app } = await surface();
    expect((await present(app, await idp.sign({ email: "norole@fixture.test" }))).body).toEqual({
      error: "invalid_grant",
      error_description: "The person holds no role on this app.",
    });
  });

  // Catches: an app whose operator did not opt in reached without its consent page.
  it("refuses for an entry not opted in, before fetching the issuer", async () => {
    const { app } = await surface({ optedIn: false });
    expect((await present(app, await idp.sign())).body).toEqual({
      error: "invalid_grant",
      error_description: "This app does not accept auto-connect: sign in to it from the connector instead.",
    });
    expect(idpHits()).toEqual([]);
  });

  // Catches: `IDN-10a`: auto-connect bypassing `end_person_sessions`.
  it("refuses a person whose sessions were ended until they sign in to the kernel again", async () => {
    const { app } = await surface();
    const endedAt = new Date(NOW.getTime() - 60_000);
    people[0] = { ...people[0]!, sessionsEndedAt: endedAt, lastSeenAt: new Date(endedAt.getTime() - 60_000) };
    expect((await present(app, await idp.sign())).body).toEqual({
      error: "invalid_grant",
      error_description: "The person's sessions were ended; they must sign in to the kernel once before auto-connect works again.",
    });
    people[0] = { ...people[0]!, lastSeenAt: new Date(endedAt.getTime() + 1_000) };
    expect((await present(app, await idp.sign())).status).toBe(200);
  });
});

const actOf = async (body: Record<string, unknown>, publicKey: CryptoKey) =>
  (await jwtVerify(String(body["access_token"]), publicKey, { algorithms: ["RS256"], currentDate: NOW })).payload["act"];

describe("an address no kernel user has stored", () => {
  // Catches: a person whose assistant account carries a mailbox alias refused
  // although the identity provider says the alias is theirs.
  it("signs in the one enabled account the directory says holds it", async () => {
    directory.set("alias@fixture.test", [{ idpSub: `idp-${PERSON}`, enabled: true }]);
    const { app, signing } = await surface({ aliases: memoryAliases() });
    const { status, body } = await present(app, await idp.sign({ email: " Alias@Fixture.TEST " }));
    expect(status).toBe(200);
    expect(await actOf(body, signing.publicKey)).toMatchObject({ sub: PERSON, principal_type: "user" });
    // The address is asked trimmed and in lower case.
    expect(asked).toEqual(["alias@fixture.test"]);
  });

  // Catches: the directory consulted, and its latency paid, when the stored address already names the person.
  it("never asks the directory when a stored address matches", async () => {
    const { app } = await surface({ aliases: memoryAliases() });
    expect((await present(app, await idp.sign())).status).toBe(200);
    expect(asked).toEqual([]);
  });

  // Catches: alias lookup running for a kernel whose composition did not opt in.
  it("is refused as before without alias domains", async () => {
    directory.set("alias@fixture.test", [{ idpSub: `idp-${PERSON}`, enabled: true }]);
    const { app } = await surface();
    expect((await present(app, await idp.sign({ email: "alias@fixture.test" }))).body).toEqual({
      error: "invalid_grant",
      error_description: "No kernel user has the assertion's email address.",
    });
  });

  // Catches: an address in another domain (a guest's, a lookalike) sent to the directory.
  it("refuses an address outside the alias domains without asking the directory", async () => {
    const { app } = await surface({ aliases: memoryAliases() });
    for (const email of ["alias@other.test", "alias@evil.fixture.test", "alias@fixture.test.evil"]) {
      expect((await present(app, await idp.sign({ email }))).body).toEqual({
        error: "invalid_grant",
        error_description: "No kernel user has the assertion's email address, and its domain is not one whose aliases are looked up.",
      });
    }
    expect(asked).toEqual([]);
  });

  // Catches: an address a directory filter cannot carry answered "retry later", though no retry can succeed.
  it("refuses an address the directory is never asked about", async () => {
    const { app } = await surface({ aliases: memoryAliases() });
    expect((await present(app, await idp.sign({ email: 'a"b@fixture.test' }))).body).toEqual({
      error: "invalid_grant",
      error_description: "The assertion's email address is not one the directory is asked about.",
    });
    expect(asked).toEqual([]);
  });

  // Catches: the runtime booting with alias domains its directory cannot look up, so every alias is refused.
  it("is built for a composition only with alias domains and a directory that looks addresses up", () => {
    const standing = async () => "enabled" as const;
    expect(identityAssertionAliases({}, undefined)).toBeUndefined();
    expect(() => identityAssertionAliases({ aliasDomains: ["fixture.test"] }, { provider: "fixture", standing })).toThrow(/ownersOfAddress/);
    const aliases = identityAssertionAliases({ aliasDomains: ["fixture.test"] }, { provider: "fixture", standing, ownersOfAddress: async () => [] });
    expect([...(aliases?.domains ?? [])]).toEqual(["fixture.test"]);
  });

  it.each([
    // Catches: an address the directory does not know matched to anyone.
    ["no account", [], "No kernel user has the assertion's email address, and the identity provider's directory names no account holding it."],
    // Catches: the first of two accounts picked.
    [
      "two accounts",
      [
        { idpSub: `idp-${PERSON}`, enabled: true },
        { idpSub: "idp-usr_01IDJAGNOROLE", enabled: true },
      ],
      "The identity provider's directory names more than one account holding the assertion's email address.",
    ],
    // Catches: a disabled account's alias signing its person in.
    ["a disabled account", [{ idpSub: `idp-${PERSON}`, enabled: false }], "The account holding the assertion's email address is disabled at the identity provider."],
  ])("refuses an address the directory gives %s", async (_name, owners, description) => {
    directory.set("alias@fixture.test", owners);
    const { app } = await surface({ aliases: memoryAliases() });
    expect((await present(app, await idp.sign({ email: "alias@fixture.test" }))).body).toEqual({ error: "invalid_grant", error_description: description });
  });

  // Catches: a directory error or a slow directory read as a match or as a
  // final refusal; it is the provider's wait, answered 503 to retry.
  it("answers 503 to retry when the directory fails or passes its deadline", async () => {
    const retry = {
      error: "temporarily_unavailable",
      error_description: "The identity provider's directory did not answer who holds the assertion's email address; retry later.",
    };
    directory.set("alias@fixture.test", new Error("Graph answered 403"));
    const { app } = await surface({ aliases: memoryAliases() });
    expect(await present(app, await idp.sign({ email: "alias@fixture.test" }))).toEqual({ status: 503, body: retry });
    directory.set("alias@fixture.test", "hang");
    const { app: slow } = await surface({ aliases: memoryAliases(20) });
    expect(await present(slow, await idp.sign({ email: "alias@fixture.test" }))).toEqual({ status: 503, body: retry });
  });

  // Catches: a person disabled at the provider after the lookup still minted:
  // the standing check runs on the person the alias named.
  it("runs the standing check on the person the alias names", async () => {
    directory.set("alias@fixture.test", [{ idpSub: "idp-usr_01IDJAGDISABLED", enabled: true }]);
    const { app } = await surface({ aliases: memoryAliases() });
    expect((await present(app, await idp.sign({ email: "alias@fixture.test" }))).body).toEqual({
      error: "invalid_grant",
      error_description: "The person's account is disabled or no longer exists at the identity provider.",
    });
  });
});

describe("a directory account that never signed in to the kernel", () => {
  const NEWCOMER = "usr_01IDJAGNEWCOMER";
  const OWNER = { idpSub: "idp-usr_01NEVERSEEN", enabled: true, signInAddress: "New@Fixture.test" };
  const WIKI_APP = { name: "wiki", label: "Wiki", scopes: ["wiki:read"], roles: [{ name: "wiki.user", label: "wiki access" }] };
  const identity = (grants: unknown[]): Partial<KernelIdentityConfig> => ({
    apps: [NOTES_APP_DEFINITION, WIKI_APP],
    manifest: () =>
      ({
        ...MANIFEST,
        apps: [...MANIFEST.apps, { name: "wiki", base_url: "https://wiki.fixture.test" }],
        resources: [...MANIFEST.resources, "https://wiki.fixture.test"],
      }) as typeof MANIFEST,
    automaticGrants: grants,
  });
  const declaration = (domains: string[], app = "notes") => ({
    app,
    role: `${app}.user`,
    on: "first_sign_in",
    email_domains: domains,
    decided_in: "docs/adr/0042-notes-for-fixture.md",
    reason: "Everyone at Fixture reads the notes.",
  });
  let created: { idpSub: string; email: string }[];
  /** The runtime's insert in memory: the person the directory's account names, created once. */
  const firstSignIn: NonNullable<IdentityAssertionAccess["firstSignIn"]> = async ({ idpSub, email }) => {
    created.push({ idpSub, email });
    const row = person(NEWCOMER, email, { idpSub });
    people.push(row);
    return row;
  };
  /** The roles the kernel's database holds, as `app role`: the reconcile writes them. */
  let held: Set<string>;
  beforeEach(() => {
    created = [];
    held = new Set(["notes notes.user", "wiki wiki.user"]);
    stores.grants = {
      ...stores.grants,
      findRole: async (app, role) => (held.has(`${app} ${role}`) ? ({ id: `rol_${role}`, appName: app, name: role } as unknown as RoleRow) : undefined),
    };
  });

  // Catches: auto-connect refused for everyone who has not visited the web
  // app, though their role comes to them automatically at first sign-in.
  it("signs them in for the first time when an automatic grant gives their sign-in address a role on the app", async () => {
    directory.set("alias@fixture.test", [OWNER]);
    const { app, signing } = await surface({ aliases: memoryAliases(), identity: identity([declaration(["fixture.test"])]), firstSignIn });
    const { status, body } = await present(app, await idp.sign({ email: "alias@fixture.test" }));
    expect(status).toBe(200);
    expect(await actOf(body, signing.publicKey)).toMatchObject({ sub: NEWCOMER, principal_type: "user" });
    // Keyed on the directory's subject and stored with the address sign-in stores, never the assertion's.
    expect(created).toEqual([{ idpSub: OWNER.idpSub, email: "New@Fixture.test" }]);
    // The next presentation finds the person the first one created.
    expect((await present(app, await idp.sign({ email: "alias@fixture.test" }))).status).toBe(200);
    expect(created).toHaveLength(1);
  });

  it.each([
    // Catches: a kernel user created for a person no automatic grant reaches, whose role only an administrator gives.
    ["no automatic grant names the sign-in address's domain", [OWNER], [declaration(["other.test"])], true],
    // Catches: a person created whom an automatic grant on another app alone reaches.
    ["the automatic grant is for another app", [OWNER], [declaration(["fixture.test"], "wiki")], true],
    // Catches: the assertion's address stored, or the person created, when the directory names no sign-in address.
    ["the directory names no sign-in address", [{ idpSub: OWNER.idpSub, enabled: true }], [declaration(["fixture.test"])], true],
    // Catches: a runtime that wires no first sign-in creating someone anyway.
    ["the runtime wires no first sign-in", [OWNER], [declaration(["fixture.test"])], false],
    // Catches: a person created whose role the reconcile has not written, so the grant is skipped and never applied again.
    ["the kernel holds no row for the granted role", [OWNER], [declaration(["fixture.test"])], true, false],
  ])("refuses and writes nothing when %s", async (_name, owners, grants, wired, roleHeld = true) => {
    if (!roleHeld) held.clear();
    directory.set("alias@fixture.test", owners);
    const { app } = await surface({ aliases: memoryAliases(), identity: identity(grants), ...(wired ? { firstSignIn } : {}) });
    expect((await present(app, await idp.sign({ email: "alias@fixture.test" }))).body).toEqual({
      error: "invalid_grant",
      error_description: "The account holding the assertion's email address has not signed in to the kernel, and no automatic grant gives it a role on this app.",
    });
    expect(created).toEqual([]);
  });

  // Catches: a directory that keys people differently from the provider
  // sign-in making a second user for someone who signed in, which escapes their ended sessions (`IDN-10a`).
  it("refuses an account whose sign-in address a kernel user already holds", async () => {
    directory.set("alias@fixture.test", [{ ...OWNER, signInAddress: "person@fixture.test" }]);
    const { app } = await surface({ aliases: memoryAliases(), identity: identity([declaration(["fixture.test"])]), firstSignIn });
    expect((await present(app, await idp.sign({ email: "alias@fixture.test" }))).body).toEqual({
      error: "invalid_grant",
      error_description:
        "A kernel user already signs in with the address the directory gives this account, under another subject; the directory and the sign-in key people differently.",
    });
    expect(created).toEqual([]);
  });
});

describe("an account's link to its person", () => {
  const OTHER = "usr_01IDJAGOTHER";

  // Catches: an address IT gives to a new person carrying the departed
  // person's assistant account onto them, by alias or by primary address.
  it("never signs another person in with an account linked to someone", async () => {
    people.push(person(OTHER, "other@fixture.test"));
    const { app } = await surface({ aliases: memoryAliases() });
    expect((await present(app, await idp.sign({ sub: "acct-1" }))).status).toBe(200);
    const refusal = {
      error: "invalid_grant",
      error_description: "The assertion's account at its issuer is linked to another kernel user; it never signs in anyone else.",
    };
    // The address now another person's primary.
    expect((await present(app, await idp.sign({ sub: "acct-1", email: "other@fixture.test" }))).body).toEqual(refusal);
    // The address now another person's alias.
    directory.set("alias@fixture.test", [{ idpSub: `idp-${OTHER}`, enabled: true }]);
    expect((await present(app, await idp.sign({ sub: "acct-1", email: "alias@fixture.test" }))).body).toEqual(refusal);
  });

  // Catches: a second account claiming a linked person's address signing in
  // as them, and the person locked out for good once they move accounts.
  it("refuses a second account for a linked person until their sessions are ended, and keeps the released account theirs", async () => {
    people.push(person(OTHER, "other@fixture.test"));
    const { app } = await surface();
    expect((await present(app, await idp.sign({ sub: "acct-1" }))).status).toBe(200);
    expect((await present(app, await idp.sign({ sub: "acct-2" }))).body).toEqual({
      error: "invalid_grant",
      error_description: "The person is linked to another account at the assertion's issuer; an administrator ending their sessions releases it.",
    });
    release(PERSON);
    expect((await present(app, await idp.sign({ sub: "acct-2" }))).status).toBe(200);
    // The released account still never reaches anyone else.
    expect((await present(app, await idp.sign({ sub: "acct-1", email: "other@fixture.test" }))).body["error_description"]).toBe(
      "The assertion's account at its issuer is linked to another kernel user; it never signs in anyone else.",
    );
  });

  // Catches: a refused presentation (no role) linking the account anyway.
  it("links nothing when the grant is refused", async () => {
    const { app } = await surface();
    expect((await present(app, await idp.sign({ sub: "acct-1", email: "norole@fixture.test" }))).status).toBe(400);
    expect(links.size).toBe(0);
  });
});

describe("with no trusted issuer configured", () => {
  // Catches: the grant served, or advertised, by a kernel that never opted in.
  it("answers unsupported_grant_type and leaves the grant out of the metadata", async () => {
    const { app } = await surface({ trusted: false });
    expect((await present(app, await idp.sign())).body).toEqual({
      error: "unsupported_grant_type",
      error_description: "The grant_type is not one the kernel supports.",
    });
    const closed = (await (await app.request("/.well-known/oauth-authorization-server")).json()) as { grant_types_supported: string[] };
    expect(closed.grant_types_supported).not.toContain(JWT_BEARER);

    const { app: open } = await surface();
    const listed = (await (await open.request("/.well-known/oauth-authorization-server")).json()) as { grant_types_supported: string[] };
    expect(listed.grant_types_supported).toContain(JWT_BEARER);
  });
});

describe("the name fill when the directory gives no name", () => {
  // A database any write reaches fails the case: an unanswered lookup stores nothing.
  const db = new Proxy({}, { get: () => { throw new Error("the name fill wrote with no name"); } }) as never;

  // Catches: a directory failure thrown into the exchange instead of logged
  // as directory_name_unavailable, or logged without its provider and cause.
  it("logs a directory that refuses and goes on unnamed", async () => {
    const logger = captureLogger({ events: KERNEL_LOG_EVENTS });
    const fill = createAssertionNameFill({ db, logger }, {
      provider: "fixture",
      standing: async () => "enabled",
      displayNameOf: async () => {
        throw new AccountDirectoryUnavailable("directory down");
      },
    });
    await expect(fill(person(PERSON, "person@fixture.test"))).resolves.toBeUndefined();
    expect(logger.events("directory_name_unavailable")).toEqual([
      expect.objectContaining({ level: "warn", uncatalogued: false, fields: { provider: "fixture", reason: "AccountDirectoryUnavailable" } }),
    ]);
  });

  // Catches: a lookup with no deadline holding the exchange open, or one that
  // passes it left running instead of aborted.
  it("aborts a lookup past the directory deadline, logs it and goes on unnamed", async () => {
    vi.useFakeTimers();
    try {
      const logger = captureLogger({ events: KERNEL_LOG_EVENTS });
      let signal: AbortSignal | undefined;
      const fill = createAssertionNameFill({ db, logger }, {
        provider: "fixture",
        standing: async () => "enabled",
        displayNameOf: (_idpSub, options) => {
          signal = options.signal;
          return new Promise<string>(() => undefined);
        },
      });
      const done = fill(person(PERSON, "person@fixture.test"));
      await vi.advanceTimersByTimeAsync(ALIAS_LOOKUP_DEADLINE_MS);
      await expect(done).resolves.toBeUndefined();
      expect(signal?.aborted).toBe(true);
      expect(logger.events("directory_name_unavailable")).toEqual([
        expect.objectContaining({ fields: { provider: "fixture", reason: "AccountDirectoryUnavailable" } }),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});
