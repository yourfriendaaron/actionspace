/**
 * The Entra account-standing adapter: Graph's `accountEnabled` read for the
 * subject the Entra verifier keyed, a deleted account as `absent`, and every
 * answer that settles nothing (a missing permission, throttling, no
 * `accountEnabled`, a foreign tenant) thrown rather than read as disabled.
 * The address lookup: the accounts holding an address as an `smtp:` proxy
 * address, keyed as the verifier keys them, and anything indefinite thrown.
 */
import { captureLogger } from "@yourfriendaaron/capability/testing";
import { describe, expect, it } from "vitest";
import { createEntraAccountDirectory, entraAccountKey, managedIdentityGraphToken } from "../src/adapters/entra/accounts.js";
import { AccountDirectoryUnavailable } from "../src/identity/account-standing.js";

const TENANT = "11111111-2222-3333-4444-555555555555";
const OID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

/** An unsigned token shaped like Entra's, naming `tid`. */
const graphToken = (tid: string) =>
  ["e30", Buffer.from(JSON.stringify({ tid })).toString("base64url"), "sig"].join(".");

/** The tenant the fixture's token source names for a tenant asked for; a test may point it elsewhere. */
let tokenTenantOf = (tenantId: string) => tenantId;

function directory(
  answer: (url: string, init: RequestInit) => Response,
  tenants: readonly string[] = [TENANT],
  stableSubject?: "tenant-and-object" | "object",
) {
  const calls: { url: string; authorization: string | null }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, authorization: new Headers(init?.headers).get("authorization") });
    return answer(url, init ?? {});
  }) as typeof globalThis.fetch;
  const accounts = createEntraAccountDirectory({
    tenants,
    graphToken: async (tenantId) => graphToken(tokenTenantOf(tenantId)),
    logger: captureLogger(),
    fetch: fetchImpl,
    ...(stableSubject === undefined ? {} : { stableSubject }),
  });
  const standing = (idpSub: string) => accounts.standing(idpSub, { signal: new AbortController().signal });
  const owners = (address: string) => accounts.ownersOfAddress!(address, { signal: new AbortController().signal });
  const nameOf = (idpSub: string) => accounts.displayNameOf!(idpSub, { signal: new AbortController().signal });
  return { calls, standing, owners, nameOf };
}

const OTHER_OID = "ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee";

describe("createEntraAccountDirectory", () => {
  // Catches: a directory that asks no tenant, so every person reads as absent,
  // and one that cannot tell which tenant a bare object id belongs to.
  it("refuses a composition naming no tenant, or several for people keyed on the object id alone", () => {
    const answer = () => json({ value: [] });
    expect(() => directory(answer, [])).toThrow(/at least one tenant/);
    expect(() => directory(answer, [TENANT, OTHER_OID], "object")).toThrow(/exactly one tenant/);
    expect(() => directory(answer, [TENANT], "object")).not.toThrow();
  });
});

describe("ownersOfAddress", () => {
  // Catches: a filter that reads the lagging index (ConsistencyLevel) or
  // misses the proxyAddresses form Graph takes by default.
  // Catches too: an owner without the address it signs in with, so a person
  // who never signed in to the kernel is never signed in by assertion.
  it("asks Graph for the users holding the address as an smtp proxy address, at most two, and keys each as the verifier does", async () => {
    const { calls, owners } = directory(() =>
      json({
        value: [
          { id: OID, accountEnabled: true, proxyAddresses: ["SMTP:person@fixture.test", "smtp:alias@fixture.test"], userPrincipalName: "Person@fixture.test" },
        ],
      }),
    );
    expect(await owners("alias@fixture.test")).toEqual([{ idpSub: `${TENANT}:${OID}`, enabled: true, signInAddress: "Person@fixture.test" }]);
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe("/v1.0/users");
    expect(url.searchParams.get("$filter")).toBe("proxyAddresses/any(x:x eq 'smtp:alias@fixture.test')");
    expect(url.searchParams.get("$select")).toBe("id,accountEnabled,proxyAddresses,userPrincipalName");
    expect(url.searchParams.get("$top")).toBe("2");
    expect(calls[0]?.authorization).toBe(`Bearer ${graphToken(TENANT)}`);
  });

  // Catches: a guest, whom the verifier refuses at sign-in, made a kernel user
  // by assertion; and a tenant configured in upper case keying the person
  // apart from the lower-case `tid` the verifier stores, so they get two users.
  it("names no sign-in address for a guest, and keys on the tenant in lower case", async () => {
    const { owners } = directory(
      () =>
        json({
          value: [
            { id: OID, accountEnabled: true, proxyAddresses: ["smtp:alias@fixture.test"], userPrincipalName: "mallory_evil.test#ext#@fixture.onmicrosoft.com" },
          ],
        }),
      [TENANT.toUpperCase()],
    );
    expect(await owners("alias@fixture.test")).toEqual([{ idpSub: `${TENANT}:${OID}`, enabled: true }]);
  });

  // Catches: an account keyed `<tid>:<oid>` for a kernel whose verifier keys on oid alone, which no stored person matches.
  it("keys on the object id alone when the verifier does", async () => {
    const { owners } = directory(() => json({ value: [{ id: OID, accountEnabled: false, proxyAddresses: ["smtp:alias@fixture.test"] }] }), [TENANT], "object");
    expect(await owners("alias@fixture.test")).toEqual([{ idpSub: OID, enabled: false }]);
  });

  // Catches: a user Graph matched through a sip: or x500: address, or none, taken as the address's owner.
  it("drops a user that holds the address only as a non-smtp entry", async () => {
    const { owners } = directory(() =>
      json({
        value: [
          { id: OID, accountEnabled: true, proxyAddresses: ["sip:alias@fixture.test"] },
          { id: OTHER_OID, accountEnabled: true, proxyAddresses: ["SMTP:Alias@Fixture.test"] },
        ],
      }),
    );
    expect(await owners("alias@fixture.test")).toEqual([{ idpSub: `${TENANT}:${OTHER_OID}`, enabled: true }]);
  });

  // Catches: an apostrophe ending the OData string, so the address rewrites the filter.
  it("doubles a quote in the address and refuses one the filter cannot carry", async () => {
    const { calls, owners } = directory(() => json({ value: [] }));
    expect(await owners("o'neil@fixture.test")).toEqual([]);
    expect(new URL(calls[0]!.url).searchParams.get("$filter")).toBe("proxyAddresses/any(x:x eq 'smtp:o''neil@fixture.test')");
    for (const address of ["a b@fixture.test", "a)@fixture.test", "Upper@fixture.test", "no-at.fixture.test", "a@b@fixture.test"]) {
      await expect(owners(address)).rejects.toBeInstanceOf(AccountDirectoryUnavailable);
    }
    expect(calls).toHaveLength(1);
  });

  // Catches: a missing permission or a paged answer read as "nobody holds it".
  it.each([
    ["a 403", () => json({ error: {} }, 403)],
    ["a 429", () => json({ error: {} }, 429)],
    ["no value", () => json({})],
    ["a next page", () => json({ value: [], "@odata.nextLink": "https://graph.microsoft.com/v1.0/users?$skiptoken=x" })],
    ["a user without accountEnabled", () => json({ value: [{ id: OID, proxyAddresses: ["smtp:alias@fixture.test"] }] })],
  ])("throws for %s", async (_name, answer) => {
    const { owners } = directory(answer);
    await expect(owners("alias@fixture.test")).rejects.toBeInstanceOf(AccountDirectoryUnavailable);
  });

  // Catches: a token for another tenant reading the address as nobody's.
  it("throws when the Graph token names another tenant", async () => {
    tokenTenantOf = () => "99999999-2222-3333-4444-555555555555";
    try {
      const { calls, owners } = directory(() => json({ value: [] }));
      await expect(owners("alias@fixture.test")).rejects.toBeInstanceOf(AccountDirectoryUnavailable);
      expect(calls).toHaveLength(0);
    } finally {
      tokenTenantOf = (tenantId) => tenantId;
    }
  });
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("createEntraAccountDirectory", () => {
  it("reads accountEnabled for the object id, selecting it, with the tenant's Graph token", async () => {
    const { calls, standing } = directory(() => json({ accountEnabled: true }));
    expect(await standing(`${TENANT}:${OID}`)).toBe("enabled");
    expect(calls[0]?.url).toBe(`https://graph.microsoft.com/v1.0/users/${OID}?$select=accountEnabled`);
    expect(calls[0]?.authorization).toBe(`Bearer ${graphToken(TENANT)}`);
  });

  it("answers disabled for accountEnabled false", async () => {
    const { standing } = directory(() => json({ accountEnabled: false }));
    expect(await standing(`${TENANT}:${OID}`)).toBe("disabled");
  });

  it("answers absent for a user Graph no longer holds", async () => {
    const { standing } = directory(() => json({ error: { code: "Request_ResourceNotFound" } }, 404));
    expect(await standing(OID)).toBe("absent");
  });

  it("throws, never absent, when the Graph token it is given names another tenant", async () => {
    tokenTenantOf = () => "99999999-2222-3333-4444-555555555555";
    try {
      const { calls, standing } = directory(() => json({ error: { code: "Request_ResourceNotFound" } }, 404));
      await expect(standing(OID)).rejects.toBeInstanceOf(AccountDirectoryUnavailable);
      expect(calls).toHaveLength(0);
    } finally {
      tokenTenantOf = (tenantId) => tenantId;
    }
  });

  it("throws, never absent, for a 404 that is not Graph's missing user", async () => {
    const { standing } = directory(() => new Response("not found", { status: 404 }));
    await expect(standing(OID)).rejects.toBeInstanceOf(AccountDirectoryUnavailable);
  });

  it.each([401, 403, 429, 500, 503])("throws, never disabled, when Graph answers %i", async (status) => {
    const { standing } = directory(() => json({ error: {} }, status));
    await expect(standing(`${TENANT}:${OID}`)).rejects.toBeInstanceOf(AccountDirectoryUnavailable);
  });

  it("throws when the answer carries no accountEnabled", async () => {
    const { standing } = directory(() => json({ id: OID }));
    await expect(standing(OID)).rejects.toBeInstanceOf(AccountDirectoryUnavailable);
  });

  it("throws for a tenant it was not given, and calls nothing", async () => {
    const { calls, standing } = directory(() => json({ accountEnabled: false }));
    await expect(standing(`99999999-2222-3333-4444-555555555555:${OID}`)).rejects.toBeInstanceOf(AccountDirectoryUnavailable);
    await expect(standing(`${TENANT}:not-a-guid/../me`)).rejects.toBeInstanceOf(AccountDirectoryUnavailable);
    expect(calls).toHaveLength(0);
  });
});

describe("displayNameOf", () => {
  // Catches: a person an identity assertion signed in left nameless because
  // the name is never read, or read from a field the verifier's name claim
  // does not carry; and a blank or missing name stored as one.
  it("reads displayName for the object id, trimmed, and answers none for a blank name or a user Graph no longer holds", async () => {
    let body: unknown = { displayName: "  Pat Person " };
    const { calls, nameOf } = directory((url) =>
      url.includes(OTHER_OID) ? json({ error: { code: "Request_ResourceNotFound" } }, 404) : json(body),
    );
    expect(await nameOf(`${TENANT}:${OID}`)).toBe("Pat Person");
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe(`/v1.0/users/${OID}`);
    expect(url.searchParams.get("$select")).toBe("displayName");
    body = { displayName: "   " };
    expect(await nameOf(`${TENANT}:${OID}`)).toBeUndefined();
    body = {};
    expect(await nameOf(`${TENANT}:${OID}`)).toBeUndefined();
    expect(await nameOf(`${TENANT}:${OTHER_OID}`)).toBeUndefined();
  });

  it("throws, never answers none, when Graph refuses", async () => {
    const { nameOf } = directory(() => json({}, 403));
    await expect(nameOf(`${TENANT}:${OID}`)).rejects.toBeInstanceOf(AccountDirectoryUnavailable);
  });
});

describe("entraAccountKey", () => {
  it("splits <tid>:<oid> and takes the one tenant for a bare oid", () => {
    expect(entraAccountKey(`${TENANT}:${OID}`, [TENANT])).toEqual({ tenantId: TENANT, objectId: OID });
    expect(entraAccountKey(OID, [TENANT])).toEqual({ tenantId: TENANT, objectId: OID });
    expect(() => entraAccountKey(OID, [TENANT, "other"])).toThrow(AccountDirectoryUnavailable);
  });
});


function identityEndpoint(issued: string) {
  const asked: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    asked.push(String(input));
    return json({ access_token: issued, expires_on: "4102444800" });
  }) as typeof globalThis.fetch;
  const token = managedIdentityGraphToken({ endpoint: "http://identity.invalid/token", header: "h", tenantId: TENANT, logger: captureLogger(), fetch: fetchImpl });
  return { asked, token };
}

describe("managedIdentityGraphToken", () => {
  it("asks the identity endpoint for a Graph token, once, and refuses another tenant", async () => {
    const issued = graphToken(TENANT);
    const { asked, token } = identityEndpoint(issued);
    const signal = new AbortController().signal;
    expect(await token(TENANT, signal)).toBe(issued);
    expect(await token(TENANT, signal)).toBe(issued);
    expect(asked).toHaveLength(1);
    expect(new URL(asked[0]!).searchParams.get("resource")).toBe("https://graph.microsoft.com");
    await expect(token("99999999-2222-3333-4444-555555555555", signal)).rejects.toBeInstanceOf(AccountDirectoryUnavailable);
  });

  it("refuses a token from a managed identity whose home tenant is not the people's", async () => {
    const { token } = identityEndpoint(graphToken("99999999-2222-3333-4444-555555555555"));
    await expect(token(TENANT, new AbortController().signal)).rejects.toBeInstanceOf(AccountDirectoryUnavailable);
  });
});
