/**
 * A capability's port needs are computed once from its descriptor
 * (`portNeeds`). A port the registry needs and the app did not wire is refused
 * at boot, when `createInvoker` is handed the registry, rather than as a `500`
 * per call; the per-call refusals read the same needs.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { portNeeds } from "../src/descriptor.js";
import { Registry, assertPortsFor, createInvoker } from "../src/index.js";
import { captureLogger } from "../src/testing.js";
import { descriptor, meta, testContext, testPorts } from "./helpers.js";

type Shape = Parameters<typeof portNeeds>[0];

/** A descriptor reduced to the fields `portNeeds` reads; everything else is irrelevant to it. */
const shape = (o: Partial<Record<keyof Shape, unknown>>): Shape =>
  ({ side_effects: ["read"], rate_limit: { none: true, reason: "a fixture" }, ...o }) as Shape;

const OPT_OUT = { none: true, reason: "visible to every signed-in user", reattest_by: "2027-01-01" };
const SINGLE = { resource: "deal_room", relation: ["owner"], id: "deal_room_id" };
const LIST = { resource: "deal_room", relation: ["owner"], list: true };
const SEARCH = (visibility?: { resource: string }) => ({
  resource_types: [{ type: "crm.deal_room", read_scope: "crm:read", ...(visibility ? { visibility } : {}) }],
});

describe("portNeeds, one table per descriptor shape", () => {
  it.each<[string, Shape, string[]]>([
    ["a plain read", shape({}), []],
    ["a read under the visibility opt-out", shape({ visibility: OPT_OUT }), []],
    ["a write", shape({ side_effects: ["write"] }), ["handles", "outbox"]],
    ["a destructive call", shape({ side_effects: ["destructive"] }), ["handles", "outbox"]],
    ["the single-resource form", shape({ visibility: SINGLE }), ["visibilitySession", "handles", "relations"]],
    ["the list form", shape({ visibility: LIST }), ["visibilitySession", "handles"]],
    [
      "a write under the single-resource form",
      shape({ side_effects: ["write"], visibility: SINGLE }),
      ["visibilitySession", "handles", "handles", "outbox", "relations"],
    ],
    ["a keyed capability", shape({ idempotency: "key" }), ["idempotency"]],
    ["a per-principal rate limit", shape({ rate_limit: { per_principal: 5 } }), ["limiter"]],
    ["a spend cap", shape({ spend_cap: { per_principal_per_day: 5, currency: "USD" } }), ["budget"]],
    ["the app's search with no visibility", shape({ search: SEARCH() }), ["limiter"]],
    [
      "the app's search with a resource type under visibility",
      shape({ search: SEARCH({ resource: "deal_room" }) }),
      ["visibilitySession", "handles", "limiter"],
    ],
  ])("%s", (_name, cap, ports) => {
    expect(portNeeds(cap).map((need) => need.port)).toEqual(ports);
  });

  it("orders the unit's needs as the call path refuses them, visibility before the write", () => {
    const events = portNeeds(shape({ side_effects: ["write"], visibility: LIST })).map((need) => need.refusal?.event);
    expect(events).toEqual([
      "visibility_declared_without_visibility_session",
      "visibility_declared_without_unit",
      "write_without_domain_handle",
      "write_without_audit_outbox",
    ]);
  });
});

/** Reads carry no idempotency key; the helper's default descriptor does. */
function registryOf(...overrides: Parameters<typeof descriptor>[0][]): Registry {
  const registry = new Registry();
  for (const o of overrides) {
    const cap = descriptor(o);
    if (cap.side_effects.every((e) => e === "read")) delete (cap as { idempotency?: unknown }).idempotency;
    registry.define(cap);
  }
  return registry;
}

const read = {
  name: "get_firm",
  audit_action: "crm.get_firm",
  required_scope: "crm:read",
  side_effects: ["read" as const],
  resource_id_path: "firm_id",
  rest: { method: "GET" as const, path: "/v1/firms/{firm_id}" },
  input: z.strictObject({ firm_id: z.string().max(200) }),
};

describe("createInvoker(ports, { registry }) checks the wiring at boot", () => {
  it("accepts a fully wired app", () => {
    const { ports } = testPorts();
    expect(() => createInvoker(ports, { registry: registryOf({}, read) })).not.toThrow();
  });

  it.each<[string, Partial<Record<"outbox" | "handles" | "idempotency" | "visibilitySession" | "relations" | "limiter" | "budget", undefined>>, Parameters<typeof descriptor>[0], RegExp]>([
    ["a write with no audit outbox or no domain handles", { outbox: undefined, handles: undefined }, {}, /create_firm needs a domain handle provider.*create_firm needs an audit outbox/],
    ["a keyed capability with no idempotency store", { idempotency: undefined }, {}, /idempotency store/],
    [
      "declared visibility with no session or relation store",
      { visibilitySession: undefined, relations: undefined },
      { ...read, resource_id_path: "firm_id", visibility: { resource: "firm", relation: ["owner"], id: "firm_id" } },
      /visibility session.*relation store/,
    ],
    [
      "a rate limit or spend cap with no limiter or ledger",
      { limiter: undefined, budget: undefined },
      { side_effects: ["write", "external"], spend_cap: { per_principal_per_day: 5, currency: "USD" } },
      /rate limiter.*budget ledger/,
    ],
  ])("refuses %s", (_name, missing, cap, refusal) => {
    const unwired = { ...testPorts().ports, ...missing } as unknown as ReturnType<typeof testPorts>["ports"];
    expect(() => createInvoker(unwired, { registry: registryOf(cap) })).toThrow(refusal);
  });

  it("names every need portNeeds lists, and only those", () => {
    const cap = registryOf({}).all()[Symbol.iterator]().next().value!;
    const { ports } = testPorts();
    const bare = { ...ports, handles: undefined, outbox: undefined, idempotency: undefined, limiter: undefined, budget: undefined } as unknown as typeof ports;
    let message = "";
    try {
      assertPortsFor([cap], bare);
    } catch (err) {
      message = (err as Error).message;
    }
    for (const need of portNeeds(cap)) expect(message).toContain(need.what);
    expect(message.split("; ")).toHaveLength(portNeeds(cap).length);
  });

  it("refuses at call time, without the registry, the need the boot check names", async () => {
    const log = captureLogger();
    const { ports, rec } = testPorts({ outbox: undefined, logger: log });
    const cap = registryOf({}).all()[Symbol.iterator]().next().value!;
    await expect(
      createInvoker(ports)(cap, { name: "Acme" }, testContext(), { ...meta, idempotency_key: "k-1" }),
    ).rejects.toMatchObject({ code: "internal_error", status: 500 });
    const need = portNeeds(cap).find((n) => n.port === "outbox");
    log.expectEvent(need!.refusal!.event);
    expect(rec.rows.at(-1)).toMatchObject({ result: "error", error_code: "internal_error" });
  });

  it("leaves a read-only app free of write ports", () => {
    const { ports } = testPorts({ outbox: undefined, handles: undefined, idempotency: undefined });
    expect(() => createInvoker(ports, { registry: registryOf(read) })).not.toThrow();
  });
});
