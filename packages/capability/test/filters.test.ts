/**
 * Key-kind filters and link capabilities (`API-12`, `CAP-14`): the builders a
 * list capability's input declares them with, the value the handler receives,
 * the refusal of a value the key kind's normaliser rejects, and what the
 * serialized registry carries of them.
 */
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  KEY_KINDS,
  Registry,
  createInvoker,
  givenKey,
  givenRecord,
  keyFilter,
  keyKind,
  listInput,
  listOutput,
  pageResult,
  readListFilters,
} from "../src/index.js";
import { mountRest } from "../src/surfaces/rest.js";
import { descriptor, silentLogger, testContext, testPorts } from "./helpers.js";

const PlaceFilters = { country: keyFilter(KEY_KINDS.country), city: keyFilter(KEY_KINDS.city) };

const list = (name: string, input: z.ZodType, seen: unknown[] = []): Parameters<typeof descriptor>[0] => ({
  name,
  audit_action: `crm.${name}`,
  required_scope: "crm:read",
  side_effects: ["read"],
  resource_type: "crm.firm",
  rest: { method: "GET", path: `/v1/${name}` },
  input,
  output: listOutput(z.string()),
  handler: async (given: unknown) => {
    seen.push(given);
    return pageResult(given as { page: number; page_size: 10 }, [], 0);
  },
});

function restApp(caps: Array<Parameters<typeof descriptor>[0]>): { app: Hono; registry: Registry } {
  const registry = new Registry();
  for (const cap of caps) registry.define(descriptor(cap));
  const app = new Hono();
  mountRest(app, {
    logger: silentLogger,
    registry,
    invoke: createInvoker(testPorts().ports),
    authenticate: async () => testContext(),
    typeBaseUri: "https://acme.com/errors",
    newCorrelationId: () => "cor_minted",
    newRequestId: () => "req_01",
    build: { stamp: "test_build" },
  });
  return { app, registry };
}

const rowOf = (registry: Registry, name: string) => {
  const row = registry.serialize().find((entry) => entry.name === name);
  if (row === undefined) throw new Error(`no ${name} in the snapshot`);
  return row;
};

describe("keyFilter", () => {
  it("is an optional field of a list input, beside the paging fields and the sort", () => {
    const input = listInput({ sort: ["name"], filters: PlaceFilters });
    expect(input.parse({})).toEqual({ page: 1, page_size: 10, order: "asc" });
    expect(input.parse({ city: "PTLIS", page: 2 })).toEqual({ city: "PTLIS", page: 2, page_size: 10, order: "asc" });
  });

  it("hands the handler the value through the key kind's normaliser", () => {
    const input = listInput({ filters: { ...PlaceFilters, email_domain: keyFilter(KEY_KINDS.email_domain) } });
    expect(input.parse({ country: " pt ", city: "pt lis", email_domain: "Someone@Verrowmere.Example." })).toEqual({
      country: "PT",
      city: "PTLIS",
      email_domain: "verrowmere.example",
      page: 1,
      page_size: 10,
    });
  });

  it("refuses a value the normaliser rejects, naming the field", () => {
    const refused = listInput({ filters: PlaceFilters }).safeParse({ city: "Lisbon" });
    expect(refused.success).toBe(false);
    expect(refused.error?.issues).toEqual([
      expect.objectContaining({ code: "custom", path: ["city"], message: 'Not a value of the key kind "city".' }),
    ]);
    expect(listInput({ filters: PlaceFilters }).safeParse({ city: "" }).success).toBe(false);
    expect(listInput({ filters: PlaceFilters }).safeParse({ city: "x".repeat(321) }).success).toBe(false);
  });

  it("takes a key kind an app declared, and nothing that is not one", () => {
    const sku = keyKind("product_code", (value) => (/^[A-Z]{3}-\d{4}$/.test(value.toUpperCase()) ? value.toUpperCase() : undefined));
    expect(listInput({ filters: { sku: keyFilter(sku) } }).parse({ sku: "abc-1234" })).toMatchObject({ sku: "ABC-1234" });
    expect(() => keyFilter("city" as never)).toThrow(/keyFilter: takes a key kind/);
    expect(() => givenKey({ name: "city" } as never)).toThrow(/givenKey: takes a key kind/);
  });

  it("reads an email address's domain as the email-domain kind reads it, so the two kinds agree on one form", () => {
    for (const address of ["Dot@Dotfirm.Example.", "plain@dotfirm.example", "A.B@Sub.Dotfirm.Example"]) {
      const email = KEY_KINDS.email.normalise(address);
      expect(email, address).toBeDefined();
      expect(email?.slice(email.indexOf("@") + 1), address).toBe(KEY_KINDS.email_domain.normalise(address));
      expect(email, address).toBe(email?.toLowerCase());
      expect(KEY_KINDS.email.normalise(email ?? ""), address).toBe(email);
    }
    expect(KEY_KINDS.email.normalise("Dot@Dotfirm.Example.")).toBe("dot@dotfirm.example");
    expect(KEY_KINDS.email.normalise("dot@dotfirm.example..")).toBeUndefined();
    expect(KEY_KINDS.email.normalise("a@b@dotfirm.example")).toBeUndefined();
  });

  it("refuses a filter named as the list's own paging and sorting fields", () => {
    for (const name of ["page", "page_size", "sort", "order"]) {
      expect(() => listInput({ sort: ["name"], filters: { [name]: keyFilter(KEY_KINDS.city) } }), name).toThrow(
        new RegExp(`listInput: a filter is named "${name}".*API-10`),
      );
      expect(() => listInput({ filters: { [name]: z.string().max(10).optional() } }), name).toThrow(/listInput: a filter is named/);
    }
  });

  it("publishes the field as the text a caller writes", () => {
    const published = z.toJSONSchema(listInput({ filters: PlaceFilters }), { io: "input" }) as { properties: Record<string, unknown>; required?: string[] };
    expect(published.properties["city"]).toEqual({ type: "string", minLength: 1, maxLength: 320 });
    expect(published.required ?? []).not.toContain("city");
  });
});

describe("a list capability with a key-kind filter, over REST", () => {
  it("normalises the filter from the query string before the handler sees it", async () => {
    const seen: unknown[] = [];
    const { app } = restApp([list("list_firms", listInput({ sort: ["name"], filters: PlaceFilters }), seen)]);
    const answered = await app.request("/v1/list_firms?city=pt-lis&country=pt&page=2");
    expect(answered.status).toBe(200);
    expect(seen).toEqual([{ city: "PTLIS", country: "PT", page: 2, page_size: 10, order: "asc" }]);
  });

  it("refuses a value the normaliser rejects as a validation error, and never as an empty page (ERR-09)", async () => {
    const seen: unknown[] = [];
    const { app } = restApp([list("list_firms", listInput({ filters: PlaceFilters }), seen)]);
    const refused = await app.request("/v1/list_firms?city=Lisbon");
    expect(refused.status).toBe(422);
    const problem = (await refused.json()) as { code: string; errors: unknown[] };
    expect(problem.code).toBe("invalid_input");
    expect(problem.errors).toEqual([{ path: "city", code: "custom", message: 'Not a value of the key kind "city".' }]);
    expect(seen).toEqual([]);
  });
});

describe("a link capability", () => {
  it("is given one record by its id, or one shared key through its normaliser", () => {
    const byRecord = listInput({ filters: { firm_id: givenRecord("crm.firm") } });
    expect(byRecord.parse({ firm_id: "frm_1" })).toEqual({ firm_id: "frm_1", page: 1, page_size: 10 });
    expect(byRecord.safeParse({}).success).toBe(false);
    expect(byRecord.safeParse({ firm_id: "x".repeat(65) }).success).toBe(false);
    const byUuid = listInput({ filters: { firm_id: givenRecord("crm.firm", z.uuid()) } });
    expect(byUuid.safeParse({ firm_id: "frm_1" }).success).toBe(false);

    const byKey = listInput({ filters: { email_domain: givenKey(KEY_KINDS.email_domain) } });
    expect(byKey.parse({ email_domain: "A@Tasselby.Example" })).toMatchObject({ email_domain: "tasselby.example" });
    expect(byKey.safeParse({}).success).toBe(false);
    expect(byKey.safeParse({ email_domain: "not a domain" }).success).toBe(false);
    expect(() => givenRecord("firm" as never)).toThrow(/CAP-27/);
  });

  it("binds the given record from the route", async () => {
    const seen: unknown[] = [];
    const cap = list("list_linked_firms", listInput({ filters: { firm_id: givenRecord("crm.firm") } }), seen);
    const { app } = restApp([{ ...cap, rest: { method: "GET", path: "/v1/firms/{firm_id}/linked" } }]);
    expect((await app.request("/v1/firms/frm_7/linked")).status).toBe(200);
    expect(seen).toEqual([{ firm_id: "frm_7", page: 1, page_size: 10 }]);
  });
});

describe("the serialized registry (CAP-14)", () => {
  const { registry } = restApp([
    list("list_firms", listInput({ sort: ["name"], filters: { ...PlaceFilters, status: z.enum(["open", "closed"]).optional() } })),
    list("list_linked_firms", listInput({ filters: { firm_id: givenRecord("crm.firm"), city: keyFilter(KEY_KINDS.city) } })),
    list("list_firms_at_domain", listInput({ filters: { email_domain: givenKey(KEY_KINDS.email_domain) } })),
    list("list_widgets", listInput()),
  ]);

  it("carries each field that filters on a key kind, sorted by field, and no other filter", () => {
    expect(rowOf(registry, "list_firms").key_filters).toEqual([
      { field: "city", key_kind: "city", required: false },
      { field: "country", key_kind: "country", required: false },
    ]);
    expect(rowOf(registry, "list_firms").link).toBeNull();
    expect(rowOf(registry, "list_widgets")).toMatchObject({ key_filters: null, link: null });
  });

  it("marks a link capability with the field it is given and what that field names", () => {
    expect(rowOf(registry, "list_linked_firms")).toMatchObject({
      key_filters: [{ field: "city", key_kind: "city", required: false }],
      link: { given: "record", field: "firm_id", resource_type: "crm.firm" },
    });
    expect(rowOf(registry, "list_firms_at_domain")).toMatchObject({
      key_filters: [{ field: "email_domain", key_kind: "email_domain", required: true }],
      link: { given: "shared_key", field: "email_domain", key_kind: "email_domain" },
    });
  });

  it("answers, from the snapshot alone, which capabilities filter on a key kind and through which field", () => {
    const filtering = (kind: string) =>
      registry.serialize().flatMap((row) =>
        (row.key_filters ?? []).filter((filter) => filter.key_kind === kind).map((filter) => [row.name, filter.field, row.link?.given ?? "list"]),
      );
    expect(filtering("city")).toEqual([
      ["list_firms", "city", "list"],
      ["list_linked_firms", "city", "record"],
    ]);
    expect(filtering("email_domain")).toEqual([["list_firms_at_domain", "email_domain", "shared_key"]]);
    expect(filtering("email")).toEqual([]);
  });

  it("still reads a filter through a copy Zod makes of its schema", () => {
    const described = listInput({ filters: { city: keyFilter(KEY_KINDS.city).describe("The UN/LOCODE of a city.") } });
    expect(readListFilters(described).key_filters).toEqual([{ field: "city", key_kind: "city", required: false }]);
  });
});

describe("define() and a filter declared where the registry does not read it", () => {
  const refusal = (input: z.ZodType): string => {
    try {
      new Registry().define(descriptor(list("list_firms", input)));
    } catch (error) {
      return (error as Error).message;
    }
    return "";
  };

  it("refuses one outside a list input", () => {
    expect(refusal(z.strictObject({ city: keyFilter(KEY_KINDS.city) }))).toMatch(/does not page.*API-12/s);
  });

  it("refuses one nested below the top level", () => {
    const nested = listInput({ filters: { where: z.strictObject({ city: keyFilter(KEY_KINDS.city) }).optional() } });
    expect(refusal(nested)).toMatch(/"where" nests a key-kind filter/);
  });

  it("refuses a link capability given two things, and one whose given record is optional", () => {
    const two = listInput({ filters: { firm_id: givenRecord("crm.firm"), email_domain: givenKey(KEY_KINDS.email_domain) } });
    expect(refusal(two)).toMatch(/"email_domain" and "firm_id" are each what a link capability is given/);
    expect(refusal(listInput({ filters: { firm_id: givenRecord("crm.firm").optional() } }))).toMatch(/"firm_id" is what a link capability is given, and is optional/);
  });

  it("refuses a wrapper that answers a value the schema refuses: .catch() and .nullable()", () => {
    const caught = listInput({ filters: { city: keyFilter(KEY_KINDS.city).catch(undefined) } });
    expect(caught.parse({ city: "Lisbon" })).toEqual({ city: undefined, page: 1, page_size: 10 });
    expect(refusal(caught)).toMatch(/"city" wraps a key-kind filter or a given record in \.catch\(\).*API-12/s);
    expect(refusal(listInput({ filters: { email_domain: givenKey(KEY_KINDS.email_domain).nullable() } }))).toMatch(/"email_domain" wraps .* in \.nullable\(\)/);
    expect(refusal(listInput({ filters: { firm_id: givenRecord("crm.firm").catch("frm_0") } }))).toMatch(/"firm_id" wraps .* in \.catch\(\)/);
    expect(refusal(listInput({ filters: { city: keyFilter(KEY_KINDS.city).nullable() } }))).toMatch(/\.nullable\(\)/);
  });
});
