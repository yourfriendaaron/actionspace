/**
 * A capability's surfaces follow its declared facts (`CAP-15`, `MCP-15`):
 * every row of the derivation, each refusal `define()` makes over it, the
 * recorded override, and what the snapshot, the matrix and `tools/list` show.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import {
  CONFIRMATIONS,
  LEARNING_FAILURE_STATES,
  Registry,
  SURFACES,
  SURFACE_FACTS,
  contradictedSurfaces,
  createInvoker,
  defaultRateLimit,
  defaultSurfaces,
  deriveSurfaces,
} from "../src/index.js";
import type { Capability, Surface } from "../src/index.js";
import { annotationsFor, mountMcp, visibleTo } from "../src/surfaces/mcp.js";
import { descriptor, silentLogger, testContext, testPorts } from "./helpers.js";

/** A registry where the fixture's resource type is a derived type, so a learning write may name it (`DATA-25`). */
const reg = () => {
  const r = new Registry();
  r.registerDerivedType({ domain: "crm", resource_type: "crm.firm", data_class: "internal", remover: async (ids) => ids.length });
  return r;
};

/** What a learning write declares beside its side effects (`DATA-25`). */
const LEARNING_FIELDS: Partial<Capability> = { failure_states: [...LEARNING_FAILURE_STATES], resource_id: () => "frm_01" };

/** The helper's descriptor with no `surfaces` list, so the facts decide. */
function bare(overrides: Partial<Capability> = {}): Capability {
  const learns = overrides.side_effects?.includes("learning") === true;
  const cap = descriptor(learns ? { ...LEARNING_FIELDS, ...overrides } : overrides) as unknown as Record<string, unknown>;
  if (!("surfaces" in overrides)) delete cap["surfaces"];
  return cap as unknown as Capability;
}

/** The same, with no route bound. */
function unbound(overrides: Partial<Capability> = {}): Capability {
  const cap = bare(overrides);
  delete (cap as { rest?: unknown }).rest;
  return cap;
}

/** `CAP-25`'s subject: restricted, destructive, no `max_batch`, no reversing capability. */
const UNBOUNDED_RESTRICTED_DESTRUCTIVE: Partial<Capability> = {
  side_effects: ["destructive"],
  data_class: "restricted",
  // A scope no unrestricted capability holds (`JWT-15a`).
  required_scope: "crm:firm.purge",
  reversal: { none: true, reason: "a hard delete" },
  concurrency: { none: true, reason: "fixture" },
};

const offered = (cap: Capability): Surface[] => [...reg().define(cap).surfaces].sort();

function row(cap: Capability): Record<Surface, string> {
  const derived = deriveSurfaces(cap);
  const out = {} as Record<Surface, string>;
  for (const surface of SURFACES) {
    out[surface] = `${derived[surface].offered ? "on" : "off"}:${derived[surface].fact}`;
  }
  return out;
}

describe("the declared facts", () => {
  it("leaves the rate limit and the MCP annotations to the effects they already read", () => {
    expect(defaultRateLimit(["read", "inference"])).toEqual(defaultRateLimit(["read"]));
    expect(defaultRateLimit(["write", "learning"])).toEqual(defaultRateLimit(["write"]));
    expect(annotationsFor(["read", "inference"])).toEqual(annotationsFor(["read"]));
    expect(annotationsFor(["write", "learning"])).toEqual(annotationsFor(["write"]));
  });
});

describe("deriveSurfaces: no confirmation", () => {
  it("offers mcp, job, cli, and rest when bound; ui waits to be named (CAP-15)", () => {
    expect(row(bare())).toEqual({
      rest: "on:rest_binding",
      mcp: "on:default",
      ui: "off:unnamed",
      job: "on:default",
      cli: "on:default",
    });
    expect(offered(bare())).toEqual(["cli", "job", "mcp", "rest"]);
  });

  it("is the same with confirmed_by none stated", () => {
    expect(row(bare({ confirmed_by: "none" }))).toEqual(row(bare()));
    expect(offered(bare({ confirmed_by: "none" }))).toEqual(["cli", "job", "mcp", "rest"]);
  });

  it("withholds rest where no route is bound (CAP-13)", () => {
    expect(row(unbound()).rest).toBe("off:no_rest_binding");
    expect(offered(unbound())).toEqual(["cli", "job", "mcp"]);
  });

  it.each(["inference", "learning"] as const)("withholds mcp from a capability declaring %s, keeping rest (MCP-15)", (effect) => {
    const cap = bare({ side_effects: ["write", effect] });
    expect(row(cap)).toEqual({
      rest: "on:rest_binding",
      mcp: `off:${effect}`,
      ui: "off:unnamed",
      job: "on:default",
      cli: "on:default",
    });
    expect(offered(cap)).toEqual(["cli", "job", "rest"]);
  });

  it("names inference where both are declared", () => {
    expect(row(bare({ side_effects: ["write", "learning", "inference"] })).mcp).toBe("off:inference");
  });

  it("keeps an unbounded restricted destructive capability off mcp, and names CAP-25 first", () => {
    expect(row(bare(UNBOUNDED_RESTRICTED_DESTRUCTIVE)).mcp).toBe("off:cap_25");
    expect(offered(bare(UNBOUNDED_RESTRICTED_DESTRUCTIVE))).toEqual(["cli", "job", "rest"]);
    const both = bare({ ...UNBOUNDED_RESTRICTED_DESTRUCTIVE, side_effects: ["destructive", "inference"] });
    expect(row(both).mcp).toBe("off:cap_25");
  });

  it("offers mcp once CAP-25's bound is declared", () => {
    const bounded = bare({ ...UNBOUNDED_RESTRICTED_DESTRUCTIVE, reversal: { capability: "restore_firm" } });
    expect(row(bounded).mcp).toBe("on:default");
  });
});

describe("deriveSurfaces: confirmed_by app", () => {
  it("offers the app surfaces only: ui, and rest when bound (CAP-15)", () => {
    const cap = bare({ confirmed_by: "app" });
    expect(row(cap)).toEqual({
      rest: "on:rest_binding",
      mcp: "off:confirmed_by_app",
      ui: "on:confirmed_by_app",
      job: "off:confirmed_by_app",
      cli: "off:confirmed_by_app",
    });
    expect(offered(cap)).toEqual(["rest", "ui"]);
  });

  it("refuses ui where no route is bound: the UI adapter serves it at its rest binding (CAP-13)", () => {
    const cap = unbound({ confirmed_by: "app" });
    expect(row(cap).rest).toBe("off:no_rest_binding");
    expect(() => reg().define(cap)).toThrow(/"ui".*no rest binding.*CAP-13/);
    expect(() => reg().define(unbound({ surfaces: ["ui", "mcp"] }))).toThrow(/CAP-13/);
    // A binding serves ui where rest itself is not offered.
    expect(offered(bare({ confirmed_by: "app", surfaces: ["ui"] }))).toEqual(["ui"]);
  });

  it("is unmoved by inference or learning, which the app surfaces share", () => {
    const cap = bare({ confirmed_by: "app", side_effects: ["write", "inference", "learning"] });
    expect(row(cap)).toEqual(row(bare({ confirmed_by: "app" })));
    expect(offered(cap)).toEqual(["rest", "ui"]);
  });
});

describe("deriveSurfaces: confirmed_by host", () => {
  it("offers mcp alone, bound route or not (MCP-15)", () => {
    const cap = bare({ confirmed_by: "host" });
    expect(row(cap)).toEqual({
      rest: "off:confirmed_by_host",
      mcp: "on:confirmed_by_host",
      ui: "off:confirmed_by_host",
      job: "off:confirmed_by_host",
      cli: "off:confirmed_by_host",
    });
    expect(offered(cap)).toEqual(["mcp"]);
    expect(offered(unbound({ confirmed_by: "host" }))).toEqual(["mcp"]);
  });

  it("still yields mcp to CAP-25", () => {
    expect(row(bare({ ...UNBOUNDED_RESTRICTED_DESTRUCTIVE, confirmed_by: "host" })).mcp).toBe("off:cap_25");
  });
});

describe("defaultSurfaces", () => {
  it("is the offered half of the derivation, for every combination of facts", () => {
    for (const confirmed_by of [undefined, ...CONFIRMATIONS]) {
      for (const extra of [[], ["inference"], ["learning"]] as const) {
        for (const make of [bare, unbound]) {
          const cap = make({
            side_effects: ["write", ...extra],
            ...(confirmed_by === undefined ? {} : { confirmed_by }),
          });
          const derived = deriveSurfaces(cap);
          expect(defaultSurfaces(cap)).toEqual(SURFACES.filter((s) => derived[s].offered));
        }
      }
    }
  });

  it("gives every surface a fact from the closed set", () => {
    const derived = deriveSurfaces(bare({ confirmed_by: "app" }));
    for (const surface of SURFACES) expect(SURFACE_FACTS).toContain(derived[surface].fact);
  });
});

describe("define: the facts it refuses", () => {
  it("refuses a side effect outside the closed set, so a mistyped fact cannot leave a capability on mcp (CAP-08)", () => {
    expect(() => reg().define(bare({ side_effects: ["write", "inferrence" as never] }))).toThrow(
      /side_effects names "inferrence", which is not one of .*CAP-08/,
    );
  });

  it("refuses learning with no writing effect beside it, which would read as a read (CAP-08)", () => {
    expect(() => reg().define(bare({ side_effects: ["learning"] }))).toThrow(
      /side_effects "learning" stores .* also declares "write" \(CAP-08\)/,
    );
    expect(() => reg().define(bare({ side_effects: ["read", "learning"] }))).toThrow(/CAP-08/);
    expect(offered(bare({ side_effects: ["write", "learning"] }))).not.toContain("mcp");
  });

  it("refuses a confirmed_by outside the closed set (CAP-15)", () => {
    expect(() => reg().define(bare({ confirmed_by: "user" as never }))).toThrow(
      /confirmed_by "user" is not one of .*CAP-15/,
    );
  });

  it.each(["inference", "learning"] as const)(
    "refuses confirmed_by host beside %s, which leaves the host surface nothing (MCP-15)",
    (effect) => {
      const facts: Partial<Capability> = { confirmed_by: "host", side_effects: ["write", effect] };
      expect(() => reg().define(bare(facts))).toThrow(new RegExp(`"${effect}".*MCP-15, CAP-15`));
      // A reason does not rescue it: the two facts contradict each other, not a list.
      expect(() =>
        reg().define(bare({ ...facts, surfaces: ["mcp"], surfaces_reason: "the host drafts it" })),
      ).toThrow(/MCP-15, CAP-15/);
    },
  );

  it("refuses facts that derive no surface: confirmed_by host on CAP-25's subject", () => {
    expect(() =>
      reg().define(bare({ ...UNBOUNDED_RESTRICTED_DESTRUCTIVE, confirmed_by: "host" })),
    ).toThrow(/leave no surface.*CAP-25, CAP-15/);
  });

  it("accepts the same facts once the descriptor names an operator surface", () => {
    const cap = bare({ ...UNBOUNDED_RESTRICTED_DESTRUCTIVE, confirmed_by: "host", surfaces: ["job"] });
    expect(offered(cap)).toEqual(["job"]);
  });

  it("keeps CAP-25's refusal of mcp named on an unbounded restricted destructive capability", () => {
    expect(() =>
      reg().define(bare({ ...UNBOUNDED_RESTRICTED_DESTRUCTIVE, surfaces: ["mcp", "rest"] })),
    ).toThrow(/CAP-25, CAP-15/);
  });
});

describe("define: an explicit list against the facts", () => {
  const withheldMcp: [string, Partial<Capability>, RegExp][] = [
    [
      "inference",
      { side_effects: ["write", "inference"], surfaces: ["mcp", "rest"] },
      /surfaces names "mcp", which side_effects "inference" withholds.*CAP-15, MCP-15/,
    ],
    [
      "learning",
      { side_effects: ["write", "learning"], surfaces: ["mcp", "rest"] },
      /surfaces names "mcp", which side_effects "learning" withholds.*CAP-15, MCP-15/,
    ],
    [
      "confirmed_by app",
      { confirmed_by: "app", surfaces: ["ui", "rest", "mcp"] },
      /surfaces names "mcp", which confirmed_by "app" withholds.*CAP-15, MCP-15/,
    ],
  ];

  it.each(withheldMcp)("refuses mcp beside %s, with a surfaces_reason or without", (_label, facts, message) => {
    expect(() => reg().define(bare(facts))).toThrow(message);
    expect(() => reg().define(bare({ ...facts, surfaces_reason: "the host supplies the text" }))).toThrow(
      message,
    );
  });

  const overrides: [string, Partial<Capability>, RegExp][] = [
    [
      "ui",
      { confirmed_by: "host", surfaces: ["mcp", "ui"] },
      /surfaces names "ui" \(withheld by confirmed_by "host"\).*CAP-15, MCP-15/,
    ],
    [
      "rest",
      { confirmed_by: "host", surfaces: ["mcp", "rest"] },
      /surfaces names "rest" \(withheld by confirmed_by "host"\).*CAP-15, MCP-15/,
    ],
  ];

  it.each(overrides)("refuses %s beside confirmed_by host without a reason", (_label, facts, message) => {
    expect(() => reg().define(bare(facts))).toThrow(message);
  });

  it.each(overrides)("accepts %s beside confirmed_by host with surfaces_reason recorded", (_label, facts) => {
    const reason = "the interface previews the call the host approves";
    const cap = reg().define(bare({ ...facts, surfaces_reason: reason }));
    expect([...cap.surfaces].sort()).toEqual([...(facts.surfaces ?? [])].sort());
    expect(cap.surfaces_reason).toBe(reason);
  });

  it("names every contradicted surface in one refusal", () => {
    expect(() =>
      reg().define(bare({ confirmed_by: "host", surfaces: ["mcp", "ui", "rest"] })),
    ).toThrow(/"ui" \(withheld by confirmed_by "host"\), "rest" \(withheld by confirmed_by "host"\)/);
  });

  it("never counts job or cli as a contradiction", () => {
    expect(offered(bare({ confirmed_by: "app", surfaces: ["ui", "rest", "job", "cli"] }))).toEqual([
      "cli",
      "job",
      "rest",
      "ui",
    ]);
    expect(offered(bare({ confirmed_by: "host", surfaces: ["mcp", "job", "cli"] }))).toEqual([
      "cli",
      "job",
      "mcp",
    ]);
    expect(contradictedSurfaces(bare({ confirmed_by: "app" }), ["job", "cli"])).toEqual([]);
  });

  it("treats a surface left out as a narrowing, and ui named as a declaration", () => {
    expect(offered(bare({ surfaces: ["rest"] }))).toEqual(["rest"]);
    expect(offered(bare({ surfaces: ["ui", "rest", "mcp"] }))).toEqual(["mcp", "rest", "ui"]);
    expect(offered(bare({ side_effects: ["write", "inference"], surfaces: ["ui", "rest"] }))).toEqual([
      "rest",
      "ui",
    ]);
    expect(offered(bare({ confirmed_by: "app", surfaces: ["ui"] }))).toEqual(["ui"]);
  });

  it("refuses an empty or blank surfaces_reason (CAP-15)", () => {
    for (const surfaces_reason of ["", "   ", 7 as unknown as string]) {
      expect(() =>
        reg().define(
          bare({ confirmed_by: "host", surfaces: ["mcp", "rest"], surfaces_reason }),
        ),
      ).toThrow(/surfaces_reason is a filled string.*CAP-15/);
    }
  });

  it("refuses surfaces_reason with no surfaces list (CAP-15)", () => {
    expect(() =>
      reg().define(bare({ side_effects: ["write", "inference"], surfaces_reason: "kept for later" })),
    ).toThrow(/surfaces_reason is declared without a surfaces list.*CAP-15/);
  });

  it("refuses surfaces_reason beside a list that contradicts nothing, so it cannot go stale (CAP-15)", () => {
    expect(() =>
      reg().define(bare({ surfaces: ["ui", "rest", "mcp"], surfaces_reason: "the interface needs it" })),
    ).toThrow(/surfaces names neither "ui" nor "rest" under confirmed_by "host".*CAP-15/);
    // Dropping the fact that the reason excused makes the reason the defect.
    expect(() =>
      reg().define(bare({ surfaces: ["mcp", "rest"], surfaces_reason: "the interface previews it" })),
    ).toThrow(/goes stale.*CAP-15/);
  });
});

describe("registry: the facts in the snapshot", () => {
  it("writes confirmed_by and surfaces_reason, null where absent (CAP-14)", () => {
    const r = reg();
    r.define(bare());
    r.define(bare({ name: "send_reply", confirmed_by: "app", rest: { method: "POST", path: "/v1/replies" } }));
    r.define(
      bare({
        name: "archive_message",
        confirmed_by: "host",
        surfaces: ["mcp", "rest"],
        surfaces_reason: "the interface previews the same call",
        rest: { method: "POST", path: "/v1/archive" },
      }),
    );
    const byName = new Map(r.serialize().map((c) => [c.name, c]));
    expect(byName.get("create_firm")).toMatchObject({ confirmed_by: null, surfaces_reason: null });
    expect(byName.get("send_reply")).toMatchObject({
      confirmed_by: "app",
      surfaces_reason: null,
      surfaces: ["rest", "ui"],
    });
    expect(byName.get("archive_message")).toMatchObject({
      confirmed_by: "host",
      surfaces_reason: "the interface previews the same call",
      surfaces: ["mcp", "rest"],
    });
    for (const entry of r.serialize()) {
      expect(Object.keys(entry)).toEqual(expect.arrayContaining(["confirmed_by", "surfaces_reason"]));
    }
  });
});

describe("registry: the surface matrix", () => {
  const cells = (r: Registry, name: string): Record<Surface, string> => {
    const found = r.surfaceMatrix().find((m) => m.capability === name);
    if (found === undefined) throw new Error(`no matrix row for ${name}`);
    const out = {} as Record<Surface, string>;
    for (const surface of SURFACES) {
      out[surface] = `${found[surface].offered ? "on" : "off"}:${found[surface].fact}`;
    }
    return out;
  };

  it("has one row per capability, sorted by name, with a cell per surface", () => {
    const r = reg();
    r.define(bare({ name: "update_firm", rest: { method: "PATCH", path: "/v1/firms/x" } }));
    r.define(bare());
    const matrix = r.surfaceMatrix();
    expect(matrix.map((m) => m.capability)).toEqual(["create_firm", "update_firm"]);
    for (const m of matrix) expect(Object.keys(m).sort()).toEqual(["capability", ...SURFACES].sort());
  });

  it("reports the derivation's fact where the facts decided", () => {
    const r = reg();
    r.define(bare({ side_effects: ["write", "inference"] }));
    r.define(bare({ name: "send_reply", confirmed_by: "app", rest: { method: "POST", path: "/v1/replies" } }));
    r.define(unbound({ name: "archive_message", confirmed_by: "host" }));
    r.define(
      unbound({ name: "save_voice", side_effects: ["write", "learning"] }),
    );
    r.define(
      bare({
        ...UNBOUNDED_RESTRICTED_DESTRUCTIVE,
        name: "purge_firm",
        rest: { method: "DELETE", path: "/v1/firms/purge" },
      }),
    );
    expect(cells(r, "create_firm")).toEqual({
      rest: "on:rest_binding",
      mcp: "off:inference",
      ui: "off:unnamed",
      job: "on:default",
      cli: "on:default",
    });
    expect(cells(r, "send_reply")).toEqual({
      rest: "on:rest_binding",
      mcp: "off:confirmed_by_app",
      ui: "on:confirmed_by_app",
      job: "off:confirmed_by_app",
      cli: "off:confirmed_by_app",
    });
    expect(cells(r, "archive_message")).toEqual({
      rest: "off:confirmed_by_host",
      mcp: "on:confirmed_by_host",
      ui: "off:confirmed_by_host",
      job: "off:confirmed_by_host",
      cli: "off:confirmed_by_host",
    });
    expect(cells(r, "save_voice")).toMatchObject({ rest: "off:no_rest_binding", mcp: "off:learning" });
    expect(cells(r, "purge_firm").mcp).toBe("off:cap_25");
  });

  it("reports declared where an explicit list narrows, or adds a surface no fact withholds", () => {
    const r = reg();
    // ui added, job and cli left out.
    r.define(bare({ surfaces: ["ui", "rest", "mcp"] }));
    // job added under confirmed_by app; rest left out.
    r.define(
      bare({
        name: "send_reply",
        confirmed_by: "app",
        surfaces: ["ui", "job"],
        rest: { method: "POST", path: "/v1/replies" },
      }),
    );
    expect(cells(r, "create_firm")).toEqual({
      rest: "on:rest_binding",
      mcp: "on:default",
      ui: "on:declared",
      job: "off:declared",
      cli: "off:declared",
    });
    expect(cells(r, "send_reply")).toEqual({
      rest: "off:declared",
      mcp: "off:confirmed_by_app",
      ui: "on:confirmed_by_app",
      job: "on:declared",
      cli: "off:confirmed_by_app",
    });
  });

  it("reports surfaces_reason where a list overrides a fact", () => {
    const r = reg();
    r.define(
      bare({
        name: "archive_message",
        confirmed_by: "host",
        surfaces: ["mcp", "ui", "rest"],
        surfaces_reason: "the interface previews the same call",
        rest: { method: "POST", path: "/v1/archive" },
      }),
    );
    expect(cells(r, "archive_message")).toEqual({
      rest: "on:surfaces_reason",
      mcp: "on:confirmed_by_host",
      ui: "on:surfaces_reason",
      job: "off:confirmed_by_host",
      cli: "off:confirmed_by_host",
    });
  });

  it("agrees with the resolved surfaces on every cell", () => {
    const r = reg();
    r.define(bare({ side_effects: ["write", "learning"], surfaces: ["ui", "rest"] }));
    r.define(unbound({ name: "archive_message", confirmed_by: "host" }));
    for (const m of r.surfaceMatrix()) {
      const resolved = r.get(m.capability)?.surfaces ?? [];
      for (const surface of SURFACES) expect(m[surface].offered).toBe(resolved.includes(surface));
    }
  });
});

describe("mcp: the host surface omits what the facts withhold (MCP-15)", () => {
  function hostRegistry(): Registry {
    const r = reg();
    r.define(bare());
    r.define(
      bare({
        name: "draft_reply",
        side_effects: ["write", "inference"],
        rest: { method: "POST", path: "/v1/drafts" },
      }),
    );
    r.define(
      bare({
        name: "save_voice",
        side_effects: ["write", "learning"],
        rest: { method: "POST", path: "/v1/voice" },
      }),
    );
    r.define(bare({ name: "send_reply", confirmed_by: "app", rest: { method: "POST", path: "/v1/replies" } }));
    r.define(unbound({ name: "archive_message", confirmed_by: "host" }));
    return r;
  }

  it("filters them out of visibleTo for a caller holding the scope", () => {
    const names = visibleTo(hostRegistry(), testContext()).map((c) => c.name).sort();
    expect(names).toEqual(["archive_message", "create_firm"]);
  });

  it("publishes none of them in tools/list", async () => {
    type Handler = (request: unknown) => Promise<unknown>;
    const handlers = new Map<unknown, Handler>();
    const low = {
      registerCapabilities: () => {},
      setRequestHandler: (schema: unknown, handler: unknown) => {
        handlers.set(schema, handler as Handler);
      },
    };
    mountMcp({ server: low } as unknown as McpServer, {
      logger: silentLogger,
      app: "crm",
      registry: hostRegistry(),
      invoke: createInvoker(testPorts().ports),
      ctx: testContext(),
      typeBaseUri: "https://acme.com/errors",
      newCorrelationId: () => "cor_1",
      newRequestId: () => "req_1",
    });
    const list = handlers.get(ListToolsRequestSchema);
    if (list === undefined) throw new Error("tools/list handler not registered");
    const { tools } = (await list({})) as { tools: { name: string }[] };
    expect(tools.map((t) => t.name).sort()).toEqual(["crm_archive_message", "crm_create_firm"]);
  });
});
