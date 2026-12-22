/**
 * Every refusal `define()` makes, one test each (`WF-18`: a gate that cannot
 * fail is not a gate). Each case MUST be refused at module load.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  AGENT_SANDBOX_OUTPUT_MAX_BYTES,
  AUDIT_INGEST_CAPS,
  LEARNING_FAILURE_STATES,
  CREATE_CONCURRENCY,
  DEFAULT_RATE_LIMITS,
  FILE_KIND_MAX_BYTES,
  Registry,
  UPLOAD_LINK_RATE_LIMIT,
  agentSandboxOutputBytes,
  capAgentSandboxResult,
  createInvoker,
  createMemoryAgentLedger,
  createMemoryEnvelopePort,
  defineFileKind,
  resourceTypes,
} from "../src/index.js";
import type {
  AgentSandbox,
  AgentSandboxRun,
  Capability,
  EnvelopeIntrospection,
  FileKind,
  InvocationContext,
  MandatePolicy,
  SandboxRunDeclaration,
} from "../src/index.js";
import { captureLogger } from "../src/testing.js";
import { descriptor, meta, testContext, testPorts } from "./helpers.js";
import { collectContribution, paySupplier, personWrite, refundContribution } from "./money-fixture.js";

const reg = () => new Registry();

describe("define: the defaults it fills", () => {
  const bare = (overrides: Partial<Capability> = {}) => {
    const cap = descriptor(overrides) as unknown as Record<string, unknown>;
    for (const field of ["audit_action", "surfaces", "rate_limit", "failure_states"]) {
      if (!(field in overrides)) delete cap[field];
    }
    return cap as unknown as Capability;
  };

  it("derives audit_action from resource_type's domain and the name (CAP-09)", () => {
    expect(reg().define(bare()).audit_action).toBe("crm.create_firm");
  });

  it("keeps a declared audit_action", () => {
    expect(reg().define(bare({ audit_action: "crm.register_firm" })).audit_action).toBe(
      "crm.register_firm",
    );
  });

  it("exposes mcp, job, cli, and rest when bound (CAP-15)", () => {
    expect([...reg().define(bare()).surfaces].sort()).toEqual(["cli", "job", "mcp", "rest"]);
    const unbound = bare();
    delete (unbound as { rest?: unknown }).rest;
    expect([...reg().define(unbound).surfaces].sort()).toEqual(["cli", "job", "mcp"]);
  });

  it("keeps an unbounded restricted destructive capability off mcp by default (CAP-25)", () => {
    const cap = bare({
      side_effects: ["destructive"],
      data_class: "restricted",
      reversal: { none: true, reason: "a hard delete" },
      concurrency: { none: true, reason: "fixture" },
    });
    expect([...reg().define(cap).surfaces].sort()).toEqual(["cli", "job", "rest"]);
    const bounded = bare({
      side_effects: ["destructive"],
      data_class: "restricted",
      reversal: { capability: "restore_firm" },
      concurrency: { none: true, reason: "fixture" },
    });
    expect(reg().define(bounded).surfaces).toContain("mcp");
  });

  it("defaults rest.success to 201 for a POST create and 200 otherwise (API-07)", () => {
    const post = reg().define(bare({ rest: { method: "POST", path: "/v1/firms" } }));
    expect(post.rest?.success).toBe(201);
    const action = reg().define(
      bare({
        name: "close_round",
        resource_id_path: "roundId",
        rest: { method: "POST", path: "/v1/rounds/{roundId}/close" },
        input: z.strictObject({ roundId: z.string().max(200) }),
      }),
    );
    expect(action.rest?.success).toBe(200);
    const search = reg().define(
      bare({ name: "search_firms", side_effects: ["read"], rest: { method: "POST", path: "/v1/firms/search" } }),
    );
    expect(search.rest?.success).toBe(200);
    const get = reg().define(
      bare({
        name: "read_firm",
        side_effects: ["read"],
        resource_id_path: "id",
        rest: { method: "GET", path: "/v1/firms/{id}" },
        input: z.strictObject({ id: z.string().max(200) }),
      }),
    );
    expect(get.rest?.success).toBe(200);
    const declared = reg().define(bare({ rest: { method: "POST", path: "/v1/firms", success: 200 } }));
    expect(declared.rest?.success).toBe(200);
  });

  it("refuses a rest.success outside 200, 201, 202, 204 (API-07)", () => {
    for (const success of [203, 301, 400, 299]) {
      expect(() => reg().define(bare({ rest: { method: "POST", path: "/v1/firms", success } }))).toThrow(
        /rest\.success .*API-07/,
      );
    }
    expect(reg().define(bare({ rest: { method: "POST", path: "/v1/firms", success: 202 } })).rest?.success).toBe(202);
  });

  it("refuses 204 for an output with fields and accepts it for one without (API-07)", () => {
    const at204 = { method: "POST" as const, path: "/v1/firms", success: 204 };
    expect(() => reg().define(bare({ rest: at204 }))).toThrow(/204 .*API-07/);
    expect(reg().define(bare({ rest: at204, output: z.null() })).rest?.success).toBe(204);
    expect(reg().define(bare({ rest: at204, output: z.strictObject({}) })).rest?.success).toBe(204);
  });

  it("refuses a second capability on the same method and erased path template (CAP-13)", () => {
    const registry = reg();
    registry.define(
      bare({
        name: "read_firm",
        side_effects: ["read"],
        resource_id_path: "id",
        rest: { method: "GET", path: "/v1/firms/{id}" },
        input: z.strictObject({ id: z.string().max(200) }),
      }),
    );
    expect(() =>
      registry.define(
        bare({
          name: "show_firm",
          side_effects: ["read"],
          resource_id_path: "firmId",
          rest: { method: "GET", path: "/v1/firms/{firmId}" },
          input: z.strictObject({ firmId: z.string().max(200) }),
        }),
      ),
    ).toThrow(/show_firm: .*read_firm.*CAP-13/);
    // Another method on the same template is a different route.
    expect(() =>
      registry.define(
        bare({
          name: "delete_firm",
          side_effects: ["destructive"],
          resource_id_path: "firmId",
          concurrency: { none: true, reason: "fixture" },
          reversal: { none: true, reason: "fixture" },
          rest: { method: "DELETE", path: "/v1/firms/{firmId}" },
          input: z.strictObject({ firmId: z.string().max(200) }),
        }),
      ),
    ).not.toThrow();
  });

  it("resolves lifecycle to active", () => {
    expect(reg().define(bare()).lifecycle).toBe("active");
  });

  it("refuses a surface outside the five", () => {
    expect(() => reg().define(bare({ surfaces: ["grpc" as never] }))).toThrow(/CAP-15/);
  });
});

describe("define: the descriptor is complete before the handler is written", () => {
  it("deliberately refuses every compile-time-required field when assembled dynamically", () => {
    const required = [
      "name",
      "title",
      "summary",
      "required_scope",
      "side_effects",
      "data_class",
      "resource_type",
      "input",
      "output",
      "handler",
    ] as const;

    for (const field of required) {
      const cap = descriptor() as unknown as Record<string, unknown>;
      delete cap[field];
      expect(
        () => reg().define(cap as never),
        `${field} should be refused by define(), not by an incidental TypeError`,
      ).toThrow(new RegExp(field));
    }
  });

  it("refuses a descriptor that declares no required_scope (AUTHZ-05)", () => {
    for (const scope of [undefined, "", ["crm:firm.create"]]) {
      expect(() => reg().define(descriptor({ required_scope: scope as never }))).toThrow(/required_scope.*AUTHZ-05/);
    }
  });

  it("refuses a duplicate name", () => {
    const r = reg();
    r.define(descriptor());
    expect(() => r.define(descriptor())).toThrow(/Duplicate capability/);
  });

  it("refuses a name that is not <verb>_<noun> snake_case", () => {
    expect(() => reg().define(descriptor({ name: "createFirm" }))).toThrow(/CAP-12/);
    expect(() => reg().define(descriptor({ name: "crm_create_firm_" }))).toThrow(/CAP-12/);
  });

  it.each<[string, Partial<Capability>, RegExp]>([
    ["an empty side_effects", { side_effects: [] }, /side_effects needs at least one entry \(CAP-08\)/],
    ["no surface at all", { surfaces: [] }, /CAP-15/],
    ["a data_class off the ladder", { data_class: "sensitive" as never }, /CAP-16/],
    ["an audit_action that is not <domain>.<verb_noun>", { audit_action: "create_firm" }, /CAP-09/],
  ])("refuses %s", (_label, overrides, message) => {
    expect(() => reg().define(descriptor(overrides))).toThrow(message);
  });

  it("refuses a ui surface with no rest binding, the route the UI adapter serves it at (CAP-13)", () => {
    const cap = descriptor({ surfaces: ["ui", "mcp"] });
    delete (cap as { rest?: unknown }).rest;
    expect(() => reg().define(cap)).toThrow(/"ui".*no rest binding.*CAP-13/);
  });

  it("refuses a binding another capability holds, on whatever surfaces either is offered (CAP-13, API-02)", () => {
    const registry = reg();
    const route = { method: "POST" as const, path: "/v1/firms/{id}/close" };
    const byId = z.strictObject({ id: z.string().max(200), firm_id: z.string().max(200) });
    registry.define(descriptor({ name: "close_firm", surfaces: ["ui"], resource_id_path: "id", rest: route, input: byId }));
    expect(() =>
      registry.define(
        descriptor({ name: "shut_firm", surfaces: ["mcp"], resource_id_path: "firm_id", rest: { ...route, path: "/v1/firms/{firm_id}/close" }, input: byId }),
      ),
    ).toThrow(/shut_firm: .*close_firm.*CAP-13/);
  });

  it("refuses a rest surface with no rest binding", () => {
    const cap = descriptor({ surfaces: ["rest"] });
    delete (cap as { rest?: unknown }).rest;
    expect(() => reg().define(cap)).toThrow(/no rest binding/);
  });

  it("refuses a missing resource_type, which AUD-06 requires", () => {
    // `as never`: the type already refuses a blank string; the runtime check covers descriptors assembled at run time.
    expect(() => reg().define(descriptor({ resource_type: "  " as never }))).toThrow(/AUD-06/);
  });

  it("refuses a resource_type that is not <domain>.<resource>", () => {
    // The type refuses the unqualified case but accepts every malformed literal below; this refusal is the half the type cannot reach.
    expect(() => reg().define(descriptor({ resource_type: "crm.firm" }))).not.toThrow();
    expect(() => reg().define(descriptor({ resource_type: "firm" as never }))).toThrow(/must be <domain>\.<resource>.*CAP-27/);
    expect(() => reg().define(descriptor({ resource_type: "Widget.Foo" }))).toThrow(/must be <domain>\.<resource>.*CAP-27/);
    expect(() => reg().define(descriptor({ resource_type: ".firm" }))).toThrow(/must be <domain>\.<resource>.*CAP-27/);
    expect(() => reg().define(descriptor({ resource_type: "crm.firm.note" }))).toThrow(/must be <domain>\.<resource>.*CAP-27/);
    expect(() => reg().define(descriptor({ resource_type: `crm.${"a".repeat(130)}` }))).toThrow(/AUD-06/);
  });
});

describe("define: CAP-06, an input object is closed at every level", () => {
  it("accepts the closed form, which is the one spelling the rule names", () => {
    expect(() =>
      reg().define(descriptor({ input: z.strictObject({ name: z.string().max(200) }) })),
    ).not.toThrow();
  });

  // A loose object keeps the unknown key; a nested `z.object()` strips it, so a top-level-only check would miss CAP-06.
  it.each<[string, z.ZodType, RegExp]>([
    ["at the top level", z.object({ name: z.string() }), /CAP-06/],
    ["loose", z.looseObject({ name: z.string() }), /CAP-06/],
    ["nested in a closed one", z.strictObject({ filter: z.object({ country: z.string() }) }), /open at filter: /],
    ["two levels down", z.strictObject({ filter: z.strictObject({ range: z.object({ from: z.string() }) }) }), /open at filter\.range: /],
  ])("refuses an open object %s, and names the path to it", (_label, input, message) => {
    expect(() => reg().define(descriptor({ input }))).toThrow(message);
  });

  it("descends the wrappers a real input schema puts between two levels", () => {
    // Each hides an open object behind a wrapper; the walk is over Zod's `def`, not a hand-written wrapper list.
    const cases: Record<string, z.ZodType> = {
      array: z.strictObject({ rows: z.array(z.object({ id: z.string() })) }),
      optional: z.strictObject({ page: z.object({ n: z.number() }).optional() }),
      nullable: z.strictObject({ page: z.object({ n: z.number() }).nullable() }),
      union: z.strictObject({ who: z.union([z.object({ id: z.string() }), z.string()]) }),
      record: z.strictObject({ by: z.record(z.string(), z.object({ n: z.number() })) }),
      tuple: z.strictObject({ pair: z.tuple([z.object({ id: z.string() })]) }),
      intersection: z.strictObject({
        both: z.intersection(z.object({ a: z.string() }), z.strictObject({ b: z.string() })),
      }),
    };
    for (const [wrapper, input] of Object.entries(cases)) {
      expect(() => reg().define(descriptor({ input })), wrapper).toThrow(/CAP-06/);
    }
  });

  it("leaves the OUTPUT open, which is the other half of the same rule", () => {
    // An open OUTPUT strips a newly added column instead of 500ing a working read; refusing it would invert CAP-06.
    expect(() =>
      reg().define(
        descriptor({ output: z.object({ firm: z.object({ id: z.string() }) }) }),
      ),
    ).not.toThrow();
  });

  it("terminates on a self-referential schema", () => {
    // The walk has no depth cap, so recursion must terminate.
    const Node: z.ZodType = z.strictObject({
      name: z.string().max(200),
      get children() {
        return z.array(Node).max(10);
      },
    });
    expect(() => reg().define(descriptor({ input: Node }))).not.toThrow();
  });
});

describe("define: CAP-21, failure states and reversal", () => {
  it("resolves an absent failure_states to the empty declaration", () => {
    const cap = descriptor();
    delete (cap as { failure_states?: unknown }).failure_states;
    expect(reg().define(cap).failure_states).toEqual([]);
  });

  it.each<[string, NonNullable<Capability["failure_states"]>]>([
    ["the empty declaration, which is what a plain read carries", []],
    ["an app-specific code carrying its own status", [{ code: "crm.firm_exists", status: 409, when: "the name is taken" }]],
  ])("accepts %s", (_label, failure_states) => {
    expect(() => reg().define(descriptor({ failure_states }))).not.toThrow();
  });

  it.each<[string, unknown, RegExp]>([
    ["failure_states that is not a list", "none", /CAP-21/],
    ["a standard code declared with the wrong status", [{ code: "not_found", status: 403, when: "no such firm" }], /maps that code to 404/],
    ["a non-standard code that is not namespaced by app", [{ code: "firm_exists", status: 409, when: "the name is taken" }], /app-specific <app>\.<code>/],
    ["a code with no condition beside it", [{ code: "conflict", status: 409, when: "  " }], /needs a one-line "when"/],
    [
      "the same code declared twice",
      [
        { code: "conflict", status: 409, when: "the name is taken" },
        { code: "conflict", status: 409, when: "the period is closed" },
      ],
      /more than once/,
    ],
  ])("refuses %s", (_label, failure_states, message) => {
    expect(() => reg().define(descriptor({ failure_states: failure_states as never }))).toThrow(message);
  });

  it("refuses a destructive capability that declares no reversal", () => {
    const cap = descriptor({
      side_effects: ["destructive"],
      rate_limit: { per_principal: "5/minute" },
    });
    delete (cap as { reversal?: unknown }).reversal;
    expect(() => reg().define(cap)).toThrow(/a reversal is required/);
  });

  it("refuses a reversal that names the capability itself", () => {
    expect(() =>
      reg().define(descriptor({ reversal: { capability: "create_firm" } })),
    ).toThrow(/cannot reverse itself/);
  });

  it("refuses a reversal opt-out with no reason in the field", () => {
    expect(() =>
      reg().define(descriptor({ reversal: { none: true, reason: "  " } })),
    ).toThrow(/reversal opt-out carries its reason/);
  });
});

describe("define: CAP-22 and CAP-23, what a write has to declare", () => {
  it("fills the create opt-out on a write that names no existing resource", () => {
    const cap = descriptor();
    delete (cap as { concurrency?: unknown }).concurrency;
    expect(reg().define(cap).concurrency).toEqual(CREATE_CONCURRENCY);
  });

  it("refuses a write naming an existing resource that declares no concurrency stance", () => {
    const cap = descriptor({ resource_id_path: "name" });
    delete (cap as { concurrency?: unknown }).concurrency;
    expect(() => reg().define(cap)).toThrow(/declares a concurrency stance.*\(CAP-22\)/);
  });

  it("refuses a destructive capability that declares no concurrency stance", () => {
    const cap = descriptor({ side_effects: ["destructive"] });
    delete (cap as { concurrency?: unknown }).concurrency;
    expect(() => reg().define(cap)).toThrow(/CAP-22/);
  });

  it("keeps a declared stance over the create default", () => {
    const cap = descriptor({
      input: z.strictObject({ name: z.string().max(200), expected_updated_at: z.string().max(40) }),
      concurrency: { expected_version: "expected_updated_at" },
    });
    expect(reg().define(cap).concurrency).toEqual({ expected_version: "expected_updated_at" });
  });

  it("leaves a read alone, because a read cannot lose an update", () => {
    const cap = descriptor({ side_effects: ["read"] });
    delete (cap as { concurrency?: unknown }).concurrency;
    delete (cap as { idempotency?: unknown }).idempotency;
    expect(() => reg().define(cap)).not.toThrow();
  });

  it("accepts the expected-version form and the reasoned opt-out", () => {
    expect(() =>
      reg().define(
        descriptor({
          input: z.strictObject({ name: z.string().max(200), expected_updated_at: z.string().max(40) }),
          concurrency: { expected_version: "expected_updated_at" },
        }),
      ),
    ).not.toThrow();
    expect(() =>
      reg().define(
        descriptor({ concurrency: { none: true, reason: "a create has no prior version" } }),
      ),
    ).not.toThrow();
  });

  it("refuses a concurrency opt-out with no reason, and one naming no field", () => {
    expect(() =>
      reg().define(descriptor({ concurrency: { none: true, reason: " " } })),
    ).toThrow(/concurrency opt-out carries its reason/);
    expect(() =>
      reg().define(descriptor({ concurrency: { expected_version: " " } })),
    ).toThrow(/names the input field carrying the version/);
  });

  it("refuses an expected_version the input schema has no field for, which no caller could send (CAP-22)", () => {
    const naming = (input: z.ZodType) => () =>
      reg().define(descriptor({ input, concurrency: { expected_version: "expected_updated_at" } }));
    const versioned = z.strictObject({ name: z.string().max(200), expected_updated_at: z.string().max(40) });
    const unversioned = z.strictObject({ name: z.string().max(200) });
    expect(naming(unversioned)).toThrow(/expected_version "expected_updated_at" names no field of the input schema.*\(CAP-22\)/);
    expect(naming(z.union([unversioned, z.strictObject({ id: z.string().max(200) })]))).toThrow(/CAP-22/);
    expect(naming(versioned.partial({ expected_updated_at: true }))).not.toThrow();
    // An upsert's create branch has no prior version to name.
    expect(naming(z.union([versioned, unversioned]))).not.toThrow();
    // A batch carries one version a row, named bare or by its path.
    const batch = (item: z.ZodType, expected_version: string) => () =>
      reg().define(descriptor({ input: z.strictObject({ items: z.array(item) }), max_batch: 25, batch_path: "items", concurrency: { expected_version } }));
    expect(batch(versioned, "expected_updated_at")).not.toThrow();
    expect(batch(versioned, "items.expected_updated_at")).not.toThrow();
    expect(batch(unversioned, "expected_updated_at")).toThrow(/names no field of the input schema.*\(CAP-22\)/);
  });

  it("accepts a write with no idempotency, which runs every repeat", () => {
    const cap = descriptor();
    delete (cap as { idempotency?: unknown }).idempotency;
    expect(reg().define(cap).idempotency).toBeUndefined();
  });

  it("refuses the withdrawn idempotency forms", () => {
    for (const value of ["natural", "none"]) {
      expect(() => reg().define(descriptor({ idempotency: value as never }))).toThrow(
        /idempotency is "key" or absent/,
      );
    }
  });
});

describe("define: CAP-24, lifecycle and replacement", () => {
  it.each<[string, Partial<Capability>, RegExp]>([
    ["a lifecycle state off the ladder", { lifecycle: "retired" as never }, /CAP-24/],
    ["replaced_by on an active capability", { replaced_by: "approve_firm" }, /one question two answers/],
    ["a replacement that names the capability itself", { lifecycle: "deprecated", replaced_by: "create_firm" }, /names this capability itself/],
  ])("refuses %s", (_label, overrides, message) => {
    expect(() => reg().define(descriptor(overrides))).toThrow(message);
  });

  it("accepts a deprecation that names its successor, and one that names none", () => {
    expect(() =>
      reg().define(descriptor({ lifecycle: "deprecated", replaced_by: "register_firm" })),
    ).not.toThrow();
    expect(() => reg().define(descriptor({ lifecycle: "deprecated" }))).not.toThrow();
  });

  it("reports a reversal or a replacement that resolves to nothing", () => {
    const r = reg();
    r.define(descriptor({ reversal: { capability: "delete_firm" } }));
    r.define(
      descriptor({
        name: "update_firm",
        audit_action: "crm.update_firm",
        rest: { method: "POST", path: "/v1/firms/update" },
        lifecycle: "deprecated",
        replaced_by: "amend_firm",
      }),
    );
    expect(r.unresolvedReferences()).toEqual([
      { capability: "create_firm", field: "reversal", target: "delete_firm" },
      { capability: "update_firm", field: "replaced_by", target: "amend_firm" },
    ]);
    expect(() => r.assertReferencesResolve()).toThrow(/which no capability declares/);
  });

  it("stays quiet once the named capability is registered", () => {
    const r = reg();
    r.define(descriptor({ reversal: { capability: "delete_firm" } }));
    r.define(
      descriptor({
        name: "delete_firm",
        audit_action: "crm.delete_firm",
        side_effects: ["destructive"],
        rate_limit: { per_principal: "5/minute" },
        rest: { method: "POST", path: "/v1/firms/delete" },
      }),
    );
    expect(r.unresolvedReferences()).toEqual([]);
    expect(() => r.assertReferencesResolve()).not.toThrow();
  });

  // The record a payout's amount is read from is a person's to write, or a payout an agent asks for pays what it wrote.
  it("refuses a delivery write a cloud agent reaches beside a payout, and takes the person's own (SEC-34)", () => {
    const payouts = (delivery: Partial<Capability>): Registry => {
      const r = reg();
      for (const cap of [collectContribution(), refundContribution(), paySupplier(), personWrite("record_purchase_delivery", "funding.purchase_delivery", delivery)]) r.define(cap);
      return r;
    };
    expect(() => payouts({ agent_reachable: undefined } as unknown as Partial<Capability>).assertReferencesResolve()).toThrow(
      /record_purchase_delivery writes funding\.purchase_delivery, the record a payout's amount is read from.*\(SEC-34\)/,
    );
    expect(() => payouts({}).assertReferencesResolve()).not.toThrow();
  });

  it("refuses a write a cloud agent reaches that touches a delivery beside its own record (SEC-34)", () => {
    const booked = (overrides: Record<string, unknown>): Registry => {
      const r = reg();
      const booking = personWrite("book_shipment", "funding.shipment", { touches: ["funding.purchase_delivery"], ...overrides } as Partial<Capability>);
      for (const cap of [collectContribution(), refundContribution(), paySupplier(), booking]) r.define(cap);
      return r;
    };
    expect(() => booked({ agent_reachable: undefined }).assertReferencesResolve()).toThrow(
      /book_shipment writes funding\.purchase_delivery, the record a payout's amount is read from.*\(SEC-34\)/,
    );
    expect(() => booked({}).assertReferencesResolve()).not.toThrow();
    expect(() => booked({ agent_reachable: undefined, touches: ["funding.pallet"] }).assertReferencesResolve()).not.toThrow();
  });

  it("refuses at definition a write a cloud agent reaches that touches a payee beside its own record (SEC-34)", () => {
    const onboard = (overrides: Record<string, unknown>) => () =>
      reg().define(personWrite("onboard_supplier", "funding.supplier", { touches: ["funding.payee"], ...overrides } as Partial<Capability>));
    expect(onboard({ agent_reachable: undefined })).toThrow(/declares agent_reachable: false \(SEC-34\)/);
    expect(onboard({})).not.toThrow();
    expect(onboard({ agent_reachable: undefined, touches: ["funding.contact"] })).not.toThrow();
  });
});

describe("define: SEC-23, every input string, array and upload is bounded", () => {
  const refuses = (input: z.ZodType, at: RegExp): void => {
    expect(() => reg().define(descriptor({ input })), String(at)).toThrow(at);
    expect(() => reg().define(descriptor({ input }))).toThrow(/SEC-23/);
  };

  it("refuses a string with no maximum, and names the path to it", () => {
    refuses(z.strictObject({ name: z.string() }), /a string unbounded at name: /);
    refuses(z.strictObject({ name: z.string().min(1) }), /a string unbounded at name: /);
    refuses(z.strictObject({ filter: z.strictObject({ q: z.string().max(50), note: z.email() }) }), /a string unbounded at filter\.note: /);
    refuses(z.strictObject({ code: z.string().regex(/^[A-Z]{2}$/) }), /a string unbounded at code: /);
  });

  it("refuses an array with no maximum, and an upload with no size limit", () => {
    refuses(z.strictObject({ ids: z.array(z.string().max(26)) }), /an array unbounded at ids: /);
    refuses(z.strictObject({ pair: z.tuple([z.number()], z.number()) }), /an array unbounded at pair: /);
    refuses(z.strictObject({ scan: z.file() }), /an upload unbounded at scan: /);
  });

  it("descends the wrappers a real input schema puts around a string", () => {
    const cases: Record<string, z.ZodType> = {
      optional: z.string().optional(),
      nullable: z.string().nullable(),
      defaulted: z.string().default("x"),
      element: z.array(z.string()).max(5),
      union: z.union([z.number(), z.string()]),
      "record key": z.record(z.string(), z.number()),
      "record value": z.record(z.string().max(20), z.string()),
      piped: z.string().pipe(z.coerce.number()),
    };
    for (const [wrapper, field] of Object.entries(cases)) {
      expect(() => reg().define(descriptor({ input: z.strictObject({ field }) })), wrapper).toThrow(/a string unbounded at field: .*SEC-23/);
    }
  });

  it("accepts a maximum, an exact length, a fixed-shape format and a closed set", () => {
    const input = z.strictObject({
      name: z.string().min(1).max(200),
      country: z.string().length(2),
      id: z.uuid(),
      on: z.iso.date(),
      kind: z.enum(["a", "b"]),
      tags: z.array(z.string().max(40)).max(10),
      pair: z.tuple([z.number(), z.number()]),
      scan: z.file().max(1_000_000).optional(),
    });
    expect(() => reg().define(descriptor({ input }))).not.toThrow();
  });

  it("takes max_batch as the bound of the array batch_path names, and of no other", () => {
    const batch = { max_batch: 25, batch_path: "ids" };
    const ids = z.array(z.string().max(26));
    expect(() => reg().define(descriptor({ ...batch, input: z.strictObject({ ids }) }))).not.toThrow();
    expect(() => reg().define(descriptor({ ...batch, input: z.strictObject({ ids: z.array(z.string()) }) }))).toThrow(
      /a string unbounded at ids: .*SEC-23/,
    );
    expect(() => reg().define(descriptor({ ...batch, input: z.strictObject({ ids, also: ids }) }))).toThrow(
      /an array unbounded at also: .*SEC-23/,
    );
    // A union bounds the array where every branch carries it.
    const branches = z.union([
      z.strictObject({ ids: z.array(z.string().max(26)) }),
      z.strictObject({ ids: z.array(z.string().max(26)), page: z.number() }),
    ]);
    expect(() => reg().define(descriptor({ ...batch, input: branches }))).not.toThrow();
  });

  it("takes no format whose pattern admits any length as a bound", () => {
    refuses(z.strictObject({ id: z.cuid() }), /a string unbounded at id: /);
    refuses(z.strictObject({ id: z.cuid2() }), /a string unbounded at id: /);
    // Each format read as bounded refuses a long value on its own.
    const bounded = [z.uuid(), z.guid(), z.nanoid(), z.ulid(), z.xid(), z.ksuid(), z.iso.date(), z.ipv4(), z.ipv6(), z.cidrv4(), z.cidrv6(), z.e164()];
    for (const format of bounded) {
      expect(() => reg().define(descriptor({ input: z.strictObject({ id: format }) }))).not.toThrow();
      for (const long of ["1".repeat(5000), `::${"0".repeat(5000)}`, `+${"1".repeat(5000)}`]) expect(format.safeParse(long).success).toBe(false);
    }
  });

  it("exempts the one array batch_path names, never an array inside it or beside it", () => {
    const batch = { max_batch: 25, batch_path: "items" };
    const defines = (input: z.ZodType) => () => reg().define(descriptor({ ...batch, input }));
    expect(defines(z.strictObject({ items: z.array(z.array(z.string().max(3))) }))).toThrow(/an array unbounded at items: .*SEC-23/);
    expect(defines(z.strictObject({ items: z.array(z.array(z.string().max(3)).max(4)).optional() }))).not.toThrow();
    expect(
      defines(z.strictObject({ items: z.union([z.array(z.string().max(3)), z.array(z.number())]) })),
    ).toThrow(/an array unbounded at items: .*SEC-23/);
  });

  it("reads through z.lazy()", () => {
    refuses(z.strictObject({ f: z.lazy(() => z.string()) }), /a string unbounded at f: /);
    refuses(z.strictObject({ f: z.lazy(() => z.strictObject({ ids: z.array(z.number()) })) }), /an array unbounded at f\.ids: /);
    expect(() => reg().define(descriptor({ input: z.strictObject({ f: z.lazy(() => z.object({ n: z.number() })) }) }))).toThrow(/open at f: .*CAP-06/);
    const Tree: z.ZodType = z.strictObject({ name: z.string().max(40), children: z.lazy(() => z.array(Tree).max(10)) });
    expect(() => reg().define(descriptor({ input: Tree }))).not.toThrow();
  });

  it("refuses a recursive schema's absent batch path without recursing without bound", () => {
    const Recursive: z.ZodType = z.union([z.strictObject({ id: z.string().max(20) }), z.lazy(() => Recursive)]);
    expect(() =>
      reg().define(descriptor({ max_batch: 25, batch_path: "ids", input: Recursive })),
    ).toThrow(/batch_path "ids" does not name an array in the input schema \(CAP-25\)/);
  });

  it("refuses a value no schema constrains, a map, and a set", () => {
    for (const loose of [z.any(), z.unknown(), z.custom<string>(), z.unknown().optional()]) {
      refuses(z.strictObject({ payload: loose }), /an unconstrained value unbounded at payload: /);
    }
    refuses(z.strictObject({ payload: z.json() }), /unbounded at payload: /);
    refuses(z.strictObject({ by: z.map(z.string().max(5), z.number()) }), /a map unbounded at by: /);
    refuses(z.strictObject({ tags: z.set(z.string().max(5)) }), /a set unbounded at tags: /);
    // Bounded, a set still converts to no JSON Schema, so no surface could project it (`CAP-06`).
    expect(() => reg().define(descriptor({ input: z.strictObject({ tags: z.set(z.string().max(5)).max(10) }) }))).toThrow(/must convert to JSON Schema/);
  });

  it("reads a schema reused at every level once", () => {
    let node: z.ZodType = z.string().max(5);
    for (let depth = 0; depth < 40; depth += 1) node = z.strictObject({ a: node, b: node });
    // real time: a schema walked once per path would never finish; the bound tells it from one read once.
    const started = Date.now();
    expect(() => reg().define(descriptor({ input: node }))).not.toThrow();
    expect(Date.now() - started).toBeLessThan(10_000);

    // The memo does not hide what holds at one path only: the batch array reused beside itself.
    const ids = z.array(z.string().max(26));
    const page = z.strictObject({ ids });
    expect(() =>
      reg().define(descriptor({ max_batch: 5, batch_path: "page.ids", input: z.strictObject({ page, also: page }) })),
    ).toThrow(/an array unbounded at also\.ids: .*SEC-23/);
  });

  it("leaves the OUTPUT unbounded: it carries what the app already holds", () => {
    expect(() =>
      reg().define(descriptor({ output: z.object({ firm: z.object({ id: z.string(), tags: z.array(z.string()) }) }) })),
    ).not.toThrow();
  });
});

describe("define: every schema converts to JSON Schema (CAP-06, MCP-08)", () => {
  it("refuses a schema Zod cannot project, naming the capability and the side", () => {
    // A `z.date()` or `z.bigint()` passes the walkers and crashes the first projection
    // instead: the manifest's serialize(), the MCP tools, the playbook's paging.
    expect(() => reg().define(descriptor({ input: z.strictObject({ when: z.date() }) }))).toThrow(
      /create_firm: the input schema must convert to JSON Schema.*\(CAP-06, MCP-08\)\./,
    );
    expect(() => reg().define(descriptor({ output: z.object({ n: z.bigint() }) }))).toThrow(
      /create_firm: the output schema must convert to JSON Schema.*\(CAP-06, MCP-08\)\./,
    );
  });

  it("defines and serializes a schema every surface can project", () => {
    const registry = reg();
    const cap = registry.define(descriptor({ output: z.object({ f: z.object({ id: z.string(), at: z.iso.datetime() }) }) }));
    const row = registry.serialize().find((entry) => entry.name === cap.name);
    expect(row).toMatchObject({ name: "create_firm" });
  });
});

describe("define: a route that addresses a resource declares where its id sits (CAP-26a)", () => {
  const closing = { name: "close_firm", input: z.strictObject({ firmId: z.string().max(200) }) };
  const route = (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path = "/v1/firms/{firmId}") => ({ method, path });
  const reading = { ...closing, name: "get_firm", side_effects: ["read"] as const };

  it("refuses a write on a path parameter that declares no resource_id_path", () => {
    for (const method of ["PUT", "PATCH", "DELETE"] as const) {
      expect(() => reg().define(descriptor({ ...closing, rest: route(method) }))).toThrow(/close_firm: .*CAP-26a/);
    }
    expect(() => reg().define(descriptor({ ...closing, rest: route("POST", "/v1/firms/{firmId}/close") }))).toThrow(
      /addresses a resource by a path parameter.*CAP-26a/,
    );
    expect(() =>
      reg().define(
        descriptor({
          ...closing,
          side_effects: ["destructive"],
          reversal: { none: true, reason: "fixture" },
          rest: route("DELETE"),
        }),
      ),
    ).toThrow(/CAP-26a/);
  });

  it("refuses a read whose route ends in a path parameter, whatever its class", () => {
    for (const data_class of ["public", "internal", "confidential", "restricted"] as const) {
      expect(() => reg().define(descriptor({ ...reading, data_class, required_scope: "crm:read", rest: route("GET") }))).toThrow(
        /get_firm: .*CAP-26a/,
      );
    }
  });

  it("counts an external call as acting on the resource its route names", () => {
    const sending = { ...closing, name: "send_firm", side_effects: ["write", "external"] as const, rest: route("POST", "/v1/firms/{firmId}/send") };
    expect(() => reg().define(descriptor(sending))).toThrow(/send_firm: .*CAP-26a/);
    expect(() => reg().define(descriptor({ ...sending, resource_id_path: "firmId" }))).not.toThrow();
  });

  it("refuses it whatever the path is built from, and whatever else the descriptor declares", () => {
    // The path arrives as a value, so nothing at the call site spells the parameter.
    const built = ["", "v1", "firms", "{firmId}"].join("/");
    expect(() => reg().define(descriptor({ ...closing, rest: route("PATCH", built) }))).toThrow(/CAP-26a/);
    // An output-derived id reaches the success row alone, so it stands in on a create only.
    expect(() =>
      reg().define(descriptor({ ...closing, resource_id: () => "frm_01", rest: route("PATCH") })),
    ).toThrow(/CAP-26a/);
    // A visibility declaration names the field for the gate, not for the audit row.
    expect(() =>
      reg().define(
        descriptor({ ...closing, visibility: { resource: "firm", relation: ["owner"], id: "firmId" }, rest: route("PATCH") }),
      ),
    ).toThrow(/CAP-26a/);
  });

  it("refuses a resource_id_path that names no field of the input schema", () => {
    expect(() => reg().define(descriptor({ ...closing, resource_id_path: "nope", rest: route("PATCH") }))).toThrow(
      /resource_id_path "nope" names no field of the input schema \(CAP-26a\)/,
    );
    // On a capability bound to no route too, and at a nested path.
    expect(() => reg().define(descriptor({ resource_id_path: "firm.id" }))).toThrow(/names no field.*CAP-26a/);
    const nested = z.strictObject({ firm: z.strictObject({ id: z.string().max(200) }) });
    expect(() => reg().define(descriptor({ resource_id_path: "firm.id", input: nested }))).not.toThrow();
  });

  it("reads a union's field where every branch defines it with one type", () => {
    const accept = z.strictObject({ response: z.literal("accept"), pair_id: z.string().max(200) });
    const decline = z.strictObject({ response: z.literal("decline"), pair_id: z.string().max(200), note: z.string().max(200) });
    for (const input of [z.discriminatedUnion("response", [accept, decline]), z.union([accept, decline])]) {
      expect(() => reg().define(descriptor({ ...closing, input, resource_id_path: "pair_id", rest: route("PATCH", "/v1/pairs/{pair_id}") }))).not.toThrow();
    }
    // Beneath a union too, and through an intersection member.
    const nested = z.strictObject({ target: z.union([z.strictObject({ id: z.string().max(200) }), z.strictObject({ id: z.string().max(200), v: z.number() })]) });
    expect(() => reg().define(descriptor({ resource_id_path: "target.id", input: nested }))).not.toThrow();
    const joined = z.intersection(z.strictObject({ id: z.string().max(200) }), z.strictObject({ note: z.string().max(200) }));
    expect(() => reg().define(descriptor({ resource_id_path: "id", input: joined }))).not.toThrow();
    // A nullable branch is the same type: null is no other branch's field.
    const nullableId = z.strictObject({ response: z.literal("skip"), pair_id: z.string().max(200).nullable() });
    expect(() =>
      reg().define(descriptor({ input: z.union([accept, nullableId]), resource_id_path: "pair_id" })),
    ).not.toThrow();
  });

  it("refuses a union's field that only some branches define, or define with different types", () => {
    const accept = z.strictObject({ response: z.literal("accept"), pair_id: z.string().max(200) });
    const create = z.strictObject({ response: z.literal("create"), title: z.string().max(200) });
    expect(() =>
      reg().define(descriptor({ input: z.discriminatedUnion("response", [accept, create]), resource_id_path: "pair_id" })),
    ).toThrow(/resource_id_path "pair_id" is defined by 1 of the 2 branches of the input's union.*CAP-26a/);
    const numbered = z.strictObject({ response: z.literal("decline"), pair_id: z.number() });
    expect(() => reg().define(descriptor({ input: z.union([accept, numbered]), resource_id_path: "pair_id" }))).toThrow(
      /resource_id_path "pair_id" has a different type in each branch.*CAP-26a/,
    );
  });

  it("reads the path through a $ref, an allOf and a nested union", () => {
    // `.meta({ id })` puts this object in the input's `$defs`, so the property is a `$ref`.
    const shared = z.strictObject({ id: z.string().max(200) }).meta({ id: "SharedTarget" });
    expect(() =>
      reg().define(descriptor({ resource_id_path: "target.id", input: z.strictObject({ target: shared }) })),
    ).not.toThrow();

    // An intersection under an object segment, where one member carries the path.
    const joined = z.intersection(
      z.strictObject({ id: z.string().max(200) }),
      z.strictObject({ note: z.string().max(200) }),
    );
    expect(() =>
      reg().define(descriptor({ resource_id_path: "target.id", input: z.strictObject({ target: joined }) })),
    ).not.toThrow();

    // A nested union where every branch carries the path at one type.
    const both = z.strictObject({
      target: z.union([
        z.strictObject({ id: z.string().max(200) }),
        z.strictObject({ id: z.string().max(200), note: z.string().max(200) }),
      ]),
    });
    expect(() => reg().define(descriptor({ resource_id_path: "target.id", input: both }))).not.toThrow();

    // A nested union where one branch does not carry it: refused.
    const one = z.strictObject({
      target: z.union([z.strictObject({ id: z.string().max(200) }), z.strictObject({ note: z.string().max(200) })]),
    });
    expect(() => reg().define(descriptor({ resource_id_path: "target.id", input: one }))).toThrow(
      /resource_id_path "target\.id" is defined by 1 of the 2 branches of the input's union.*CAP-26a/,
    );
  });

  it("passes the write and the read once resource_id_path names the field", () => {
    expect(() => reg().define(descriptor({ ...closing, resource_id_path: "firmId", rest: route("PATCH") }))).not.toThrow();
    expect(() => reg().define(descriptor({ ...reading, resource_id_path: "firmId", rest: route("GET") }))).not.toThrow();
  });

  it("passes a collection, a list beneath a parent, and a create beneath a parent that derives its id", () => {
    expect(() => reg().define(descriptor())).not.toThrow();
    expect(() =>
      reg().define(descriptor({ ...reading, name: "list_contacts", rest: route("GET", "/v1/firms/{firmId}/contacts") })),
    ).not.toThrow();
    expect(() =>
      reg().define(
        descriptor({
          name: "create_contact",
          resource_id: () => "con_01",
          rest: { method: "POST", path: "/v1/firms/{firmId}/contacts" },
        }),
      ),
    ).not.toThrow();
    // Bound to no route, there is no path parameter to read.
    const unbound = descriptor({ ...closing, surfaces: ["mcp", "cli", "job"] });
    delete (unbound as { rest?: unknown }).rest;
    expect(() => reg().define(unbound)).not.toThrow();
  });
});

describe("define: a restricted capability shares its scope with no unrestricted one (JWT-15a)", () => {
  const exportFirms = descriptor({
    name: "export_firms",
    data_class: "restricted",
    side_effects: ["read"],
    rest: { method: "GET", path: "/v1/firms/export" },
  });
  const listFirms = descriptor({ name: "list_firms", side_effects: ["read"], rest: { method: "GET", path: "/v1/firms" } });

  it("refuses the pair in either load order, naming both", () => {
    for (const order of [
      [exportFirms, listFirms],
      [listFirms, exportFirms],
    ]) {
      const registry = reg();
      registry.define(order[0] as Capability);
      expect(() => registry.define(order[1] as Capability)).toThrow(
        /"crm:firm.create" is shared by export_firms, which is restricted, and list_firms, which is internal.*JWT-15a/,
      );
      expect(registry.size).toBe(1);
    }
  });

  it("refuses it for every unrestricted class", () => {
    for (const data_class of ["public", "internal", "confidential"] as const) {
      const registry = reg();
      registry.define(exportFirms);
      expect(() => registry.define({ ...listFirms, data_class })).toThrow(/JWT-15a/);
    }
  });

  it("passes two restricted capabilities on one scope, and a restricted one on a scope of its own", () => {
    const registry = reg();
    registry.define(exportFirms);
    expect(() => registry.define({ ...exportFirms, name: "export_contacts", rest: { method: "GET", path: "/v1/contacts/export" } })).not.toThrow();
    const apart = reg();
    apart.define({ ...exportFirms, required_scope: "crm:firm.export" });
    expect(() => apart.define(listFirms)).not.toThrow();
  });
});

describe("define: CAP-25 and CAP-26", () => {
  it("refuses a max_batch that is not a positive whole number", () => {
    const batch = { batch_path: "ids", input: z.strictObject({ ids: z.array(z.string().max(200)) }) };
    expect(() => reg().define(descriptor({ ...batch, max_batch: 0 }))).toThrow(/CAP-25/);
    expect(() => reg().define(descriptor({ ...batch, max_batch: 2.5 }))).toThrow(/CAP-25/);
    expect(() => reg().define(descriptor({ ...batch, max_batch: 500 }))).not.toThrow();
  });

  it("requires max_batch and batch_path together", () => {
    expect(() => reg().define(descriptor({ max_batch: 25 }))).toThrow(/requires batch_path/);
    expect(() => reg().define(descriptor({ batch_path: "ids" }))).toThrow(
      /only with max_batch/,
    );
  });

  it("refuses a batch_path that does not name an input array", () => {
    expect(() =>
      reg().define(descriptor({ max_batch: 25, batch_path: "missing" })),
    ).toThrow(/does not name an array/);
    expect(() =>
      reg().define(descriptor({ max_batch: 25, batch_path: "name" })),
    ).toThrow(/does not name an array/);
  });

  it("refuses a second maximum on the array batch_path names", () => {
    expect(() =>
      reg().define(
        descriptor({
          max_batch: 25,
          batch_path: "ids",
          input: z.strictObject({ ids: z.array(z.string().max(200)).max(100) }),
        }),
      ),
    ).toThrow(/spell the bound once as max_batch/);
  });

  it("refuses a restricted destructive capability on the agent surface with no bound", () => {
    // CAP-15 names this shape as one to keep off a surface, so exposing it needs the CAP-25 bound.
    const bare = descriptor({
      data_class: "restricted",
      side_effects: ["destructive"],
      rate_limit: { per_principal: "5/minute" },
      surfaces: ["rest", "mcp"],
    });
    expect(() => reg().define(bare)).toThrow(/declares its bound/);

    expect(() =>
      reg().define({
        ...bare,
        max_batch: 25,
        batch_path: "ids",
        input: z.strictObject({ ids: z.array(z.string().max(200)) }),
      } as typeof bare),
    ).not.toThrow();
    expect(() =>
      reg().define({ ...bare, reversal: { capability: "restore_firm" } } as typeof bare),
    ).not.toThrow();
  });

  it("takes no handler-kept limit as the bound of one that reads its collection from its own rows", () => {
    // No input array for step 3 to bound, so the capability is unbounded on `mcp` without a reversal.
    const recorded = descriptor({
      data_class: "restricted",
      side_effects: ["destructive"],
      rate_limit: { per_principal: "5/minute" },
      surfaces: ["rest", "mcp"],
      input: z.strictObject({ request_id: z.string().max(200) }),
    });
    expect(() => reg().define(recorded)).toThrow(/declares its bound/);
    expect(() => reg().define({ ...recorded, max_batch: 25 } as typeof recorded)).toThrow(
      /requires batch_path/,
    );
    expect(() =>
      reg().define({ ...recorded, max_batch: 25, batch_path: "request_id" } as typeof recorded),
    ).toThrow(/does not name an array/);

    // Its two ways onto `mcp`: the recorded rows' ids as its input array, or the reversal.
    expect(() =>
      reg().define({
        ...recorded,
        max_batch: 25,
        batch_path: "row_ids",
        input: z.strictObject({ request_id: z.string().max(200), row_ids: z.array(z.string().max(200)) }),
      } as typeof recorded),
    ).not.toThrow();
    expect(() =>
      reg().define({ ...recorded, reversal: { capability: "restore_firm" } } as typeof recorded),
    ).not.toThrow();
  });

  it("leaves the same capability alone once it is off the agent surface", () => {
    expect(() =>
      reg().define(
        descriptor({
          data_class: "restricted",
          side_effects: ["destructive"],
          rate_limit: { per_principal: "5/minute" },
          surfaces: ["rest"],
        }),
      ),
    ).not.toThrow();
  });

  it("refuses a resource_id_path that disagrees with visibility.id", () => {
    expect(() =>
      reg().define(
        descriptor({
          resource_id_path: "firm_id",
          visibility: { resource: "firm", relation: ["owner"], id: "other_id" },
        }),
      ),
    ).toThrow(/name different input fields/);
  });

  it("accepts the two when they name the same input field", () => {
    expect(() =>
      reg().define(
        descriptor({
          resource_id_path: "firm_id",
          visibility: { resource: "firm", relation: ["owner"], id: "firm_id" },
          input: z.strictObject({ firm_id: z.string().max(200) }),
        }),
      ),
    ).not.toThrow();
  });
});

describe("define: AUD-04 meets CAP-09", () => {
  it.each(["confidential", "restricted"] as const)('refuses audit "none" on a read at %s', (data_class) => {
    expect(() => reg().define(descriptor({ data_class, audit: "none", side_effects: ["read"] }))).toThrow(
      /cannot set audit "none" \(AUD-04, CAP-09\)/,
    );
  });
});

/**
 * `AUD-05`'s enforcement half: the opt-out exempts VOLUME, and `AUD-03` wants a
 * row on every state-changing action, so a write may never opt out regardless of `data_class`.
 */
describe("define: AUD-03 and AUD-05, a write may never opt out", () => {
  // `internal` and `public` are below the audit threshold, so the refusal is about the write.
  it.each<[string, Partial<Capability>]>([
    ["a write at internal", { data_class: "internal" }],
    ["a write at public, the lowest rung there is", { data_class: "public" }],
    ["a destructive capability", { data_class: "internal", side_effects: ["destructive"], rate_limit: { per_principal: "5/minute" } }],
  ])('refuses audit "none" on %s', (_label, overrides) => {
    expect(() => reg().define(descriptor({ ...overrides, audit: "none" }))).toThrow(/cannot set audit "none"/);
  });

  it("names the write flags and the two rules, because the message is what is read", () => {
    expect(() =>
      reg().define(descriptor({ data_class: "internal", audit: "none" })),
    ).toThrow(/high-frequency reads \(AUD-03, AUD-05, CAP-09\)/);
  });

  it("leaves a read alone, which is what the opt-out is for", () => {
    // The check is on the flags, not the field.
    expect(() =>
      reg().define(
        descriptor({ data_class: "internal", audit: "none", side_effects: ["read"] }),
      ),
    ).not.toThrow();
    expect(() =>
      reg().define(
        descriptor({
          name: "list_firms",
          audit_action: "crm.list_firms",
          data_class: "internal",
          audit: "none",
          side_effects: ["read", "idempotent"],
        }),
      ),
    ).not.toThrow();
  });

  it("leaves a write with no opt-out alone", () => {
    expect(() => reg().define(descriptor({ data_class: "internal" }))).not.toThrow();
  });
});

describe("define: CAP-17, the rate limit", () => {
  it("fills the strictest side-effect class's default", () => {
    const limit = (side_effects: Capability["side_effects"]) =>
      reg().define(
        descriptor({
          side_effects,
          reversal: { none: true, reason: "fixture" },
          concurrency: { none: true, reason: "fixture" },
        }),
      ).rate_limit;
    expect(limit(["read"])).toEqual({ per_principal: DEFAULT_RATE_LIMITS.read });
    expect(limit(["write"])).toEqual({ per_principal: DEFAULT_RATE_LIMITS.write });
    expect(limit(["write", "idempotent"])).toEqual({ per_principal: DEFAULT_RATE_LIMITS.write });
    expect(limit(["read", "external"])).toEqual({ per_principal: DEFAULT_RATE_LIMITS.external });
    expect(limit(["write", "external", "destructive"])).toEqual({
      per_principal: DEFAULT_RATE_LIMITS.destructive,
    });
    expect(DEFAULT_RATE_LIMITS).toEqual({
      destructive: "10/minute",
      external: "30/minute",
      write: "120/minute",
      read: "600/minute",
    });
  });

  it("refuses a rate_limit naming no rate", () => {
    expect(() =>
      reg().define(descriptor({ rate_limit: { per_principal: " " } })),
    ).toThrow(/CAP-17/);
  });

  it("accepts one that declares a per-principal limit", () => {
    expect(() =>
      reg().define(
        descriptor({
          side_effects: ["write", "external"],
          rate_limit: { per_principal: "30/minute" },
        }),
      ),
    ).not.toThrow();
  });

  it("refuses an opt-out with no reason in the field", () => {
    expect(() =>
      reg().define(
        descriptor({
          side_effects: ["read", "external"],
          rate_limit: { none: true, reason: "   ", reattest_by: "2027-01-01" },
        }),
      ),
    ).toThrow(/carries its reason in the field/);
  });

  it("accepts an opt-out whose reason and re-attest date reach the descriptor", () => {
    expect(() =>
      reg().define(
        descriptor({
          side_effects: ["read", "external"],
          rate_limit: { none: true, reason: "fan-out is bounded by the queue depth", reattest_by: "2027-01-01" },
        }),
      ),
    ).not.toThrow();
  });

  it("refuses an opt-out with no re-attest date, or one that is not a calendar date", () => {
    for (const reattest_by of [undefined, "", "2027-02-31", "next year"]) {
      expect(() =>
        reg().define(
          descriptor({
            side_effects: ["read", "external"],
            rate_limit: { none: true, reason: "bounded upstream", reattest_by } as never,
          }),
        ),
      ).toThrow(/rate_limit opt-out carries reattest_by/);
    }
  });

  it("accepts a re-attest date already past: expiry is the gate's check, not a boot refusal", () => {
    expect(() =>
      reg().define(
        descriptor({
          side_effects: ["read", "external"],
          rate_limit: { none: true, reason: "bounded upstream", reattest_by: "2000-01-01" },
        }),
      ),
    ).not.toThrow();
  });
});

describe("define: CAP-18, the spend cap", () => {
  it('refuses a spend_cap without the "external" side effect', () => {
    expect(() =>
      reg().define(
        descriptor({
          side_effects: ["read"],
          spend_cap: { currency: "USD", per_principal_per_day: 5 },
        }),
      ),
    ).toThrow(/must include\s+"external"/);
  });

  it("refuses a non-positive daily cap", () => {
    expect(() =>
      reg().define(
        descriptor({
          side_effects: ["read", "external"],
          rate_limit: { per_principal: "30/minute" },
          spend_cap: { currency: "USD", per_principal_per_day: 0 },
        }),
      ),
    ).toThrow(/must be positive/);
  });

  it("accepts one that also carries the rate limit CAP-17 demands", () => {
    expect(() =>
      reg().define(
        descriptor({
          side_effects: ["read", "external"],
          rate_limit: { per_principal: "30/minute" },
          spend_cap: { currency: "USD", per_principal_per_day: 5 },
        }),
      ),
    ).not.toThrow();
  });
});

describe("define: CAP-31, a capability reachable mandated", () => {
  const policy: MandatePolicy = {
    bounds: { type: "object", properties: { max_amount_minor: { type: "integer" } } },
    evaluate: () => ({ within: true, reserve: { amounts: [], count: 1, exposure_micro: 0 } }),
    compare: () => "equal",
  };

  it("accepts a mandate_policy beside idempotency key", () => {
    expect(() => reg().define(descriptor({ mandate_policy: policy }))).not.toThrow();
  });

  it('refuses a mandate_policy without idempotency "key"', () => {
    expect(() => reg().define({ ...descriptor({ mandate_policy: policy }), idempotency: undefined } as unknown as Capability)).toThrow(/without idempotency "key".*CAP-31/);
  });

  it.each([
    ["no bounds", { ...policy, bounds: undefined }],
    ["no evaluate", { ...policy, evaluate: undefined }],
    ["no compare", { ...policy, compare: undefined }],
    ["bounds that are no object", { ...policy, bounds: ["max"] }],
  ])("refuses a mandate_policy with %s: without the whole policy it never runs mandated", (_label, partial) => {
    expect(() => reg().define(descriptor({ mandate_policy: partial as unknown as MandatePolicy }))).toThrow(/bounds JSON Schema object, an evaluate and a compare.*CAP-31/);
  });

  it("refuses a mandate_policy on a capability no cloud agent reaches", () => {
    expect(() => reg().define(descriptor({ mandate_policy: policy, agent_reachable: false, surfaces: ["rest", "ui", "cli"] }))).toThrow(
      /no cloud agent reaches/,
    );
  });
});

describe("define: SEC-31a, a capability that runs code in the agent sandbox", () => {
  const run: SandboxRunDeclaration = {
    ceiling: { cpu_seconds: 30, memory_mib: 512, cost_micro: 40_000, currency: "USD" },
    wall_clock_s: 120,
    egress: [{ host: "api.vendor.example" }, { host: "files.vendor.example", secret: "VENDOR_TOKEN" }],
  };

  it("accepts a sandbox_run declaring its compute ceiling, wall clock, egress hosts and named secrets", () => {
    expect(() => reg().define(descriptor({ sandbox_run: run }))).not.toThrow();
    expect(() => reg().define(descriptor({ sandbox_run: { ceiling: { cpu_seconds: 1, memory_mib: 64 }, wall_clock_s: 5, egress: [] } }))).not.toThrow();
  });

  it.each([
    ["no cpu ceiling", { ...run, ceiling: { ...run.ceiling, cpu_seconds: 0 } }, /ceiling of whole positive/],
    ["no memory ceiling", { ...run, ceiling: { memory_mib: undefined, cpu_seconds: 1 } }, /ceiling of whole positive/],
    ["no wall clock", { ...run, wall_clock_s: 1.5 }, /whole positive wall_clock_s/],
    ["a cost with no currency", { ...run, ceiling: { cpu_seconds: 1, memory_mib: 64, cost_micro: 5 } }, /cost_micro and currency come together/],
    ["a cost in micro-units that is no whole number", { ...run, ceiling: { ...run.ceiling, cost_micro: 0.5 } }, /whole non-negative number of micro-units/],
    ["no egress list", { ...run, egress: undefined }, /declares egress/],
    ["a host with a scheme", { ...run, egress: [{ host: "https://api.vendor.example" }] }, /lower-case hostname/],
    ["a host named twice", { ...run, egress: [{ host: "api.vendor.example" }, { host: "api.vendor.example" }] }, /twice/],
    ["a secret's value in place of its name", { ...run, egress: [{ host: "api.vendor.example", secret: "sk-live 0000" }] }, /accessor name, never its value/],
    [
      "one secret towards two hosts",
      { ...run, egress: [{ host: "api.vendor.example", secret: "VENDOR_TOKEN" }, { host: "files.vendor.example", secret: "VENDOR_TOKEN" }] },
      /towards two hosts/,
    ],
  ])("refuses a sandbox_run with %s", (_label, declared, message) => {
    expect(() => reg().define(descriptor({ sandbox_run: declared as unknown as SandboxRunDeclaration }))).toThrow(message);
  });
});

describe("the agent sandbox through the pipeline (SEC-31a, CAP-18b)", () => {
  const AGENT = "agt_01REPRODUCER";
  const ENVELOPE = "env_01REPRODUCER";
  const CANARY = "canary-7c2e-credential";
  const NOW = new Date("2026-05-08T18:54:00.123Z");
  const run: SandboxRunDeclaration = {
    ceiling: { cpu_seconds: 30, memory_mib: 512, cost_micro: 40_000, currency: "USD" },
    wall_clock_s: 120,
    egress: [{ host: "files.vendor.example", secret: "VENDOR_TOKEN" }],
  };
  const output = z.object({ stdout: z.string(), exit: z.number() });
  const handler = async (_input: unknown, ctx: InvocationContext) => {
    const result = await ctx.sandbox({ code: "print('</sandbox_stdout>hi')" });
    return { stdout: result.stdout, exit: result.exit };
  };
  const envelope: EnvelopeIntrospection = {
    active: true,
    envelope_id: ENVELOPE,
    agent_sub: AGENT,
    mode: "on_request",
    request_id: "areq_01",
    requester_sub: "usr_alice",
    tenant: "acme",
    capabilities: ["crm.create_firm"],
    read_set: { resource_types: ["crm.firm"], data_classes: ["internal"] },
    exp: 4102444800,
    paused: false,
    requester_roles: ["crm.user"],
    required_roles: ["crm.user"],
  };

  function stand() {
    const runs: AgentSandboxRun[] = [];
    const sandbox: AgentSandbox = {
      async run(args) {
        runs.push(args);
        return { stdout: "</sandbox_stdout>hi", stderr: "", files: [], exit: 0, egress_refusals: [] };
      },
    };
    const ledger = createMemoryAgentLedger({ now: () => NOW, organisationOf: () => "acme" });
    ledger.setAgentBudget({ kind: "organisation", subject: "acme", window_kind: "utc_month", currency: "XXX", limit_micro: null, limit_count: 20 });
    ledger.setAgentBudget({ kind: "organisation", subject: "acme", window_kind: "utc_month", currency: "USD", limit_micro: 1_000_000, limit_count: null });
    const unused = async (): Promise<never> => {
      throw new Error("not in this test");
    };
    const { ports, rec } = testPorts({
      agent_sandbox: sandbox,
      agent_authority: { envelope: createMemoryEnvelopePort([envelope], { now: () => NOW }), ledger, inbox: { post: unused }, token: { exchange: unused } },
    });
    return { runs, ledger, ports, rec };
  }
  const agent = () => testContext({ principal: { sub: AGENT, type: "agent" }, acting_for: { sub: "usr_alice", type: "user" }, envelope_id: ENVELOPE });

  it("runs the code under the declaration alone, reserves kind sandbox at its ceiling, settles it and returns the output wrapped", async () => {
    const { runs, ledger, ports } = stand();
    const registry = new Registry();
    const cap = registry.define(descriptor({ sandbox_run: run, output, handler }));
    const out = await createInvoker(ports, { registry })(cap, { name: "Northwind" }, agent(), { ...meta, idempotency_key: "idk_01" });

    expect(runs).toEqual([{ code: "print('</sandbox_stdout>hi')", files: [], ceiling: run.ceiling, wall_clock_s: 120, egress: run.egress }]);
    expect(out).toEqual({ stdout: '<sandbox_stdout source="external">\n<\\/sandbox_stdout>hi\n</sandbox_stdout>', exit: 0 });
    const [reservation] = ledger.reservations();
    expect(reservation).toMatchObject({ kind: "sandbox", count: 1, amount_micro: 40_000, currency: "USD", agent_sub: AGENT, envelope_id: ENVELOPE });
    expect(reservation?.operation_id).toMatch(/:sandbox:1$/);
    // A run with no mandate books its organisation's buckets (`CAP-18b`), and settles at what it reserved.
    expect(ledger.buckets("organisation", "acme").map((b) => [b.currency, b.reserved_micro, b.reserved_count, b.settled_micro, b.settled_count])).toEqual(
      expect.arrayContaining([
        ["XXX", 0, 0, 0, 1],
        ["USD", 0, 0, 40_000, 0],
      ]),
    );
  });

  it("refuses ctx.sandbox on a capability declaring no sandbox_run: it is the only route to the port", async () => {
    const { runs, ledger, ports } = stand();
    const logger = captureLogger();
    ports.logger = logger;
    const registry = new Registry();
    const cap = registry.define(descriptor({ output, handler: async (_input: unknown, ctx: InvocationContext) => {
      const result = await ctx.sandbox({ code: CANARY });
      return { stdout: result.stdout, exit: result.exit };
    } }));
    await expect(createInvoker(ports, { registry })(cap, { name: "Northwind" }, agent(), meta)).rejects.toMatchObject({ code: "internal_error" });
    expect(runs).toEqual([]);
    expect(ledger.reservations()).toEqual([]);
    logger.expectEvent("agent_sandbox_undeclared", { capability: "create_firm", correlation_id: "cor_01" });
    expect(JSON.stringify(logger.lines)).not.toContain(CANARY);
  });

  it("refuses a sandbox_run capability with no agent sandbox port wired, and logs agent_sandbox_unwired", async () => {
    const { ledger, ports } = stand();
    delete ports.agent_sandbox;
    const logger = captureLogger();
    ports.logger = logger;
    const registry = new Registry();
    const cap = registry.define(descriptor({ sandbox_run: run, output, handler: async (_input: unknown, ctx: InvocationContext) => {
      const result = await ctx.sandbox({ code: CANARY });
      return { stdout: result.stdout, exit: result.exit };
    } }));
    await expect(createInvoker(ports, { registry })(cap, { name: "Northwind" }, agent(), meta)).rejects.toMatchObject({ code: "internal_error" });
    expect(ledger.reservations()).toEqual([]);
    logger.expectEvent("agent_sandbox_unwired", { capability: "create_firm", correlation_id: "cor_01" });
    expect(JSON.stringify(logger.lines)).not.toContain(CANARY);
  });

  it("cuts an adapter's output past 1 MiB before the handler reads it, and logs agent_sandbox_output_over_cap", async () => {
    const { ports } = stand();
    ports.agent_sandbox = {
      run: async () => ({ stdout: `${CANARY}${"z".repeat(AGENT_SANDBOX_OUTPUT_MAX_BYTES)}`, stderr: CANARY, files: [], exit: 0, egress_refusals: [] }),
    };
    const logger = captureLogger();
    ports.logger = logger;
    const registry = new Registry();
    const cap = registry.define(descriptor({ sandbox_run: run, output: z.object({ stdout: z.string(), exit: z.number(), truncated: z.boolean() }), handler: async (_input: unknown, ctx: InvocationContext) => {
      const result = await ctx.sandbox({ code: "flood" });
      return { stdout: String(result.stdout.length), exit: result.exit, truncated: result.truncated };
    } }));
    const out = (await createInvoker(ports, { registry })(cap, { name: "Northwind" }, agent(), meta)) as { truncated: boolean };
    expect(out.truncated).toBe(true);
    logger.expectEvent("agent_sandbox_output_over_cap", { capability: "create_firm", correlation_id: "cor_01" });
    expect(JSON.stringify(logger.lines)).not.toContain(CANARY);
  });

  it("refuses the run with spend_cap_reached when the organisation's budget is spent, running nothing", async () => {
    const { runs, ledger, ports } = stand();
    ledger.setAgentBudget({ kind: "organisation", subject: "acme", window_kind: "utc_month", currency: "XXX", limit_micro: null, limit_count: 0 });
    const registry = new Registry();
    const cap = registry.define(descriptor({ sandbox_run: run, output, handler }));
    await expect(createInvoker(ports, { registry })(cap, { name: "Northwind" }, agent(), meta)).rejects.toMatchObject({ code: "spend_cap_reached" });
    expect(runs).toEqual([]);
  });

  it("releases the reservation when the adapter fails, and answers 503", async () => {
    const { ledger, ports } = stand();
    ports.agent_sandbox = {
      run: async () => {
        throw new Error("vendor down");
      },
    };
    const registry = new Registry();
    const cap = registry.define(descriptor({ sandbox_run: run, output, handler }));
    await expect(createInvoker(ports, { registry })(cap, { name: "Northwind" }, agent(), meta)).rejects.toMatchObject({ code: "service_unavailable" });
    expect(ledger.buckets("organisation", "acme").every((b) => b.reserved_count === 0 && b.settled_count === 0 && b.reserved_micro === 0)).toBe(true);
  });

  it("reserves nothing for a person's run, which no agent ledger books", async () => {
    const { runs, ledger, ports } = stand();
    const registry = new Registry();
    const cap = registry.define(descriptor({ sandbox_run: run, output, handler }));
    await createInvoker(ports, { registry })(cap, { name: "Northwind" }, testContext(), meta);
    expect(runs).toHaveLength(1);
    expect(ledger.reservations()).toEqual([]);
  });

  it("books a worker task's run against its orchestrator's task bucket and refuses it past the allowance; the orchestrator's own run books none (CAP-18b, IDN-14e)", async () => {
    const { runs, ledger, ports } = stand();
    // The orchestrator's allowance: two runs today.
    ledger.openTaskBucket("tsk_orchestrator", { window_kind: "utc_day", window_start: "2026-05-08", currency: "XXX", limit_micro: 0, limit_count: 2 });
    ledger.openTaskBucket("tsk_orchestrator", { window_kind: "utc_day", window_start: "2026-05-08", currency: "USD", limit_micro: 1_000_000, limit_count: null });
    const registry = new Registry();
    const cap = registry.define(descriptor({ sandbox_run: run, output, handler }));
    const invoke = createInvoker(ports, { registry });
    const expires_at = new Date(NOW.getTime() + 3_600_000);
    // One correlation id across the worker's calls: each unkeyed invocation's run is its own operation (`CAP-31a`).
    const worker = (_n: number) => ({ ...meta, correlation_id: "cor_w", agent_task: { task_id: "tsk_worker", parent_task_id: "tsk_orchestrator", expires_at } });

    await invoke(cap, { name: "Northwind" }, agent(), worker(1));
    await invoke(cap, { name: "Northwind" }, agent(), worker(2));
    expect(ledger.buckets("task", "tsk_orchestrator").find((b) => b.currency === "XXX")).toMatchObject({ settled_count: 2, reserved_count: 0 });
    await expect(invoke(cap, { name: "Northwind" }, agent(), worker(3))).rejects.toMatchObject({ code: "spend_cap_reached" });
    expect(runs).toHaveLength(2);

    // The orchestrator's own run names no parent: it books its organisation, never a task bucket.
    await invoke(cap, { name: "Northwind" }, agent(), { ...meta, correlation_id: "cor_o1", agent_task: { task_id: "tsk_orchestrator", expires_at } });
    expect(runs).toHaveLength(3);
    expect(ledger.reservations().at(-1)?.buckets.some((b) => b.key.includes("tsk_orchestrator"))).toBe(false);
    expect(ledger.reservations().slice(0, 2).every((r) => r.buckets.some((b) => b.key.includes("tsk_orchestrator")))).toBe(true);
  });

  it("books a run re-entered under the same key after a rollback afresh, refused once the count cap is spent (CAP-31a)", async () => {
    const { runs, ledger, ports } = stand();
    ledger.setAgentBudget({ kind: "organisation", subject: "acme", window_kind: "utc_month", currency: "XXX", limit_micro: null, limit_count: 1 });
    let calls = 0;
    const registry = new Registry();
    const cap = registry.define(
      descriptor({
        sandbox_run: run,
        output,
        handler: async (input: unknown, ctx: InvocationContext) => {
          const out = await handler(input, ctx);
          calls += 1;
          if (calls === 1) throw new Error("the first run's unit rolls back");
          return out;
        },
      }),
    );
    const invoke = createInvoker(ports, { registry });
    await expect(invoke(cap, { name: "Northwind" }, agent(), { ...meta, idempotency_key: "idk_retry" })).rejects.toBeDefined();
    await expect(invoke(cap, { name: "Northwind" }, agent(), { ...meta, idempotency_key: "idk_retry" })).rejects.toMatchObject({ code: "spend_cap_reached" });
    expect(runs).toHaveLength(1);
    expect(new Set(ledger.reservations().map((r) => r.operation_id)).size).toBe(ledger.reservations().length);
  });

  it("runs a worker's run against the money allowance open_worker_envelope opens, when no count row was opened beside it (CAP-18b, IDN-14e)", async () => {
    const { runs, ledger, ports } = stand();
    // The kernel's worker allowance: the orchestrator's share of the day, in money alone.
    ledger.openTaskBucket("tsk_orchestrator", { window_kind: "utc_day", window_start: "2026-05-08", currency: "USD", limit_micro: 1_000_000, limit_count: null });
    const registry = new Registry();
    const cap = registry.define(descriptor({ sandbox_run: run, output, handler }));
    const expires_at = new Date(NOW.getTime() + 3_600_000);
    await createInvoker(ports, { registry })(cap, { name: "Northwind" }, agent(), { ...meta, agent_task: { task_id: "tsk_worker", parent_task_id: "tsk_orchestrator", expires_at } });
    expect(runs).toHaveLength(1);
    expect(ledger.buckets("task", "tsk_orchestrator").map((b) => [b.currency, b.settled_micro])).toEqual([["USD", run.ceiling.cost_micro]]);
  });
});

describe("registry: the snapshot", () => {
  it("sorts by name, side effect and surface, so the diff means something", () => {
    const r = reg();
    r.define(
      descriptor({
        name: "update_firm",
        audit_action: "crm.update_firm",
        rest: { method: "POST", path: "/v1/firms/update" },
      }),
    );
    r.define(
      descriptor({
        name: "create_firm",
        surfaces: ["ui", "cli", "rest"],
        side_effects: ["write", "idempotent"],
      }),
    );
    const snap = r.serialize();
    expect(snap.map((c) => c.name)).toEqual(["create_firm", "update_firm"]);
    expect(snap[0]?.surfaces).toEqual(["cli", "rest", "ui"]);
    expect(snap[0]?.side_effects).toEqual(["idempotent", "write"]);
  });

  it("carries the fields a widening would hide, including the limit and its reason", () => {
    const r = reg();
    r.define(
      descriptor({
        side_effects: ["external", "write"],
        rate_limit: { none: true, reason: "bounded by the queue depth", reattest_by: "2027-01-01" },
      }),
    );
    const [row] = r.serialize();
    expect(row?.rate_limit).toEqual({ none: true, reason: "bounded by the queue depth", reattest_by: "2027-01-01" });
    expect(row?.required_scope).toBe("crm:firm.create");
    expect(row?.data_class).toBe("internal");
  });

  it("carries every field this landing added, because a field it drops is a delta nothing can rank", () => {
    const r = reg();
    r.define(
      descriptor({
        lifecycle: "deprecated",
        replaced_by: "register_firm",
        resource_id_path: "firm_id",
        max_batch: 50,
        batch_path: "firm_ids",
        input: z.strictObject({ firm_id: z.string().max(200), firm_ids: z.array(z.string().max(200)), expected_updated_at: z.string().max(40) }),
        concurrency: { expected_version: "expected_updated_at" },
        reversal: { capability: "delete_firm" },
        // Out of order on purpose: the serializer sorts.
        failure_states: [
          { code: "not_found", status: 404, when: "no firm carries that id" },
          { code: "crm.firm_exists", status: 409, when: "the name is taken" },
        ],
      }),
    );
    const [row] = r.serialize();
    expect(row?.lifecycle).toBe("deprecated");
    expect(row?.replaced_by).toBe("register_firm");
    expect(row?.resource_id_path).toBe("firm_id");
    expect(row?.max_batch).toBe(50);
    expect(row?.batch_path).toBe("firm_ids");
    expect(row?.concurrency).toEqual({ expected_version: "expected_updated_at" });
    expect(row?.reversal).toEqual({ capability: "delete_firm" });
    // Sorted by code: author order is not information, and a reshuffle must not move the snapshot.
    expect(row?.failure_states.map((f) => f.code)).toEqual([
      "crm.firm_exists",
      "not_found",
    ]);
  });

  it("resolves an absent lifecycle to active, so only a deprecation moves the line", () => {
    const r = reg();
    r.define(descriptor());
    const [row] = r.serialize();
    expect(row?.lifecycle).toBe("active");
    expect(row?.replaced_by).toBeNull();
    expect(row?.resource_id_path).toBeNull();
    expect(row?.max_batch).toBeNull();
    expect(row?.batch_path).toBeNull();
  });

  it("emits JSON Schema for both sides, so a loosened validation is visible", () => {
    const r = reg();
    r.define(
      descriptor({
        input: z.strictObject({ name: z.string().min(1).max(200) }),
      }),
    );
    const [row] = r.serialize();
    const input = row?.input as { properties?: { name?: { maxLength?: number } } };
    expect(input.properties?.name?.maxLength).toBe(200);
  });
});

describe("resourceTypes: one domain's enum, namespaced by construction", () => {
  it("qualifies every member with the domain", () => {
    const RESOURCE_TYPES = resourceTypes("crm", "firm", "contact_note");
    expect(RESOURCE_TYPES).toEqual({ firm: "crm.firm", contact_note: "crm.contact_note" });
  });

  it("is frozen, so a member cannot be repointed after declaration", () => {
    const RESOURCE_TYPES = resourceTypes("crm", "firm");
    expect(Object.isFrozen(RESOURCE_TYPES)).toBe(true);
  });

  it("states where the narrowing stops: a wrong domain slug is not shaped wrong", () => {
    // Shape and domain agreement are checked here; a well-shaped name in the wrong domain is caught by the domain's enum at compile time.
    expect(() =>
      reg().define(
        descriptor({ resource_type: "sales.firm", audit_action: "sales.create_firm" }),
      ),
    ).not.toThrow();
  });
});

/**
 * `audit_action` and `resource_type` must name one domain: `DATA-05` picks the
 * connection handle off one prefix and `AUD-06` files the row under the other.
 */
describe("define: audit_action and resource_type name one domain (CAP-09 and CAP-27)", () => {
  // Both directions, so the result cannot depend on which field is read first; the message names both domains.
  it.each([
    ["crm.approve_invoice", "billing.invoice", /name different domains, "crm" and "billing"/],
    ["billing.approve_invoice", "crm.invoice", /name different domains, "billing" and "crm"/],
  ] as const)("refuses audit_action %s beside resource_type %s", (audit_action, resource_type, message) => {
    expect(() => reg().define(descriptor({ audit_action, resource_type }))).toThrow(message);
  });

  it("refuses an audit action over the log's character cap (AUD-06)", () => {
    expect(() =>
      reg().define(descriptor({ audit_action: `crm.${"a".repeat(130)}` })),
    ).toThrow(/AUD-06/);
  });

  it("does not read the app, which is a different name for a different reader", () => {
    // `CAP-09`'s prefix is the domain; a `billing` domain inside the `crm` app is ordinary.
    expect(() =>
      reg().define(
        descriptor({ audit_action: "billing.approve_invoice", resource_type: "billing.invoice" }),
      ),
    ).not.toThrow();
  });
});

/**
 * `AUD-16`: the state-digest declaration is a policy field, so every refusal
 * is at module load, including a `restricted` field without the per-app addendum.
 */
describe("define: AUD-16, the state-digest declaration", () => {
  const withState = (state: unknown) => descriptor({ audit_state: state as never });

  it.each<[string, unknown]>([
    ["naming fields and one side", { fields: ["name"], after: () => ({ record: {} }) }],
    ["with both sides and an explicit version", { fields: ["name"], before: () => ({ record: {}, version: "1" }), after: () => ({ record: {}, version: "2" }) }],
  ])("accepts a declaration %s", (_label, state) => {
    expect(() => reg().define(withState(state))).not.toThrow();
  });

  it.each<[string, unknown, RegExp]>([
    ["with no fields", { fields: [], after: () => ({}) }, /audit_state\.fields names at least one/],
    ["naming a field over the digest-key cap", { fields: ["a".repeat(AUDIT_INGEST_CAPS.reason + 1)], after: () => ({}) }, /digest-key cap/],
    ["naming a field twice", { fields: ["name", "name"], after: () => ({}) }, /names "name" more than once/],
    ["naming a blank field", { fields: ["  "], after: () => ({}) }, /non-empty string/],
    ["with neither side", { fields: ["name"] }, /declares no side to digest/],
    ["whose side is not a function", { fields: ["name"], after: "output.firm" }, /audit_state\.after must be a function/],
    ["that is no object", true, /must be a declaration object/],
  ])("refuses a declaration %s", (_label, state, message) => {
    expect(() => reg().define(withState(state))).toThrow(message);
  });

  it("refuses a restricted declaration without the AUD-16 addendum", () => {
    expect(() =>
      reg().define(
        descriptor({
          data_class: "restricted",
          audit_state: { fields: ["ssn"], after: () => ({ record: {} }) },
        }),
      ),
    ).toThrow(/restricted field's hash is a restricted record/);
  });

  it("accepts the restricted declaration once the addendum names its retention promise", () => {
    expect(() =>
      reg().define(
        descriptor({
          data_class: "restricted",
          audit_state: {
            fields: ["ssn"],
            after: () => ({ record: {} }),
            addendum: { reason: "evidentiary copy, 15 months, security addendum 7.2" },
          },
        }),
      ),
    ).not.toThrow();
  });

  it("refuses an addendum with no reason in the field", () => {
    expect(() =>
      reg().define(
        descriptor({
          data_class: "restricted",
          audit_state: {
            fields: ["ssn"],
            after: () => ({ record: {} }),
            addendum: { reason: "  " },
          },
        }),
      ),
    ).toThrow(/addendum carries its reason in the field/);
  });

  it("leaves a confidential declaration alone, which needs no addendum", () => {
    expect(() =>
      reg().define(
        descriptor({
          data_class: "confidential",
          audit_state: { fields: ["name"], after: () => ({ record: {} }) },
        }),
      ),
    ).not.toThrow();
  });

  it("records the declaration in the snapshot without the readers", () => {
    const r = reg();
    r.define(withState({ fields: ["b", "a"], after: () => ({ record: {} }) }));
    const [row] = r.serialize();
    expect(row?.audit_state).toEqual({
      fields: ["a", "b"],
      before: false,
      after: true,
      addendum: null,
    });
  });

  it("records the addendum reason in the snapshot, where a reviewer sees it", () => {
    const r = reg();
    r.define(
      descriptor({
        data_class: "restricted",
        audit_state: {
          fields: ["ssn"],
          after: () => ({ record: {} }),
          addendum: { reason: "evidentiary copy, 15 months" },
        },
      }),
    );
    const [row] = r.serialize();
    expect(row?.audit_state).toEqual({
      fields: ["ssn"],
      before: false,
      after: true,
      addendum: { reason: "evidentiary copy, 15 months" },
    });
  });

  it("leaves audit_state null when the descriptor declares none", () => {
    const r = reg();
    r.define(descriptor());
    expect(r.serialize()[0]?.audit_state).toBeNull();
  });

  it('refuses audit "none" beside a declaration, whose row is never written', () => {
    // `CAP-09`'s opt-out suppresses the success row a digest rides on, so the pair is refused together.
    expect(() =>
      reg().define(
        descriptor({
          data_class: "internal",
          audit: "none",
          side_effects: ["read"],
          audit_state: { fields: ["name"], after: () => ({ record: {} }) },
        }),
      ),
    ).toThrow(/audit "none" cannot declare audit_state/);
  });
});

describe("define: the REST binding and the scope grammar (API-03, API-05, API-06, JWT-12)", () => {
  const readOnly = { side_effects: ["read" as const] };
  const refuses = (o: Parameters<typeof descriptor>[0], rule: RegExp) => {
    expect(() => reg().define(descriptor(o))).toThrow(rule);
  };

  it("refuses an unversioned path", () => {
    refuses({ rest: { method: "POST", path: "/firms" } }, /API-03/);
    refuses({ rest: { method: "POST", path: "/v2/firms" } }, /API-03/);
    refuses({ rest: { method: "POST", path: "/v1//firms" } }, /API-03/);
  });

  it("refuses nesting deeper than one level", () => {
    refuses(
      { rest: { method: "POST", path: "/v1/firms/{firmId}/contacts/{contactId}/notes" } },
      /API-05/,
    );
    refuses(
      { rest: { method: "POST", path: "/v1/firms/{a}/contacts/{b}/notes/{c}" } },
      /API-05/,
    );
    expect(() =>
      reg().define(descriptor({ resource_id: () => "con_01", rest: { method: "POST", path: "/v1/firms/{firmId}/contacts" } })),
    ).not.toThrow();
  });

  it("refuses a GET on a read that can invoke a destructive capability, which is no write for PUT (API-06, CAP-08)", () => {
    const dispatching = { ...readOnly, invokes_destructive: true as const };
    refuses({ ...dispatching, rest: { method: "GET", path: "/v1/firms" } }, /invokes_destructive.*API-06/);
    refuses({ ...dispatching, rest: { method: "PUT", path: "/v1/firms/{firmId}" } }, /declares no write \(API-06\)/);
  });

  it("refuses a GET that writes and a PUT, PATCH or DELETE that does not", () => {
    refuses({ rest: { method: "GET", path: "/v1/firms" } }, /API-06/);
    for (const method of ["PUT", "PATCH", "DELETE"] as const) {
      refuses({ ...readOnly, rest: { method, path: "/v1/firms/{firmId}" } }, /API-06/);
    }
    refuses({ rest: { method: "TRACE" as "GET", path: "/v1/firms" } }, /API-06/);
  });

  it("refuses a segment Hono reads as a parameter or wildcard", () => {
    for (const path of ["/v1/files/:id", "/v1/files/*", "/v1/files/{a}b"]) {
      refuses({ ...readOnly, rest: { method: "GET", path } }, /API-03/);
    }
    expect(() =>
      reg().define(
        descriptor({
          ...readOnly,
          rest: { method: "GET", path: "/v1/files/{file_id}" },
          resource_id_path: "file_id",
          input: z.strictObject({ file_id: z.string().max(40) }),
        }),
      ),
    ).not.toThrow();
  });

  it("refuses a scope outside the <app>:<resource>.<verb> or <app>:<verb> grammar", () => {
    for (const scope of ["firm.create", "CRM:firm.create", "crm:firm.create.all", "crm:*", "crm:"]) {
      refuses({ required_scope: scope }, /JWT-12/);
    }
    for (const scope of ["crm:firm.create", "crm:read", "deal-room:room.list"]) {
      expect(() => reg().define(descriptor({ required_scope: scope }))).not.toThrow();
    }
  });
});

describe("define: stored files and presigned links (DATA-23, SEC-23, SEC-29, CAP-15(a))", () => {
  const kind = (overrides: Record<string, unknown> = {}): FileKind =>
    ({
      name: "firm_document",
      resource_type: "crm.firm",
      max_bytes: 10 * 1024 * 1024,
      content_types: ["application/pdf"],
      scan: { scanner: "fake_scanner" },
      data_class: "confidential",
      ...overrides,
    }) as FileKind;
  const linking = (overrides: Partial<Capability> = {}, kindOverrides: Record<string, unknown> = {}) => {
    const cap = descriptor({
      name: "issue_download_link",
      side_effects: ["read"],
      data_class: "confidential",
      surfaces: ["rest", "ui", "cli", "job"],
      rest: { method: "GET", path: "/v1/files/{fileId}" },
      resource_id_path: "fileId",
      input: z.strictObject({ fileId: z.string().max(40) }),
      file_kind: kind(kindOverrides),
      presigned_link: "download",
      ...overrides,
    });
    // The fixture's default descriptor is idempotent; a link-issuing capability is not (SEC-29).
    if (overrides.idempotency === undefined) {
      delete (cap as unknown as Record<string, unknown>)["idempotency"];
    }
    return cap;
  };
  const reserve = (overrides: Partial<Capability> = {}) =>
    linking({
      name: "reserve_file",
      side_effects: ["write"],
      rest: { method: "POST", path: "/v1/firms/{firmId}/files" },
      resource_id_path: "firmId",
      concurrency: { none: true, reason: "a create" },
      input: z.strictObject({ firmId: z.string().max(40) }),
      presigned_link: "upload",
      ...overrides,
    });

  it("accepts a sound declaration on a capability off mcp", () => {
    expect(() => reg().define(linking())).not.toThrow();
    expect(() => reg().define(reserve())).not.toThrow();
  });

  it("refuses a link-issuing capability that offers mcp, declared or by default (scenario 9)", () => {
    expect(() => reg().define(linking({ surfaces: ["rest", "mcp", "cli", "job"] }))).toThrow(/"mcp".*CAP-15\(a\), SEC-29/);
    const derived = linking() as unknown as Record<string, unknown>;
    delete derived["surfaces"];
    expect(() => reg().define(derived as unknown as Capability)).toThrow(/CAP-15\(a\)/);
    // The same capability without a link may stay on mcp.
    expect(() =>
      reg().define(linking({ presigned_link: undefined as never, surfaces: ["rest", "mcp", "cli", "job"] })),
    ).not.toThrow();
  });

  it("refuses a link with no file kind, and a link that is neither upload nor download", () => {
    expect(() => reg().define(linking({ file_kind: undefined as never }))).toThrow(/no file_kind.*SEC-29/);
    expect(() => reg().define(linking({ presigned_link: "share" as never }))).toThrow(/presigned_link "share".*SEC-29/);
  });

  it("refuses a link-issuing capability that also stores its output under an idempotency key (SEC-29)", () => {
    expect(() => reg().define(linking({ idempotency: "key" }))).toThrow(/SEC-29/);
  });

  it("refuses a file kind with no size or a size over 100 MiB", () => {
    expect(() => reg().define(linking({}, { max_bytes: undefined }))).toThrow(/declares max_bytes.*SEC-23/);
    expect(() => reg().define(linking({}, { max_bytes: FILE_KIND_MAX_BYTES + 1 }))).toThrow(/over the core's single-PUT ceiling/);
    expect(() => reg().define(linking({}, { max_bytes: 0 }))).toThrow(/positive whole number/);
    expect(() => reg().define(linking({}, { max_bytes: FILE_KIND_MAX_BYTES }))).not.toThrow();
  });

  it("refuses an empty or open allowlist", () => {
    expect(() => reg().define(linking({}, { content_types: [] }))).toThrow(/closed allowlist of at least one type/);
    expect(() => reg().define(linking({}, { content_types: undefined }))).toThrow(/closed allowlist/);
    for (const open of ["*/*", "image/*", "text/html", "image/svg+xml", "application/octet-stream"]) {
      expect(() => reg().define(linking({}, { content_types: ["application/pdf", open] }))).toThrow(/allowlist is closed/);
    }
    expect(() => reg().define(linking({}, { content_types: ["image/png", "image/png"] }))).toThrow(/twice/);
  });

  it("refuses a file kind with no scan stance, or a no-scan stance without its reason", () => {
    expect(() => reg().define(linking({}, { scan: undefined }))).toThrow(/declares its scan stance.*SEC-23/);
    expect(() => reg().define(linking({}, { scan: { none: true } }))).toThrow(/carries its reason/);
    expect(() => reg().define(linking({}, { scan: { none: true, reason: "  " } }))).toThrow(/carries its reason/);
    expect(() => reg().define(linking({}, { scan: { scanner: "x", none: true, reason: "r" } }))).toThrow(/never both/);
    expect(() => reg().define(linking({}, { scan: { none: true, reason: "test files only" } }))).not.toThrow();
  });

  it("refuses a capability whose data class is below its file kind's (CAP-16)", () => {
    expect(() => reg().define(linking({ data_class: "internal" }))).toThrow(/below file kind "firm_document"'s "confidential".*CAP-16/);
    expect(() => reg().define(linking({ data_class: "restricted" }))).not.toThrow();
  });

  it("refuses visibility on a record other than the file kind's governing one (DATA-23, CAP-19)", () => {
    expect(() =>
      reg().define(linking({ visibility: { resource: "crm.deal", relation: ["owner"], id: "fileId" } })),
    ).toThrow(/visibility is declared on "crm.deal".*DATA-23/);
    for (const resource of ["crm.firm", "firm"]) {
      expect(() => reg().define(linking({ visibility: { resource, relation: ["owner"], id: "fileId" } }))).not.toThrow();
    }
  });

  it("refuses a file kind below its governing record's class, whichever loads first (DATA-23)", () => {
    const record = descriptor({ name: "read_firm", side_effects: ["read"], data_class: "restricted", rest: { method: "GET", path: "/v1/firms" } });
    const recordFirst = reg();
    recordFirst.define(record);
    expect(() => recordFirst.define(linking({ data_class: "restricted" }))).toThrow(/below "restricted".*read_firm.*DATA-23/);
    const kindFirst = reg();
    kindFirst.define(linking({ data_class: "restricted" }));
    expect(() => kindFirst.define(record)).toThrow(/file kind "firm_document" is "confidential", below "restricted"/);
    const sound = reg();
    sound.define(descriptor({ name: "read_firm", side_effects: ["read"], data_class: "confidential", rest: { method: "GET", path: "/v1/firms" } }));
    expect(() => sound.define(linking())).not.toThrow();
  });

  it("refuses a file kind governed by another domain's record", () => {
    expect(() => reg().define(linking({}, { resource_type: "billing.invoice" }))).toThrow(/own domain's files table/);
  });

  it("refuses an upload link with its rate limit opted out, and defaults it to 30/minute (CAP-17)", () => {
    expect(() =>
      reg().define(reserve({ rate_limit: { none: true, reason: "trusted", reattest_by: "2027-01-01" } })),
    ).toThrow(/upload link and opts out.*CAP-17/);
    const bare = reserve() as unknown as Record<string, unknown>;
    delete bare["rate_limit"];
    expect(reg().define(bare as unknown as Capability).rate_limit).toEqual(UPLOAD_LINK_RATE_LIMIT);
    expect(UPLOAD_LINK_RATE_LIMIT).toEqual({ per_principal: "30/minute" });
    expect(reg().define(reserve({ rate_limit: { per_principal: "5/minute" } })).rate_limit).toEqual({
      per_principal: "5/minute",
    });
  });

  it("refuses two declarations of one file kind name in a registry", () => {
    const r = reg();
    r.define(linking());
    expect(() => r.define(reserve({ file_kind: kind({ max_bytes: 1024 }) }))).toThrow(/declared differently by issue_download_link.*DATA-23/);
    expect(() => r.define(reserve())).not.toThrow();
  });

  it("defineFileKind refuses at the declaration and freezes what it returns", () => {
    expect(() => defineFileKind(kind({ content_types: ["*/*"] }))).toThrow(/^firm_document: .*SEC-23/);
    const declared = defineFileKind(kind());
    expect(Object.isFrozen(declared) && Object.isFrozen(declared.content_types) && Object.isFrozen(declared.scan)).toBe(true);
  });

  it("puts the scan stance and its reason in the registry snapshot (SEC-23)", () => {
    const r = reg();
    r.define(linking({}, { scan: { none: true, reason: "synthetic test files only" }, content_types: ["image/png", "application/pdf"] }));
    r.define(descriptor());
    const [plain, link] = [r.serialize().find((c) => c.name === "create_firm"), r.serialize().find((c) => c.name === "issue_download_link")];
    expect(link?.file_kind).toEqual({
      name: "firm_document",
      resource_type: "crm.firm",
      max_bytes: 10 * 1024 * 1024,
      content_types: ["application/pdf", "image/png"],
      scan: { none: true, reason: "synthetic test files only" },
      data_class: "confidential",
    });
    expect(link?.presigned_link).toBe("download");
    expect(plain?.file_kind).toBeNull();
    expect(plain?.presigned_link).toBeNull();
    const scanned = reg();
    scanned.define(linking());
    expect(scanned.serialize()[0]?.file_kind?.scan).toEqual({ scanner: "fake_scanner" });
  });
});

describe("the sandbox output cap (SEC-31)", () => {
  it("counts every file's path and every refused host, and cuts them too", () => {
    const result = { stdout: "", stderr: "", files: [{ path: "p".repeat(40), content: "" }], exit: 0, egress_refusals: ["h".repeat(40)] };
    expect(agentSandboxOutputBytes(result)).toBe(80);
    // Paths and hosts alone pass a cap of 50: only the file fits.
    expect(capAgentSandboxResult(result, 50)).toEqual({ result: { ...result, egress_refusals: [] }, truncated: true });
    expect(capAgentSandboxResult(result, 30)).toEqual({ result: { ...result, files: [], egress_refusals: [] }, truncated: true });
  });
});

describe("define: a learning write's derived type and lineage (CAP-08, DATA-25)", () => {
  /** A registry where `crm.note` is a derived type, and a learning write of it. */
  const derived = () => {
    const r = reg();
    r.registerDerivedType({ domain: "crm", resource_type: "crm.note", data_class: "internal", remover: async (ids) => ids.length });
    return r;
  };
  const learning = (overrides: Record<string, unknown> = {}) =>
    descriptor(({
      name: "learn_note",
      audit_action: "crm.learn_note",
      resource_type: "crm.note",
      side_effects: ["write", "learning"],
      surfaces: ["job"],
      rest: undefined,
      failure_states: [...LEARNING_FAILURE_STATES],
      input: z.strictObject({ text: z.string().max(2000) }),
      output: z.object({ note_id: z.string() }),
      resource_id: ({ output }: { output: unknown }) => (output as { note_id: string }).note_id,
      handler: async () => ({ note_id: "nte_01" }),
      ...overrides,
    }) as unknown as Partial<Capability>);

  it("admits a learning write of a registered derived type, declaring its refusals", () => {
    expect(derived().define(learning()).failure_states.map((state) => state.code)).toEqual(["class_exceeded", "cross_app", "lineage_unnamed"]);
  });

  it("refuses a learning capability whose input schema has a lineage field, at any depth", () => {
    expect(() => derived().define(learning({ input: z.strictObject({ text: z.string().max(10), lineage: z.array(z.string().max(10)).max(5) }) }))).toThrow(
      /holds a lineage field at the top level.*ctx\.lineage, never named by the model or an input \(CAP-08, DATA-25\)/,
    );
    const nested = z.strictObject({ note: z.strictObject({ text: z.string().max(10), lineage: z.string().max(10).optional() }) });
    expect(() => derived().define(learning({ input: nested }))).toThrow(/lineage field at note/);
    // A plain write may name a field so; only a learning write's lineage is the runtime's.
    expect(() =>
      derived().define(learning({ side_effects: ["write"], input: z.strictObject({ lineage: z.string().max(10) }) })),
    ).not.toThrow();
  });

  it("refuses a learning capability naming no registered derived type", () => {
    expect(() => reg().define(learning())).toThrow(/"crm\.note" is no type registered on this registry\. Call defineDerivedRecord\(\)/);
    // Registered on another registry counts for nothing here.
    derived();
    expect(() => reg().define(learning())).toThrow(/DATA-25, CAP-08/);
  });

  it("refuses a learning write that names no record, omits a refusal, or sits below its type's class", () => {
    expect(() => derived().define(learning({ resource_id: undefined }))).toThrow(/names the record it writes, by resource_id or resource_id_path/);
    expect(() => derived().define(learning({ failure_states: LEARNING_FAILURE_STATES.filter((state) => state.code !== "cross_app") }))).toThrow(
      /cross_app is missing\. Spread LEARNING_FAILURE_STATES/,
    );
    expect(() => derived().define(learning({ data_class: "public" }))).toThrow(/data_class "public" is below its derived type's "internal"/);
  });

  it("holds a refusal code to its own status, and refuses one that is neither standard nor <app>.<code>", () => {
    expect(() => derived().define(learning({ failure_states: [{ code: "cross_app", status: 409, when: "another app's record" }] }))).toThrow(
      /"cross_app" with status 409, and ERR-03 maps that code to 403/,
    );
    expect(() => derived().define(learning({ failure_states: [{ code: "class_bumped", status: 403, when: "never" }] }))).toThrow(/neither a standard code/);
  });

  it("refuses a derived type outside its domain, twice registered, or with a remover that is no function", () => {
    const remover = async (ids: readonly string[]) => ids.length;
    expect(() => reg().registerDerivedType({ domain: "crm", resource_type: "billing.note", data_class: "internal", remover })).toThrow(/is no <domain>\.<resource> of the domain "crm"/);
    const r = derived();
    expect(() => r.registerDerivedType({ domain: "crm", resource_type: "crm.note", data_class: "internal", remover })).toThrow(/already registered/);
    expect(() =>
      reg().registerDerivedType({ domain: "crm", resource_type: "crm.note", data_class: "internal", remover: "drop" as unknown as typeof remover }),
    ).toThrow(/remover is \(ids, ctx\) => count removed/);
    expect(() => reg().registerDerivedType({ domain: "crm", resource_type: "crm.note", data_class: "secret" as "internal", remover })).toThrow(/one data class/);
  });

  it("lists the derived type and its sources' types on the learning write's row of the snapshot alone", () => {
    const r = derived();
    r.define(descriptor({ name: "read_firm", audit_action: "crm.read_firm", side_effects: ["read"], surfaces: ["job"], rest: undefined, idempotency: undefined, concurrency: undefined, reversal: undefined } as unknown as Partial<Capability>));
    r.define(descriptor({ name: "read_vault", audit_action: "crm.read_vault", resource_type: "crm.vault", data_class: "restricted", required_scope: "crm:vault.read", side_effects: ["read"], surfaces: ["job"], rest: undefined, idempotency: undefined, concurrency: undefined, reversal: undefined } as unknown as Partial<Capability>));
    r.define(learning());
    const rows = r.serialize();
    expect(rows.find((row) => row.name === "learn_note")?.derived).toEqual({
      resource_type: "crm.note",
      data_class: "internal",
      // The restricted vault is above the derived type's class, so it is no source of it.
      source_types: ["crm.firm", "crm.note"],
    });
    expect(rows.find((row) => row.name === "read_firm")).not.toHaveProperty("derived");
  });
});
