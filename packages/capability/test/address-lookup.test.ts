/**
 * The kernel address lookup port against its seeded double (`IDN-12`, `NTF-01a`, `NTF-11`),
 * `bindPerson`, which binds a delegated caller's person by the browser sign-in's rule, and the
 * role lookup's double (`IDN-12` 12c) an app's tests bind for `read_app_roles`.
 */
import { describe, expect, it } from "vitest";

import { ADDRESS_LOOKUP_BATCH_LIMIT, AddressBatchTooLarge, bindPerson } from "../src/index.js";
import type { AddressLookup, AuthzContext, AuthzFacts, PersonBinding } from "../src/index.js";
import { captureLogger, createTestAddressLookup, createTestRoleLookup } from "../src/testing.js";
import { testContext } from "./helpers.js";

const subjects = (count: number): string[] => Array.from({ length: count }, (_, index) => `usr_${String(index)}`);

describe("the address lookup", () => {
  it("returns the seeded address of every subject in a batch of 100", async () => {
    const batch = subjects(ADDRESS_LOOKUP_BATCH_LIMIT);
    const lookup = createTestAddressLookup(Object.fromEntries(batch.map((sub) => [sub, `${sub}@example.test`])));
    const found = await lookup.lookup(batch);
    expect(found.size).toBe(100);
    expect(found.get("usr_0")).toBe("usr_0@example.test");
    expect(found.get("usr_99")).toBe("usr_99@example.test");
  });

  it("leaves out a subject with no address, the drain's undeliverable", async () => {
    const lookup = createTestAddressLookup({ usr_approver: "approver@example.test" });
    const found = await lookup.lookup(["usr_approver", "usr_unknown"]);
    expect([...found]).toEqual([["usr_approver", "approver@example.test"]]);
    expect(found.has("usr_unknown")).toBe(false);
  });

  it("refuses a call of 101 subjects before reading any", async () => {
    const lookup = createTestAddressLookup({ usr_0: "zero@example.test" });
    const refused = lookup.lookup(subjects(ADDRESS_LOOKUP_BATCH_LIMIT + 1));
    await expect(refused).rejects.toBeInstanceOf(AddressBatchTooLarge);
    await expect(refused).rejects.toMatchObject({ count: 101 });
    expect(lookup.calls).toEqual([]);
  });

  it("answers an empty batch with no addresses", async () => {
    expect((await createTestAddressLookup().lookup([])).size).toBe(0);
  });
});

describe("the role lookup double", () => {
  it("answers each seeded subject's roles sorted, and leaves out one with none", async () => {
    const lookup = createTestRoleLookup({ usr_lead: ["notes.user", "notes.admin"], usr_gone: [] });
    expect([...(await lookup.lookup(["usr_lead", "usr_gone", "usr_unknown"]))]).toEqual([["usr_lead", ["notes.admin", "notes.user"]]]);
  });

  it("answers a demotion and a removal set between calls in the next call", async () => {
    // A double fixed at seeding could not drive an app's refresh past its first read.
    const lookup = createTestRoleLookup({ usr_lead: ["notes.admin"] });
    lookup.set("usr_lead", ["notes.user"]);
    expect((await lookup.lookup(["usr_lead"])).get("usr_lead")).toEqual(["notes.user"]);
    lookup.set("usr_lead", []);
    expect((await lookup.lookup(["usr_lead"])).has("usr_lead")).toBe(false);
    expect(lookup.calls).toEqual([["usr_lead"], ["usr_lead"]]);
  });

  it("refuses a call of 101 subjects before reading any", async () => {
    const lookup = createTestRoleLookup({ usr_0: ["notes.user"] });
    await expect(lookup.lookup(subjects(ADDRESS_LOOKUP_BATCH_LIMIT + 1))).rejects.toMatchObject({ name: "AddressBatchTooLarge", count: 101 });
    expect(lookup.calls).toEqual([]);
  });
});

/** The app's person rows, keyed by address, as its browser sign-in binds them; `bound` maps subject to address. */
function personRows(addresses: readonly string[], bound: Readonly<Record<string, string>> = {}) {
  const rows = new Map<string, string | undefined>(addresses.map((address) => [address, undefined]));
  for (const [subject, address] of Object.entries(bound)) rows.set(address, subject);
  const binds: [string, string][] = [];
  const people: PersonBinding = {
    isBound: (subject) => Promise.resolve([...rows.values()].includes(subject)),
    bind: (subject, address) => {
      binds.push([subject, address]);
      if (rows.has(address)) rows.set(address, subject);
      return Promise.resolve();
    },
  };
  return { people, binds, subjectOf: (address: string) => rows.get(address) };
}

const PERSON = "usr_ada";
const ADDRESS = "ada@example.test";

const browser: AuthzContext = testContext({
  principal: { sub: PERSON, type: "user", email: ADDRESS },
  acting_for: { sub: PERSON, type: "user", email: ADDRESS },
});
// An agent client's token (`IDN-04`): the client is `sub`, the person `act.sub`, and no `email` (`JWT-04`).
const delegated: AuthzContext = testContext({
  principal: { sub: "cli_mcp", type: "service" },
  acting_for: { sub: PERSON, type: "user" },
});

describe("binding a caller to its person row (IDN-12)", () => {
  it("binds a person reaching the app only through an MCP client by the rule a browser sign-in binds them", async () => {
    const viaClient = personRows([ADDRESS]);
    const addresses = createTestAddressLookup({ [PERSON]: ADDRESS });
    const logger = captureLogger();
    expect(await bindPerson(delegated, { people: viaClient.people, addresses, logger })).toBe("bound");

    const viaBrowser = personRows([ADDRESS]);
    expect(await bindPerson(browser, { people: viaBrowser.people, addresses: createTestAddressLookup(), logger })).toBe("bound");

    // One bind call, the same subject and the same address either way: the address lands only where a browser sign-in puts it.
    expect(viaClient.binds).toEqual(viaBrowser.binds);
    expect(viaClient.subjectOf(ADDRESS)).toBe(PERSON);
    expect(addresses.calls).toEqual([[PERSON]]);
    expect(logger.lines).toEqual([]);
  });

  it("never looks up a subject that already has a row", async () => {
    const rows = personRows([ADDRESS], { [PERSON]: ADDRESS });
    const addresses = createTestAddressLookup({ [PERSON]: ADDRESS });
    const logger = captureLogger();
    expect(await bindPerson(delegated, { people: rows.people, addresses, logger })).toBe("already_bound");
    expect(await bindPerson(delegated, { people: rows.people, addresses, logger })).toBe("already_bound");
    expect(addresses.calls).toEqual([]);
    expect(rows.binds).toEqual([]);
  });

  it("re-binds a bound browser subject from its token's new email, with no lookup", async () => {
    const NEW = "ada@new.test";
    const rows = personRows([ADDRESS, NEW], { [PERSON]: ADDRESS });
    const addresses = createTestAddressLookup({ [PERSON]: ADDRESS });
    const moved = testContext({ principal: { sub: PERSON, type: "user", email: NEW }, acting_for: { sub: PERSON, type: "user", email: NEW } });
    expect(await bindPerson(moved, { people: rows.people, addresses, logger: captureLogger() })).toBe("bound");
    expect(rows.binds).toEqual([[PERSON, NEW]]);
    expect(rows.subjectOf(NEW)).toBe(PERSON);
    expect(addresses.calls).toEqual([]);
  });

  it("goes on unbound, logging no_address alone, for a browser token with no email, and asks nothing", async () => {
    const rows = personRows([ADDRESS]);
    const addresses = createTestAddressLookup({ [PERSON]: ADDRESS });
    const logger = captureLogger();
    const bare = testContext({ principal: { sub: PERSON, type: "user" }, acting_for: { sub: PERSON, type: "user" } });
    expect(await bindPerson(bare, { people: rows.people, addresses, logger })).toBe("unbound");
    expect(logger.lines.map((line) => line.fields)).toEqual([{ reason: "no_address" }]);
    expect(addresses.calls).toEqual([]);
    expect(rows.binds).toEqual([]);
  });

  it("takes only a verified context, never assembled facts (AUTHZ-01)", () => {
    const facts: AuthzFacts = { principal: delegated.principal, acting_for: delegated.acting_for, roles: [], scopes: [], claims: "fresh" };
    if (false) {
      // @ts-expect-error AUTHZ-01: unbranded facts are not a caller's identity.
      void bindPerson(facts, { people: personRows([]).people, addresses: createTestAddressLookup(), logger: captureLogger() });
    }
    expect(facts.claims).toBe("fresh");
  });

  it("looks a newly bound subject up once, and never again", async () => {
    const rows = personRows([ADDRESS]);
    const addresses = createTestAddressLookup({ [PERSON]: ADDRESS });
    const deps = { people: rows.people, addresses, logger: captureLogger() };
    expect(await bindPerson(delegated, deps)).toBe("bound");
    expect(await bindPerson(delegated, deps)).toBe("already_bound");
    expect(addresses.calls).toEqual([[PERSON]]);
  });

  it("logs a failed lookup's reason alone, never the address or the error's text, and goes on unbound", async () => {
    const rows = personRows([ADDRESS]);
    const failing: AddressLookup = { lookup: () => Promise.reject(new Error(`kernel said no for ${ADDRESS}`)) };
    const logger = captureLogger();
    expect(await bindPerson(delegated, { people: rows.people, addresses: failing, logger, correlation_id: "cor_1" })).toBe("unbound");
    expect(logger.lines).toEqual([
      { event: "person_lookup_failed", level: "warn", uncatalogued: false, fields: { reason: "lookup_failed", correlation_id: "cor_1" } },
    ]);
    expect(JSON.stringify(logger.lines)).not.toContain(ADDRESS);
    expect(rows.binds).toEqual([]);
  });

  it("goes on unbound, logging why, when the kernel answers no address for the subject", async () => {
    const rows = personRows([ADDRESS]);
    const logger = captureLogger();
    expect(await bindPerson(delegated, { people: rows.people, addresses: createTestAddressLookup(), logger })).toBe("unbound");
    expect(logger.lines.map((line) => line.fields)).toEqual([{ reason: "no_address" }]);
    expect(rows.binds).toEqual([]);
  });

  it("binds no service acting for itself, and asks nothing", async () => {
    const rows = personRows([ADDRESS]);
    const addresses = createTestAddressLookup({ svc_app: ADDRESS });
    const own = testContext({ principal: { sub: "svc_app", type: "service" }, acting_for: { sub: "svc_app", type: "service" } });
    expect(await bindPerson(own, { people: rows.people, addresses, logger: captureLogger() })).toBe("not_a_person");
    expect(addresses.calls).toEqual([]);
    expect(rows.binds).toEqual([]);
  });
});
