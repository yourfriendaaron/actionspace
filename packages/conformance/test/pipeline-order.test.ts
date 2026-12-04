/**
 * Joins `contracts/capability.md` "The pipeline" to the invoker: parses the
 * ordered step list from the contract, drives the reference invoker through
 * recording ports, and holds the observed order to the parsed one.
 *
 * The runtime is imported by relative path because this pack must not depend on
 * `@yourfriendaaron/capability`; only the test reads it, and nothing reaches `dist`.
 *
 * Evidence is behavioural (a port call, a schema run, the handler), never a
 * source search. Step 1 happens in the surface's verifier before `invoke`, so
 * its evidence is an absence, declared in `PRECONDITION_STEPS`. Step 8 is the
 * surface's step, recorded by this test as the caller.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  checkPipelineOrder,
  parsePipelineSteps,
  parsePlatformSplit,
} from "../src/index.js";
import type { ObservedStep } from "../src/index.js";
import { EFFECT_RESULT_TAG, Registry, createInvoker, wrapExternal } from "../../capability/src/index.js";
import type {
  AuthzContext,
  CapabilityRuntimePorts,
  InvocationMeta,
  QualifiedResourceType,
  UnitOfWork,
} from "../../capability/src/index.js";
import { buildAuthzContext } from "../../capability/src/testing.js";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

const CONTRACT = readFileSync(join(REPO, "contracts", "capability.md"), "utf8");

/** Tripwire so a parse that silently finds fewer steps cannot read as a clean order. */
const EXPECTED_STEPS = 11;

/** The steps whose evidence is an absence. */
const PRECONDITION_STEPS: readonly string[] = ["1"];

const RESOURCE: QualifiedResourceType = "crm.firm";

const APP = "crm";

/** A build stamp, never a release name (`AUD-06` 6c). */
const BUILD_STAMP =
  "9f2c8d1a4b7e0c3f6a9d2b5e8c1f4a7d0b3e6c92.4b8e12c0d3f9.7a1de99c04b2";

interface Recording {
  trace: ObservedStep[];
  ports: CapabilityRuntimePorts;
}

/**
 * A port set that records the step each collaborator belongs to. Every port is
 * wired: a write missing handles, outbox or idempotency is refused (`DATA-05`,
 * `AUD-10`, `CAP-23`), which would test the refusal path instead.
 * `budget.record` accounts spend in a `finally` and is no contract step, so it
 * is unlabelled. `effects.stage` runs inside the unit (5); `send`/`record` run
 * after commit (7b, `DATA-14`).
 */
function recordingPorts(): Recording {
  const trace: ObservedStep[] = [];
  const at = (step: string, event: string): void => {
    trace.push({ step, event });
  };
  let ids = 0;
  const ports: CapabilityRuntimePorts = {
    app: APP,
    build_stamp: BUILD_STAMP,
    relations: {
      isRelated: async () => {
        at("2", "relations.isRelated");
        return true;
      },
    },
    freeze: {
      isFrozen: async () => {
        at("3", "freeze.isFrozen");
        return false;
      },
    },
    limiter: {
      take: async () => {
        at("3", "limiter.take");
        return { allowed: true };
      },
    },
    budget: {
      hasRoom: async ({ key }) => {
        at("3", "principal_wide" in key ? "budget.hasRoom (principal)" : "budget.hasRoom");
        return true;
      },
      ownerRoom: async () => {
        at("3", "budget.ownerRoom");
        return true;
      },
      record: async () => {
        // Unlabelled: not a pipeline step.
      },
    },
    idempotency: {
      claim: async () => {
        at("4a", "idempotency.claim");
        return { status: "claimed", claim_token: "tok" };
      },
      complete: async () => {
        at("7", "idempotency.complete");
      },
      release: async () => {
        at("7", "idempotency.release");
      },
    },
    handles: {
      begin: async ({ domain, read_only }) => {
        at("5", "handles.begin");
        const unit: UnitOfWork = {
          domain,
          read_only,
          handle: { uow: `uow_${String(++ids)}` },
          commit: async () => {
            at("7", "unit.commit");
          },
          rollback: async () => {
            at("7", "unit.rollback");
          },
        };
        return unit;
      },
    },
    visibilitySession: {
      begin: async () => {
        at("5", "visibilitySession.begin");
      },
    },
    outbox: {
      stage: async () => {
        at("7", "outbox.stage");
      },
    },
    effects: {
      stage: async () => {
        at("5", "effects.stage");
      },
      send: async () => {
        at("7b", "effects.send");
        return { receipt: "rcpt_01" };
      },
      record: async () => {
        at("7b", "effects.record");
      },
      // Only a same-key replay reads an intent (`CAP-35`); this trace never replays.
      read: async () => {
        at("4a", "effects.read");
        return undefined;
      },
    },
    audit: {
      emit: async () => {
        at("7", "audit.emit");
      },
    },
    logger: {
      internal: () => {
        // Not a step.
      },
    },
    // A port, read on each call that asks it (`CAP-18`).
    principal_spend_cap: () => ({ currency: "USD", per_principal_per_day: 20 }),
    now: () => new Date("2026-05-08T18:54:00.123Z"),
    newId: () => `aud_${String(++ids).padStart(3, "0")}`,
  };
  return { trace, ports };
}

/**
 * A descriptor that reaches every observable step in one invocation. The schema
 * refinements run during `safeParse`, so they record the two parse steps.
 */
function capabilityFor(trace: ObservedStep[]) {
  const at = (step: string, event: string): void => {
    trace.push({ step, event });
  };
  let outputParses = 0;
  return new Registry().define({
    name: "create_firm",
    title: "Create a firm",
    summary: "Create a new firm record.",
    required_scope: "crm:firm.create",
    side_effects: ["write", "external"],
    audit_action: "crm.create_firm",
    data_class: "internal",
    resource_type: RESOURCE,
    resource_id_path: "firm_id",
    visibility: { resource: "firm", relation: ["owner", "member"], id: "firm_id" },
    rate_limit: { per_principal: "30/minute" },
    spend_cap: { currency: "USD", per_principal_per_day: 5 },
    concurrency: { none: true, reason: "the fixture writes one row and reads no prior version" },
    reversal: { none: true, reason: "no capability in this fixture undoes it" },
    idempotency: "key",
    surfaces: ["rest", "mcp", "ui", "cli"],
    rest: { method: "POST", path: "/v1/firms", success: 201 },
    failure_states: [],
    input: z.strictObject({
      firm_id: z.string().min(1).max(200).refine(() => {
        at("4", "the input schema parsed");
        return true;
      }),
    }),
    output: z.object({
      firm: z.object({
        id: z.string().refine(() => {
          // Parsed at step 6, then again on `respond`'s answer at 7c (`CAP-35`).
          at(outputParses++ % 2 === 0 ? "6" : "7c", "the output schema parsed");
          return true;
        }),
      }),
      receipt: z.string().optional(),
    }),
    effect_results: {
      stripe: z.object({ receipt: z.string() }).refine(() => {
        at("7c", "the effect result parsed");
        return true;
      }),
    },
    respond: (output, results) => {
      at("7c", "respond ran");
      const stripe = results["stripe"];
      if (stripe === undefined) return output;
      // The capability wraps the vendor text it returns (`SEC-08a`).
      const { receipt } = stripe.result as { receipt: string };
      return { ...output, receipt: wrapExternal(EFFECT_RESULT_TAG, receipt, { vocabulary: [EFFECT_RESULT_TAG], attrs: { provider: "stripe" } }) };
    },
    handler: async (input, ctx) => {
      at("5", "the handler ran");
      // Staged in the unit, performed after commit: makes step 7b observable (`DATA-14`).
      await ctx.dispatch({
        provider: "stripe",
        target: "pi_0099",
        idempotency_key: `firm_${input.firm_id}`,
      });
      return { firm: { id: input.firm_id } };
    },
  });
}

function context(scopes: readonly string[]): AuthzContext {
  return buildAuthzContext({
    principal: { sub: "usr_alice", type: "user", email: "alice@acme.com" },
    acting_for: { sub: "usr_alice", type: "user" },
    roles: ["crm.user"],
    scopes,
    claims: "fresh",
    token: {
      jti: "tok_real_01",
      iss: "https://os.acme.com",
      aud: "https://crm.acme.com",
      exp: 4102444800,
    },
  });
}

const META: InvocationMeta = {
  correlation_id: "cor_01",
  request_id: "req_01",
  surface: "rest",
  idempotency_key: "idem_01",
};

/** One successful invocation, and everything the pipeline touched doing it. */
async function observeOneInvocation(): Promise<ObservedStep[]> {
  const { trace, ports } = recordingPorts();
  const cap = capabilityFor(trace);
  const out = await createInvoker(ports)(
    cap,
    { firm_id: "frm_01" },
    context(["crm:firm.create"]),
    META,
  );
  expect(out).toEqual({ firm: { id: "frm_01" }, receipt: '<effect_result source="external" provider="stripe">\nrcpt_01\n</effect_result>' });
  trace.push({ step: "8", event: "the surface received the parsed output" });
  return trace;
}

describe("contracts/capability.md, the ordered step list", () => {
  it("parses, and finds the number of steps this test was written against", () => {
    const steps = parsePipelineSteps(CONTRACT, { minimum: EXPECTED_STEPS });
    expect(steps).toHaveLength(EXPECTED_STEPS);
    expect(steps.map((s) => s.ordinal)).toEqual([
      "1",
      "2",
      "3",
      "4",
      "4a",
      "5",
      "6",
      "7",
      "7b",
      "7c",
      "8",
    ]);
  });

  it("refuses a list item carrying no bold title, rather than skipping it", () => {
    // A lenient parser would silently drop this step and still report a clean order.
    const reworded = CONTRACT.replace(
      "5. **Execute.** Open one unit of work",
      "5. Execute, opening one unit of work",
    );
    expect(() => parsePipelineSteps(reworded)).toThrow(/opens an ordered-list item/);
  });

  it("refuses a renamed section rather than reporting an empty pipeline", () => {
    expect(() => parsePipelineSteps(CONTRACT.replace("## The pipeline", "## The stages"))).toThrow(
      /no "## The pipeline" heading/,
    );
  });

  it("refuses a section with no numbered steps at all", () => {
    const gutted = CONTRACT.replace(/^\d+[a-z]?\. \*\*/gm, "- **");
    expect(() => parsePipelineSteps(gutted)).toThrow(/no numbered steps/);
  });

  it("refuses a step that skips an ordinal", () => {
    const gapped = CONTRACT.replace("6. **Validate output.**", "9. **Validate output.**");
    expect(() => parsePipelineSteps(gapped)).toThrow(/does not follow/);
  });

  it("refuses fewer steps than the caller declared a floor for", () => {
    expect(() => parsePipelineSteps(CONTRACT, { minimum: EXPECTED_STEPS + 1 })).toThrow(
      /declared a floor/,
    );
  });
});

describe("contracts/capability.md, who writes each step", () => {
  it("accounts for every step exactly once", () => {
    const split = parsePlatformSplit(CONTRACT);
    const parsed = parsePipelineSteps(CONTRACT);
    expect([...split.platform, split.author].sort()).toEqual(
      parsed.map((s) => s.ordinal).sort(),
    );
  });

  it("names step 5 as the one an app author writes, and the trace agrees", async () => {
    // The handler is the only thing the test supplies, so its step is the author's.
    const split = parsePlatformSplit(CONTRACT);
    const trace = await observeOneInvocation();
    const handlerStep = trace.find((e) => e.event === "the handler ran")?.step;
    expect(handlerStep).toBe(split.author);
    expect(split.platform).not.toContain(handlerStep);
  });

  it("refuses a sentence that leaves a step with nobody named as writing it", () => {
    const dropped = CONTRACT.replace(
      "Steps 1, 2, 3, 4, 4a, 6, 7, 7b, 7c, and 8 are written once",
      "Steps 1, 2, 3, 4, 6, 7, 7b, 7c, and 8 are written once",
    );
    expect(() => parsePlatformSplit(dropped)).toThrow(/nobody named as writing them/);
  });

  it("refuses a reworded sentence rather than reading it as absent", () => {
    const reworded = CONTRACT.replace("are written once, in", "are implemented in");
    expect(() => parsePlatformSplit(reworded)).toThrow(/absent or reworded/);
  });
});

describe("the invoker runs the contract's steps in the contract's order", () => {
  it("records evidence for every step the contract states", async () => {
    const parsed = parsePipelineSteps(CONTRACT, { minimum: EXPECTED_STEPS });
    const trace = await observeOneInvocation();
    const covered = new Set(trace.map((e) => e.step));
    const uncovered = parsed
      .map((s) => s.ordinal)
      .filter((o) => !covered.has(o) && !PRECONDITION_STEPS.includes(o));
    expect(uncovered).toEqual([]);
  });

  it("declares as a precondition only a contract step the trace cannot reach", async () => {
    // Each precondition is a real contract step with no evidence; the length
    // stops a second unobservable step arriving unnoticed.
    const parsed = parsePipelineSteps(CONTRACT, { minimum: EXPECTED_STEPS });
    const covered = new Set((await observeOneInvocation()).map((e) => e.step));
    for (const ordinal of PRECONDITION_STEPS) {
      expect(parsed.map((s) => s.ordinal)).toContain(ordinal);
      expect(covered.has(ordinal)).toBe(false);
    }
    expect(PRECONDITION_STEPS).toHaveLength(1);
  });

  it("runs them in order, with nothing belonging to a later step first", async () => {
    const parsed = parsePipelineSteps(CONTRACT, { minimum: EXPECTED_STEPS });
    const trace = await observeOneInvocation();
    const verdict = checkPipelineOrder({
      steps: parsed,
      observed: trace,
      preconditions: PRECONDITION_STEPS,
    });
    expect(verdict.findings.map((f) => f.message)).toEqual([]);
    // The whole sequence, so a failure prints what actually happened.
    expect(verdict.sequence).toEqual([
      "2",
      "3",
      "3",
      "3",
      "3",
      "3",
      "4",
      "4a",
      "5",
      "5",
      "5",
      "5",
      "6",
      "7",
      "7",
      "7",
      "7b",
      "7b",
      "7c",
      "7c",
      "7c",
      "8",
    ]);
  });

  it("performs NOTHING of its own before the authorization decision", async () => {
    // Step 1's evidence is an absence. Also `SEC-09`/`AUTHZ-02`: a caller who
    // fails the scope check reaches no database, limiter, or kernel.
    const { trace, ports } = recordingPorts();
    const cap = capabilityFor(trace);
    await expect(
      createInvoker(ports)(cap, { firm_id: "frm_01" }, context([]), META),
    ).rejects.toMatchObject({ code: "forbidden" });
    // Only the denial row.
    expect(trace.map((e) => e.event)).toEqual(["outbox.stage"]);
  });

  it("holds on a second invocation, where the freeze answer is cached", async () => {
    // The invoker caches the freeze answer; a cache that skipped a whole step
    // would only show on a second call.
    const parsed = parsePipelineSteps(CONTRACT, { minimum: EXPECTED_STEPS });
    const { trace, ports } = recordingPorts();
    const cap = capabilityFor(trace);
    const invoke = createInvoker(ports);
    const ctx = context(["crm:firm.create"]);
    await invoke(cap, { firm_id: "frm_01" }, ctx, META);
    const firstRun = trace.length;
    await invoke(cap, { firm_id: "frm_02" }, ctx, { ...META, idempotency_key: "idem_02" });

    const second = trace.slice(firstRun);
    second.push({ step: "8", event: "the surface received the parsed output" });
    const verdict = checkPipelineOrder({
      steps: parsed,
      observed: second,
      preconditions: PRECONDITION_STEPS,
    });
    expect(verdict.findings.map((f) => f.message)).toEqual([]);
    expect(second.map((e) => e.event)).not.toContain("freeze.isFrozen");
  });
});

describe("checkPipelineOrder itself can fail", () => {
  it("reports an event that ran after a later step's event", () => {
    const parsed = parsePipelineSteps(CONTRACT);
    const verdict = checkPipelineOrder({
      steps: parsed,
      observed: [
        { step: "5", event: "the handler ran" },
        { step: "3", event: "limiter.take" },
      ],
      preconditions: PRECONDITION_STEPS,
    });
    const kinds = verdict.findings.map((f) => f.kind);
    expect(kinds).toContain("out_of_order");
    expect(verdict.findings.find((f) => f.kind === "out_of_order")?.message).toMatch(
      /ran after step 5/,
    );
  });

  it("reports a step the runtime never reached", () => {
    const parsed = parsePipelineSteps(CONTRACT);
    const verdict = checkPipelineOrder({
      steps: parsed,
      observed: [{ step: "2", event: "relations.isRelated" }],
      preconditions: PRECONDITION_STEPS,
    });
    expect(verdict.findings.filter((f) => f.kind === "no_evidence").map((f) => f.step)).toEqual([
      "3",
      "4",
      "4a",
      "5",
      "6",
      "7",
      "7b",
      "7c",
      "8",
    ]);
  });

  it("reports evidence for a step the contract does not have", () => {
    const parsed = parsePipelineSteps(CONTRACT);
    const verdict = checkPipelineOrder({
      steps: parsed,
      observed: [{ step: "9", event: "something new" }],
      preconditions: PRECONDITION_STEPS,
    });
    expect(verdict.findings.map((f) => f.kind)).toContain("unknown_step");
  });

  it("reports a precondition that turns out to have evidence", () => {
    const parsed = parsePipelineSteps(CONTRACT);
    const verdict = checkPipelineOrder({
      steps: parsed,
      observed: [{ step: "1", event: "verifier.verify" }],
      preconditions: PRECONDITION_STEPS,
    });
    expect(verdict.findings.map((f) => f.kind)).toContain("stale_precondition");
  });

  it("reports a precondition naming a step that is not in the list", () => {
    const parsed = parsePipelineSteps(CONTRACT);
    const verdict = checkPipelineOrder({
      steps: parsed,
      observed: [],
      preconditions: ["0"],
    });
    expect(verdict.findings.filter((f) => f.kind === "stale_precondition")).toHaveLength(1);
  });
});
