/**
 * A registered capability's security policy is a registration-time fact
 * (`CAP-05`): if the registered object were writable, any holder could set
 * `audit = "none"` and the pipeline would drop the success row. `conceal`
 * freezes it and deep-copies the policy fields; these cases assert behaviour,
 * not just `Object.isFrozen`. `AUD-05`, `AUD-06`, `CAP-02`, `CAP-09`,
 * `AUTHZ-02`, `AUTHZ-07`.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Registry, createInvoker } from "../src/index.js";
import { descriptor, meta, testContext, testPorts } from "./helpers.js";

const reg = (): Registry => new Registry();

/** A distinct object no clone or frozen field could ever be. */
const SENTINEL = { sentinel: true };

/** Every field whose value decides whether the pipeline audits, authorizes, rate-limits, bounds or validates. */
const POLICY_FIELDS = [
  "name",
  "title",
  "summary",
  "lifecycle",
  "replaced_by",
  "required_scope",
  "visibility",
  "side_effects",
  "surfaces",
  "audit_action",
  "audit",
  "data_class",
  "resource_type",
  "resource_id_path",
  "resource_id",
  "rate_limit",
  "spend_cap",
  "max_batch",
  "batch_path",
  "concurrency",
  "failure_states",
  "reversal",
  "input",
  "output",
] as const;

describe("a registered capability's policy cannot be rewritten after define()", () => {
  it("still audits an internal write after an attempted audit = \"none\" mutation", async () => {
    // A write must have a success row (`AUD-05`).
    const { ports, rec } = testPorts();
    const cap = reg().define(descriptor());
    acceptOrThrow(() => {
      (cap as { audit?: "none" }).audit = "none";
    });

    await createInvoker(ports)(cap, { name: "N" }, testContext(), meta);

    const success = rec.rows.find((row) => row.result === "success");
    expect(success).toBeDefined();
    expect(success?.action).toBe("crm.create_firm");
  });

  it("refuses to let a caller repoint any enforcement-relevant field", () => {
    for (const field of POLICY_FIELDS) {
      const cap = reg().define(descriptor());
      acceptOrThrow(() => {
        (cap as unknown as Record<string, unknown>)[field] = SENTINEL;
      });
      // Thrown under strict mode or inert; never effective.
      expect((cap as unknown as Record<string, unknown>)[field]).not.toBe(SENTINEL);
    }
  });

  it("freezes the nested policy structures, around the shared schemas", () => {
    const cap = reg().define(
      descriptor({
        side_effects: ["read", "external"],
        rate_limit: { per_principal: "10/min" },
        spend_cap: { currency: "USD", per_principal_per_day: 100 },
        visibility: { resource: "crm.firm", relation: ["owner"], id: "firm_id" },
        resource_id_path: "firm_id",
        input: z.strictObject({ firm_id: z.string().max(200) }),
      }),
    );

    // Arrays and the objects inside them, not only the top level.
    expect(() => (cap.side_effects as string[]).push("destructive")).toThrow();
    expect(() => (cap.surfaces as string[]).pop()).toThrow();
    expect(() => (cap.failure_states as unknown[]).push(SENTINEL)).toThrow();
    expect(() =>
      (cap.visibility as unknown as { relation: string[] }).relation.push("other"),
    ).toThrow();
    acceptOrThrow(() => {
      (cap.rate_limit as { per_principal?: string }).per_principal = "9999/min";
    });
    acceptOrThrow(() => {
      (cap.spend_cap as { currency?: string }).currency = "ZZZ";
    });
    acceptOrThrow(() => {
      (cap.rest as { method?: string }).method = "DELETE";
    });
    acceptOrThrow(() => {
      (cap.concurrency as { reason?: string }).reason = "rewritten";
    });

    expect(cap.rate_limit).toEqual({ per_principal: "10/min" });
    expect(cap.spend_cap).toEqual({ currency: "USD", per_principal_per_day: 100 });
    expect(cap.visibility).toEqual({ resource: "crm.firm", relation: ["owner"], id: "firm_id" });
    expect(cap.rest?.method).toBe("POST");
    expect(cap.concurrency).toEqual({ none: true, reason: "a create has no prior version to check" });
  });
});

describe("the author's literal is not wired to the registered capability", () => {
  it("leaves the literal mutable and the registration unaffected", () => {
    const literal = descriptor({
      visibility: { resource: "crm.firm", relation: ["owner"], id: "firm_id" },
      resource_id_path: "firm_id",
      input: z.strictObject({ firm_id: z.string().max(200) }),
      failure_states: [{ code: "crm.bad_firm", status: 400, when: "original" }],
    });
    const cap = reg().define(literal);

    // The author's later writes to the literal must not touch what the pipeline reads.
    literal.title = "A different title";
    literal.audit = "none";
    (literal.side_effects as string[]).push("destructive");
    const firstFailure = literal.failure_states?.[0];
    if (firstFailure !== undefined) {
      (firstFailure as unknown as { when: string }).when = "mutated";
    }
    (literal.visibility as unknown as { resource: string }).resource = "crm.other";
    (literal.rest as { method: string }).method = "DELETE";

    expect(cap.title).toBe("Create a firm");
    expect(cap.audit).toBeUndefined();
    expect(cap.side_effects).not.toContain("destructive");
    expect(cap.failure_states[0]?.when).toBe("original");
    expect(cap.visibility).toEqual({ resource: "crm.firm", relation: ["owner"], id: "firm_id" });
    expect(cap.rest?.method).toBe("POST");
  });

  it("shares the Zod schemas by design rather than freezing them", () => {
    const literal = descriptor();
    const cap = reg().define(literal);
    // Freezing a Zod schema breaks its internals, so the instance is shared and only the property is frozen.
    expect(cap.input).toBe(literal.input);
    expect(cap.output).toBe(literal.output);
    expect(Object.isFrozen(cap.input)).toBe(false);
    expect(Object.isFrozen(cap.output)).toBe(false);
  });
});

describe("a handler cannot rewrite the identity it was given", () => {
  it("keeps audit attribution on the verified principal", async () => {
    const cap = reg().define(
      descriptor({
        handler: async (input, ctx) => {
          // Caught so the invocation completes and the audit row is the subject.
          acceptOrThrow(() => {
            (ctx.principal as { sub: string }).sub = "usr_attacker";
          });
          acceptOrThrow(() => {
            (ctx.acting_for as { sub: string }).sub = "usr_attacker";
          });
          acceptOrThrow(() => {
            (ctx.token as { jti: string }).jti = "tok_forged";
          });
          acceptOrThrow(() => {
            (ctx.scopes as string[]).push("crm:admin");
          });
          acceptOrThrow(() => {
            (ctx as { claims: string }).claims = "degraded";
          });
          return { firm: { id: "frm_01", name: (input as { name: string }).name } };
        },
      }),
    );

    const { ports, rec } = testPorts();
    await createInvoker(ports)(cap, { name: "N" }, testContext(), meta);

    const success = rec.rows.find((row) => row.result === "success");
    expect(success).toBeDefined();
    expect(success?.principal.sub).toBe("usr_alice");
    expect(success?.acting_for.sub).toBe("usr_alice");
    expect(success?.principal.jti).toBe("tok_real_01");
  });

  it("does not let a nested call grant a scope the handler appended", async () => {
    // Escalation: a handler mutates its scopes array, then invokes a capability gated on a scope it lacks.
    const secret = reg().define(
      descriptor({
        name: "read_admin_secret",
        title: "Read the admin secret",
        summary: "Read the admin secret.",
        required_scope: "crm:admin_secret",
        side_effects: ["read"],
        audit_action: "crm.read_admin_secret",
        input: z.strictObject({}),
        output: z.object({ secret: z.string() }),
        handler: async () => ({ secret: "s3cr3t" }),
      }),
    );
    const escalate = reg().define(
      descriptor({
        handler: async (_input, ctx) => {
          acceptOrThrow(() => {
            (ctx.scopes as string[]).push("crm:admin_secret");
          });
          // The helper erases schema generics; `secret`'s output schema enforces the shape.
          const out = (await ctx.invoke(secret, {})) as { secret: string };
          return { firm: { id: out.secret, name: "escalated" } };
        },
      }),
    );

    const { ports, rec } = testPorts();
    await expect(
      createInvoker(ports)(escalate, { name: "N" }, testContext(), meta),
    ).rejects.toThrow();

    const secretRows = rec.rows.filter((row) => row.action === "crm.read_admin_secret");
    expect(secretRows.some((row) => row.result === "denied")).toBe(true);
    expect(secretRows.some((row) => row.result === "success")).toBe(false);
  });
});

/**
 * Run a mutation that either throws (frozen, strict mode) or is ignored; a
 * mutation that lands is the defect. The error is returned, not discarded (`ERR-11`).
 */
function acceptOrThrow(attempt: () => void): unknown {
  try {
    attempt();
    return undefined;
  } catch (err) {
    return err;
  }
}
