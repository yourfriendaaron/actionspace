/**
 * The pipeline's step order, its denials, and the audit envelope it emits.
 * Order is asserted directly: a rate limiter consulted before the scope check
 * denies the right requests while leaking a bucket to an unauthorized caller.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  Indeterminate,
  NotFound,
  Registry,
  canonicalize,
  createInvoker,
  secretShapeIn,
  sha256Hex,
} from "../src/index.js";
import type { AuthzContext } from "../src/index.js";
import { captureLogger } from "../src/testing.js";
import { descriptor, meta, testContext, testPorts } from "./helpers.js";

const CANARY = "canary-7c1e-credential";

const define = (o: Parameters<typeof descriptor>[0] = {}) =>
  new Registry().define(descriptor(o));

describe("the happy path", () => {
  it("returns the validated output and writes one success row", async () => {
    const { ports, rec } = testPorts();
    const out = await createInvoker(ports)(define(), { name: "Northwind" }, testContext(), meta);

    expect(out).toEqual({ firm: { id: "frm_01", name: "Northwind" } });
    expect(rec.rows).toHaveLength(1);
    expect(rec.rows[0]?.result).toBe("success");
  });

  it("emits an envelope carrying every field AUD-06 requires", async () => {
    const { ports, rec } = testPorts();
    await createInvoker(ports)(define(), { name: "Northwind" }, testContext(), meta);
    const row = rec.rows[0];

    expect(row).toMatchObject({
      id: "aud_001",
      ts: "2026-05-08T18:54:00.123Z",
      app: "crm",
      build_stamp: "9f2c8d1a4b7e0c3f6a9d2b5e8c1f4a7d0b3e6c92.4b8e12c0d3f9.7a1de99c04b2",
      action: "crm.create_firm",
      result: "success",
      // `AUD-06` 6b: computed on every invocation.
      surface: "rest",
      principal: { sub: "usr_alice", type: "user", jti: "tok_real_01" },
      acting_for: { sub: "usr_alice", type: "user" },
      resource: { type: "crm.firm" },
      request: { id: "req_01", correlation_id: "cor_01" },
    });
  });

  it("carries the surface the call came through, not a constant (AUD-06b)", async () => {
    // Two adapters must produce two different rows, not a hard-coded "rest".
    const { ports, rec } = testPorts();
    const invoke = createInvoker(ports);
    await invoke(define(), { name: "N" }, testContext(), meta);
    await invoke(define(), { name: "N" }, testContext(), { ...meta, surface: "mcp" });
    expect(rec.rows.map((r) => r.surface)).toEqual(["rest", "mcp"]);
  });

  it("never sets seq or hash, which only the kernel assigns (AUD-13)", async () => {
    const { ports, rec } = testPorts();
    await createInvoker(ports)(define(), { name: "N" }, testContext(), meta);
    expect(rec.rows[0]).not.toHaveProperty("seq");
    expect(rec.rows[0]).not.toHaveProperty("hash");
  });

  it("records the acting principal and the effective one separately", async () => {
    const { ports, rec } = testPorts();
    const delegated: AuthzContext = testContext({
      principal: { sub: "svc_crm", type: "service" },
      acting_for: { sub: "usr_alice", type: "user" },
    });
    await createInvoker(ports)(define(), { name: "N" }, delegated, meta);
    expect(rec.rows[0]?.principal.sub).toBe("svc_crm");
    expect(rec.rows[0]?.acting_for.sub).toBe("usr_alice");
  });

  it("derives resource.id through the descriptor, not the handler", async () => {
    const { ports, rec } = testPorts();
    const cap = define({
      resource_id: ({ output }) => (output as { firm: { id: string } }).firm.id,
    });
    await createInvoker(ports)(cap, { name: "N" }, testContext(), meta);
    expect(rec.rows[0]?.resource).toEqual({ type: "crm.firm", id: "frm_01" });
  });

  it("still writes the row when the resource_id extractor throws (AUD-06, AUD-10)", async () => {
    const { ports, rec } = testPorts();
    const cap = define({
      resource_id: () => {
        throw new Error("the descriptor reached for a field that was not there");
      },
    });

    // The handler has already committed, so a throwing extractor must not cost the caller its result...
    await expect(
      createInvoker(ports)(cap, { name: "N" }, testContext(), meta),
    ).resolves.toMatchObject({ firm: { name: "N" } });

    // ...nor the log its row: `resource.id` is optional under AUD-06, and AUD-10 treats a lost entry as a violation.
    expect(rec.rows).toHaveLength(1);
    expect(rec.rows[0]?.result).toBe("success");
    expect(rec.rows[0]?.resource).toEqual({ type: "crm.firm" });

    expect(rec.logs.map((l) => l.event)).toContain("resource_id_extractor_threw");
  });
});

describe("step 2, authorize", () => {
  it("denies a missing scope with 403 and audits the denial", async () => {
    const { ports, rec } = testPorts();
    const ctx = testContext({ scopes: ["crm:read"] });
    await expect(
      createInvoker(ports)(define(), { name: "N" }, ctx, meta),
    ).rejects.toMatchObject({ code: "forbidden", status: 403 });

    expect(rec.rows[0]).toMatchObject({ result: "denied", denied_reason: "missing_scope" });
  });

  it("gates on scope alone and never reads ctx.roles (AUTHZ-03)", async () => {
    const { ports, rec } = testPorts();
    // No roles, right scope: a role is informational and the scope suffices.
    const ctx = testContext({ roles: [] });
    await expect(
      createInvoker(ports)(define(), { name: "N" }, ctx, meta),
    ).resolves.toMatchObject({ firm: { name: "N" } });
    expect(rec.rows[0]?.result).toBe("success");
  });

  it("does not run the handler on a denial", async () => {
    let ran = false;
    const { ports } = testPorts();
    const cap = define({
      handler: async () => {
        ran = true;
        return { firm: { id: "x", name: "y" } };
      },
    });
    await expect(
      createInvoker(ports)(cap, { name: "N" }, testContext({ scopes: [] }), meta),
    ).rejects.toThrow();
    expect(ran).toBe(false);
  });
});

describe("step 3, admit", () => {
  it("refuses a frozen capability with 423 and audits denied_reason frozen", async () => {
    const { ports, rec } = testPorts({ freeze: { isFrozen: async () => true } });
    await expect(
      createInvoker(ports)(define(), { name: "N" }, testContext(), meta),
    ).rejects.toMatchObject({ code: "locked", status: 423 });
    expect(rec.rows[0]).toMatchObject({ result: "denied", denied_reason: "frozen" });
  });

  it("refuses over the rate limit with 429 and a retry hint", async () => {
    const { ports, rec } = testPorts({
      limiter: { take: async () => ({ allowed: false, retry_after_seconds: 42 }) },
    });
    const cap = define({
      side_effects: ["write", "external"],
      rate_limit: { per_principal: "30/minute" },
    });
    await expect(
      createInvoker(ports)(cap, { name: "N" }, testContext(), meta),
    ).rejects.toMatchObject({ code: "rate_limited", status: 429, retry_after_seconds: 42, own_limit: true });
    expect(rec.rows[0]?.denied_reason).toBe("rate_limited");
  });

  it("keys the limiter bucket on the acting principal, paired with the person under delegation", async () => {
    const seen: string[] = [];
    const { ports } = testPorts({
      limiter: {
        take: async ({ principalSub }) => {
          seen.push(principalSub);
          return { allowed: true };
        },
      },
    });
    const cap = define({
      side_effects: ["write", "external"],
      rate_limit: { per_principal: "30/minute" },
    });
    const forUser = (sub: string) =>
      testContext({
        principal: { sub: "svc_agent", type: "service" },
        acting_for: { sub, type: "user" },
      });
    const invoke = createInvoker(ports);
    await invoke(cap, { name: "N" }, forUser("usr_alice"), meta);
    await invoke(cap, { name: "N" }, forUser("usr_bob"), meta);
    await invoke(cap, { name: "N" }, testContext(), meta);

    // One client acting for two people spends two buckets, neither the person's own (CAP-17).
    expect(seen).toEqual(["svc_agent|usr_alice", "svc_agent|usr_bob", "usr_alice"]);
  });

  it("does not consult the limiter for an opt-out that carries its reason", async () => {
    let called = false;
    const { ports } = testPorts({
      limiter: {
        take: async () => {
          called = true;
          return { allowed: true };
        },
      },
    });
    const cap = define({
      side_effects: ["read", "external"],
      rate_limit: { none: true, reason: "bounded by the queue depth", reattest_by: "2027-01-01" },
    });
    await createInvoker(ports)(cap, { name: "N" }, testContext(), meta);
    expect(called).toBe(false);
  });

  it("refuses an exhausted budget as spend_cap_reached until the UTC day resets, audited rate_limited", async () => {
    const { ports, rec } = testPorts({
      budget: { hasRoom: async () => false, record: async () => {} },
    });
    const cap = define({
      side_effects: ["read", "external"],
      rate_limit: { per_principal: "30/minute" },
      spend_cap: { currency: "USD", per_principal_per_day: 5 },
    });
    // The fixture clock is 18:54:00.123Z, so the reset is 5h 5m 59.877s away.
    await expect(
      createInvoker(ports)(cap, { name: "N" }, testContext(), meta),
    ).rejects.toMatchObject({ code: "spend_cap_reached", status: 429, retry_after_seconds: 18_360 });
    expect(rec.rows[0]?.denied_reason).toBe("rate_limited");
  });
});

describe("step 4, validate input", () => {
  it("returns EVERY issue, not the first (ERR-04)", async () => {
    const { ports } = testPorts();
    const cap = define({
      input: z.strictObject({ name: z.string().min(1).max(200), country: z.string().length(2) }),
    });
    const err = await createInvoker(ports)(cap, { name: "", country: "USA" }, testContext(), meta)
      .then(() => null)
      .catch((e: unknown) => e as { code: string; issues: Array<{ path: string }> });

    expect(err?.code).toBe("invalid_input");
    expect(err?.issues.map((i) => i.path).sort()).toEqual(["country", "name"]);
  });

  it("omits the offending value, which could carry a secret", async () => {
    const { ports } = testPorts();
    const cap = define({ input: z.strictObject({ name: z.string().min(50).max(200) }) });
    const err = await createInvoker(ports)(cap, { name: "hunter2" }, testContext(), meta)
      .then(() => null)
      .catch((e: unknown) => e as { issues: unknown[] });
    expect(JSON.stringify(err?.issues)).not.toContain("hunter2");
  });
});

describe("step 5 and 6, execute and validate output", () => {
  it("audits a handler throw with the mapped code and rethrows it", async () => {
    const { ports, rec } = testPorts();
    const cap = define({
      handler: async () => {
        throw new (await import("../src/index.js")).Conflict("firm_exists", "frm_01");
      },
    });
    await expect(
      createInvoker(ports)(cap, { name: "N" }, testContext(), meta),
    ).rejects.toMatchObject({ code: "conflict", status: 409 });
    expect(rec.rows[0]).toMatchObject({ result: "error", error_code: "conflict" });
  });

  it("turns an output schema violation into a 500 and never leaks the issues", async () => {
    const log = captureLogger();
    const { ports, rec } = testPorts({ logger: log });
    const cap = define({
      handler: async () => ({ firm: { id: 7, name: "wrong type" } }) as never,
    });
    const err = await createInvoker(ports)(cap, { name: CANARY }, testContext(), meta)
      .then(() => null)
      .catch((e: unknown) => e as { code: string; detail: string });

    expect(err?.code).toBe("internal_error");
    expect(err?.detail).not.toContain("expected");
    expect(log.lines[0]?.event).toBe("output_schema_violation");
    log.expectEvent("output_schema_violation");
    expect(JSON.stringify(log.lines)).not.toContain(CANARY);
    expect(rec.rows[0]).toMatchObject({ result: "error", error_code: "internal_error" });
  });

  it("records an outcome nobody observed as indeterminate, not as an error", async () => {
    // `AUD-17`: a sent-but-unanswered provider call may have taken effect, so it is not `error`.
    const { ports, rec } = testPorts();
    const cap = define({
      handler: async () => {
        throw new Indeterminate({ provider: "stripe", idempotency_key: "inv_01:capture:3" });
      },
    });
    await expect(
      createInvoker(ports)(cap, { name: "N" }, testContext(), meta),
    ).rejects.toMatchObject({ code: "indeterminate", status: 504 });

    expect(rec.rows[0]?.result).toBe("indeterminate");
    expect(rec.rows[0]?.result).not.toBe("error");
    // `AUD-08`: reconciliation needs to know whom to ask.
    expect(rec.rows[0]).toMatchObject({
      error_code: "indeterminate",
      external: { provider: "stripe", idempotency_key: "inv_01:capture:3" },
    });
  });

  it("leaves external off a row that is an ordinary failure", async () => {
    const { ports, rec } = testPorts();
    const cap = define({
      handler: async () => {
        throw new NotFound("firm", "frm_01");
      },
    });
    await expect(
      createInvoker(ports)(cap, { name: "N" }, testContext(), meta),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(rec.rows[0]?.result).toBe("error");
    expect(rec.rows[0]).not.toHaveProperty("external");
  });
});

describe("step 7, audit", () => {
  it('suppresses only the SUCCESS row under audit "none"', async () => {
    const { ports, rec } = testPorts();
    const cap = define({
      side_effects: ["read"],
      data_class: "internal",
      audit: "none",
    });
    await createInvoker(ports)(cap, { name: "N" }, testContext(), meta);
    expect(rec.rows).toHaveLength(0);
  });

  it('still audits a DENIAL under audit "none", because an attack is a burst of them', async () => {
    const { ports, rec } = testPorts();
    const cap = define({
      side_effects: ["read"],
      data_class: "internal",
      audit: "none",
    });
    await expect(
      createInvoker(ports)(cap, { name: "N" }, testContext({ scopes: [] }), meta),
    ).rejects.toThrow();
    expect(rec.rows).toHaveLength(1);
    expect(rec.rows[0]?.result).toBe("denied");
  });

  it("fails closed when the audit emitter rejects on the no-outbox path (AUD-10)", async () => {
    // No outbox: the row posts synchronously (`AUD-10` fallback). A read, because a write with no outbox is refused.
    const { ports } = testPorts({
      outbox: undefined,
      audit: {
        emit: async () => {
          throw new Error("kernel audit endpoint unreachable");
        },
      },
    });
    await expect(
      createInvoker(ports)(define({ side_effects: ["read"] }), { name: "N" }, testContext(), meta),
    ).rejects.toThrow(/unreachable/);
  });

  it("reuses the caller's correlation id on every row", async () => {
    const { ports, rec } = testPorts();
    await createInvoker(ports)(define(), { name: "N" }, testContext(), {
      ...meta,
      correlation_id: "cor_threaded",
    });
    expect(rec.rows[0]?.request.correlation_id).toBe("cor_threaded");
  });
});

describe("CAP-18, spend accounting", () => {
  const spending = () =>
    define({
      side_effects: ["read", "external"],
      rate_limit: { per_principal: "30/minute" },
      spend_cap: { currency: "USD", per_principal_per_day: 5 },
      handler: async (_input: unknown, ctx: unknown) => {
        (ctx as { reportSpend: (s: { currency: string; amount: number }) => void })
          .reportSpend({ currency: "USD", amount: 0.4 });
        return { firm: { id: "frm_01", name: "N" } };
      },
    });

  it("records the reported amount after the call returns", async () => {
    const { ports, rec } = testPorts();
    await createInvoker(ports)(spending(), { name: "N" }, testContext(), meta);
    expect(rec.spend).toEqual([
      { capability: "create_firm", principalSub: "usr_alice", bucket: "usr_alice", owner: { budget_subject: "usr_alice", workload: "chat" }, spend: { currency: "USD", amount: 0.4 } },
    ]);
  });

  it("records spend even when the handler then throws, because a failed call still cost money", async () => {
    const { ports, rec } = testPorts();
    const cap = define({
      side_effects: ["read", "external"],
      rate_limit: { per_principal: "30/minute" },
      spend_cap: { currency: "USD", per_principal_per_day: 5 },
      handler: async (_input: unknown, ctx: unknown) => {
        (ctx as { reportSpend: (s: { currency: string; amount: number }) => void })
          .reportSpend({ currency: "USD", amount: 0.4 });
        throw new Error("provider timed out after billing");
      },
    });
    await expect(
      createInvoker(ports)(cap, { name: "N" }, testContext(), meta),
    ).rejects.toThrow(/timed out/);
    expect(rec.spend).toHaveLength(1);
  });

  it("never touches the ledger for a capability with no spend_cap", async () => {
    const { ports, rec } = testPorts();
    await createInvoker(ports)(define(), { name: "N" }, testContext(), meta);
    expect(rec.spend).toHaveLength(0);
  });
});

/** A clock a test can move; the freeze cache reads `ports.now`. */
function clock(startMs = Date.parse("2026-05-08T18:54:00.123Z")) {
  let t = startMs;
  return {
    now: () => new Date(t),
    advance: (seconds: number) => {
      t += seconds * 1000;
    },
  };
}

const unreachable = { isFrozen: async () => Promise.reject(new Error("kernel unreachable")) };

/** Destructive, so it carries the rate limit `CAP-17` makes mandatory. */
const destructive = (o: Parameters<typeof descriptor>[0] = {}) =>
  define({
    name: "delete_firm",
    audit_action: "crm.delete_firm",
    side_effects: ["destructive"],
    rate_limit: { per_principal: "5/minute" },
    ...o,
  });

describe("step 3, the freeze and the bound on its cache", () => {
  /**
   * `AUTHZ-08`'s carve-out: `<=` on the time to live, `>` on the staleness
   * bound. These cases sit ON each boundary, the only place the comparison is visible.
   */
  it("serves the cache AT the time to live, and re-reads one second past it", async () => {
    const c = clock();
    let reads = 0;
    const { ports } = testPorts({
      now: c.now,
      freeze: {
        isFrozen: async () => {
          reads += 1;
          return false;
        },
      },
    });
    const invoke = createInvoker(ports);

    await invoke(define(), { name: "N" }, testContext(), meta);
    expect(reads).toBe(1);

    // Exactly the bound: `<=` keeps this inside the cache.
    c.advance(5);
    await invoke(define(), { name: "N" }, testContext(), meta);
    expect(reads).toBe(1);

    c.advance(1);
    await invoke(define(), { name: "N" }, testContext(), meta);
    expect(reads).toBe(2);
  });

  it("serves a destructive call AT the staleness bound, and refuses past it", async () => {
    const c = clock();
    let reads = 0;
    const { ports } = testPorts({
      now: c.now,
      freeze: {
        isFrozen: async () => {
          reads += 1;
          if (reads === 1) return false;
          throw new Error("kernel unreachable");
        },
      },
    });
    const invoke = createInvoker(ports);

    await invoke(destructive(), { name: "N" }, testContext(), meta);

    // Exactly 60 seconds old with every refresh failed: `> 60` serves it.
    c.advance(60);
    await expect(
      invoke(destructive(), { name: "N" }, testContext(), meta),
    ).resolves.toBeTruthy();

    c.advance(1);
    await expect(
      invoke(destructive(), { name: "N" }, testContext(), meta),
    ).rejects.toMatchObject({ code: "service_unavailable", status: 503 });
  });

  it("keeps refusing a cached freeze while the store is unreachable", async () => {
    const c = clock();
    let reads = 0;
    const { ports, rec } = testPorts({
      now: c.now,
      freeze: {
        isFrozen: async () => {
          reads += 1;
          if (reads === 1) return true;
          throw new Error("kernel unreachable");
        },
      },
    });
    const invoke = createInvoker(ports);

    await expect(
      invoke(define(), { name: "N" }, testContext(), meta),
    ).rejects.toMatchObject({ code: "locked" });

    // Past the time to live, the refresh fails: fail closed on the kill switch.
    c.advance(6);
    await expect(
      invoke(define(), { name: "N" }, testContext(), meta),
    ).rejects.toMatchObject({ code: "locked" });
    expect(rec.logs.map((l) => l.event)).toContain("freeze_read_failed");
  });

  it("serves an ordinary capability when the store was never reachable", async () => {
    const { ports, rec } = testPorts({ freeze: unreachable });

    // Still allowed: an unreachable kill switch must not be an outage (`AUTHZ-08` carve-out).
    await expect(
      createInvoker(ports)(define(), { name: "N" }, testContext(), meta),
    ).resolves.toMatchObject({ firm: { name: "N" } });
    expect(rec.logs.map((l) => l.event)).toContain("freeze_read_failed");
    expect(rec.rows[0]?.result).toBe("success");
  });

  it.each([
    ["a destructive capability", () => destructive()],
    ["a restricted read", () => define({ side_effects: ["read"], data_class: "restricted" })],
  ])("fails CLOSED above the bound for %s", async (_name, cap) => {
    const { ports, rec } = testPorts({ freeze: unreachable });

    await expect(
      createInvoker(ports)(cap(), { name: "N" }, testContext(), meta),
    ).rejects.toMatchObject({ code: "service_unavailable", status: 503 });

    // `AUD-08`: the row names which carve-out trigger fired.
    expect(rec.rows[0]).toMatchObject({
      result: "denied",
      denied_reason: "freeze_unreadable",
    });
    // Never `frozen`: no switch was thrown (`AUD-08`).
    expect(rec.rows[0]?.denied_reason).not.toBe("frozen");
    expect(rec.logs.map((l) => l.event)).toContain("freeze_state_stale");
  });

  it("consults NO admission collaborator when the scope check fails", async () => {
    const touched: string[] = [];
    const { ports } = testPorts({
      freeze: {
        isFrozen: async () => {
          touched.push("freeze");
          return false;
        },
      },
      limiter: {
        take: async () => {
          touched.push("limit");
          return { allowed: true };
        },
      },
      budget: {
        hasRoom: async () => {
          touched.push("budget");
          return true;
        },
        record: async () => {},
      },
      principal_spend_cap: { currency: "USD", per_principal_per_day: 20 },
    });
    const cap = destructive({
      side_effects: ["write", "destructive", "external"],
      spend_cap: { currency: "USD", per_principal_per_day: 5 },
    });

    await expect(
      createInvoker(ports)(cap, { name: "N" }, testContext({ scopes: [] }), meta),
    ).rejects.toMatchObject({ code: "forbidden" });

    // Step 3 is after step 2: an unauthorized caller touches no bucket, budget, or kernel.
    expect(touched).toEqual([]);
  });
});

/**
 * `AUTHZ-08`'s carve-out, second trigger: a degraded context. The check is
 * fail-closed (`!== "fresh"`), so a context with no answer at all is degraded.
 */
describe("step 3, a degraded context", () => {
  // `AuthzFields.claims` is required, so a context that says nothing takes a cast; the frozen one cannot lose a field.
  const silent = (): ReturnType<typeof testContext> => {
    const { claims: _claims, ...unbranded } = testContext();
    return unbranded as unknown as ReturnType<typeof testContext>;
  };
  // `=== "degraded"` and `!== "fresh"` agree on every typed value; only an untyped value separates them.
  const notFresh: [string, () => ReturnType<typeof testContext>][] = [
    ["claims that could not be re-resolved", () => testContext({ claims: "degraded" })],
    ["a context that says nothing about its claims", silent],
    ["a context carrying a value the type does not admit", () => testContext({ claims: "unknown" as never })],
  ];

  it.each(notFresh)("FAILS CLOSED for a destructive capability on %s", async (_name, ctx) => {
    const { ports, rec } = testPorts();

    await expect(
      createInvoker(ports)(destructive(), { name: "N" }, ctx(), meta),
    ).rejects.toMatchObject({ code: "service_unavailable", status: 503 });

    // The other trigger of the same carve-out; the row separates the two (`AUD-08`).
    expect(rec.rows[0]).toMatchObject({
      result: "denied",
      denied_reason: "claims_degraded",
    });
    expect(rec.logs.map((l) => l.event)).toContain("claims_degraded");
  });

  // Only the irreversible operation is refused; stopping everything would be an outage (`AUTHZ-03`, `IDN-09`).
  it.each(notFresh.slice(0, 2))("still serves an ordinary write on %s", async (_name, ctx) => {
    const { ports } = testPorts();

    await expect(
      createInvoker(ports)(define(), { name: "N" }, ctx(), meta),
    ).resolves.toMatchObject({ firm: { name: "N" } });
  });

  it("serves a read on a degraded context too, and pays nothing to decide", async () => {
    const { ports, rec } = testPorts();

    await expect(
      createInvoker(ports)(
        define({ side_effects: ["read"] }),
        { name: "N" },
        testContext({ claims: "degraded" }),
        meta,
      ),
    ).resolves.toMatchObject({ firm: { name: "N" } });
    // The read produced no refusal and no log line about the claims.
    expect(rec.rows[0]?.result).toBe("success");
    expect(rec.logs.map((l) => l.event)).not.toContain("claims_degraded");
  });
});

describe("step 3, the batch bound (CAP-25)", () => {
  const batched = (max: number, o: Parameters<typeof descriptor>[0] = {}) =>
    define({
      name: "archive_firms",
      audit_action: "crm.archive_firms",
      max_batch: max,
      batch_path: "ids",
      input: z.strictObject({ ids: z.array(z.string().max(200)) }),
      output: z.object({ archived: z.number() }),
      handler: async (input: unknown) => ({ archived: (input as { ids: string[] }).ids.length }),
      ...o,
    });

  it("refuses a batch over the bound with 429 and audits rate_limited", async () => {
    const { ports, rec } = testPorts();
    await expect(
      createInvoker(ports)(batched(2), { ids: ["a", "b", "c"] }, testContext(), meta),
    ).rejects.toMatchObject({ code: "rate_limited", status: 429, own_limit: false });
    expect(rec.rows[0]).toMatchObject({ result: "denied", denied_reason: "rate_limited" });
  });

  it("allows a batch exactly at the bound", async () => {
    const { ports } = testPorts();
    await expect(
      createInvoker(ports)(batched(3), { ids: ["a", "b", "c"] }, testContext(), meta),
    ).resolves.toEqual({ archived: 3 });
  });

  it("follows a dotted batch_path to a nested collection", async () => {
    const { ports } = testPorts();
    const cap = define({
      name: "archive_firms",
      audit_action: "crm.archive_firms",
      max_batch: 2,
      batch_path: "page.ids",
      input: z.strictObject({ page: z.strictObject({ ids: z.array(z.string().max(200)) }) }),
      output: z.object({ ok: z.boolean() }),
      handler: async () => ({ ok: true }),
    });
    await expect(
      createInvoker(ports)(cap, { page: { ids: ["a", "b", "c"] } }, testContext(), meta),
    ).rejects.toMatchObject({ code: "rate_limited" });
  });

  it("does not apply the bound to an unrelated collection", async () => {
    const { ports } = testPorts();
    const cap = define({
      name: "archive_firms",
      audit_action: "crm.archive_firms",
      max_batch: 2,
      batch_path: "ids",
      input: z.strictObject({ ids: z.array(z.string().max(200)), notify: z.array(z.string().max(200)).max(10) }),
      output: z.object({ archived: z.number() }),
      handler: async (input: unknown) => ({ archived: (input as { ids: string[] }).ids.length }),
    });
    await expect(
      createInvoker(ports)(
        cap,
        { ids: ["a"], notify: ["one", "two", "three"] },
        testContext(),
        meta,
      ),
    ).resolves.toEqual({ archived: 1 });
  });

  it("bounds nothing when the descriptor declares no batch", async () => {
    const { ports } = testPorts();
    const cap = define({
      name: "archive_firms",
      audit_action: "crm.archive_firms",
      input: z.strictObject({ ids: z.array(z.string().max(200)).max(10) }),
      output: z.object({ archived: z.number() }),
      handler: async (input: unknown) => ({ archived: (input as { ids: string[] }).ids.length }),
    });
    await expect(
      createInvoker(ports)(cap, { ids: ["a", "b", "c", "d"] }, testContext(), meta),
    ).resolves.toEqual({ archived: 4 });
  });

  it("is checked AFTER the rate limit, which an oversized batch still spends", async () => {
    let taken = false;
    const { ports } = testPorts({
      limiter: {
        take: async () => {
          taken = true;
          return { allowed: true };
        },
      },
    });
    const cap = batched(1, {
      side_effects: ["write", "external"],
      rate_limit: { per_principal: "30/minute" },
    });
    await expect(
      createInvoker(ports)(cap, { ids: ["a", "b"] }, testContext(), meta),
    ).rejects.toMatchObject({ code: "rate_limited" });
    expect(taken).toBe(true);
  });
});

describe("step 3, the principal-wide spend ceiling (CAP-18)", () => {
  const spender = () =>
    define({
      side_effects: ["read", "external"],
      rate_limit: { per_principal: "30/minute" },
      spend_cap: { currency: "USD", per_principal_per_day: 5 },
    });

  it("refuses on the aggregate though the capability's own window has room", async () => {
    const asked: string[] = [];
    const { ports, rec } = testPorts({
      principal_spend_cap: { currency: "USD", per_principal_per_day: 20 },
      budget: {
        hasRoom: async ({ key }) => {
          asked.push("capability" in key ? "capability" : "principal_wide");
          return "capability" in key;
        },
        record: async () => {},
      },
    });

    await expect(
      createInvoker(ports)(spender(), { name: "N" }, testContext(), meta),
    ).rejects.toMatchObject({ code: "spend_cap_reached", retry_after_seconds: 18_360 });

    // The capability's own key is asked first.
    expect(asked).toEqual(["capability", "principal_wide"]);
    expect(rec.rows[0]?.denied_reason).toBe("rate_limited");
  });

  it("asks the aggregate of nothing that cannot spend", async () => {
    const asked: string[] = [];
    const { ports } = testPorts({
      principal_spend_cap: { currency: "USD", per_principal_per_day: 20 },
      budget: {
        hasRoom: async ({ key }) => {
          asked.push("capability" in key ? "capability" : "principal_wide");
          return true;
        },
        record: async () => {},
      },
    });
    await createInvoker(ports)(define(), { name: "N" }, testContext(), meta);
    expect(asked).toEqual([]);
  });

  it("asks it not at all where the app set no ceiling", async () => {
    const asked: string[] = [];
    const { ports } = testPorts({
      budget: {
        hasRoom: async ({ key }) => {
          asked.push("capability" in key ? "capability" : "principal_wide");
          return true;
        },
        record: async () => {},
      },
    });
    await createInvoker(ports)(spender(), { name: "N" }, testContext(), meta);
    expect(asked).toEqual(["capability"]);
  });
});

describe("CAP-26, the resource id a denial can carry", () => {
  const pathed = (o: Parameters<typeof descriptor>[0] = {}) =>
    define({
      resource_id_path: "firm_id",
      input: z.strictObject({ firm_id: z.string().max(200) }),
      output: z.object({ ok: z.boolean() }),
      handler: async () => ({ ok: true }),
      ...o,
    });

  it("puts the subject on the DENIAL row, which no output can reach", async () => {
    const { ports, rec } = testPorts();
    await expect(
      createInvoker(ports)(pathed(), { firm_id: "frm_7" }, testContext({ scopes: [] }), meta),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(rec.rows[0]?.resource).toEqual({ type: "crm.firm", id: "frm_7" });
  });

  it("records a caller's overlong id on the DENIAL row as its marked digest, never cut (AUD-06)", async () => {
    const { ports, rec } = testPorts();
    const long = "f".repeat(100_000);
    await expect(
      createInvoker(ports)(pathed(), { firm_id: long }, testContext({ scopes: [] }), meta),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(rec.rows[0]?.resource.id).toBe(`hashed:sha256:${createHash("sha256").update(long).digest("hex")}`);
  });

  it("puts it on the ERROR row too", async () => {
    const { ports, rec } = testPorts();
    const cap = pathed({
      handler: async () => Promise.reject(new Error("the domain said no")),
    });
    await expect(
      createInvoker(ports)(cap, { firm_id: "frm_7" }, testContext(), meta),
    ).rejects.toThrow(/said no/);
    expect(rec.rows[0]).toMatchObject({
      result: "error",
      resource: { type: "crm.firm", id: "frm_7" },
    });
  });

  // Assembled at run time so the secret scan never sees a literal one in this file.
  const secretShapedId = (): string => ["postgres", "://app_user", ":not-real", "@db.internal/crm"].join("");

  it("records a secret-shaped id on a DENIAL row as its shape, never the value (AUD-09)", async () => {
    const { ports, rec } = testPorts();
    await expect(
      createInvoker(ports)(pathed(), { firm_id: secretShapedId() }, testContext({ scopes: [] }), meta),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(rec.rows[0]).toMatchObject({
      result: "denied",
      resource: { type: "crm.firm", id: "redacted:url_password" },
    });
    expect(secretShapeIn(JSON.stringify(rec.rows[0]))).toBeUndefined();
  });

  it("records it as its shape on an INPUT ERROR row too", async () => {
    const { ports, rec } = testPorts();
    await expect(
      createInvoker(ports)(pathed(), { firm_id: secretShapedId(), stray: 1 }, testContext(), meta),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(rec.rows[0]).toMatchObject({
      result: "error",
      resource: { type: "crm.firm", id: "redacted:url_password" },
    });
    expect(secretShapeIn(JSON.stringify(rec.rows[0]))).toBeUndefined();
  });

  it("records a secret-shaped output-derived id as its shape", async () => {
    const { ports, rec } = testPorts();
    const cap = pathed({ resource_id: () => secretShapedId() });
    await createInvoker(ports)(cap, { firm_id: "frm_7" }, testContext(), meta);
    expect(rec.rows[0]?.resource).toEqual({ type: "crm.firm", id: "redacted:url_password" });
  });

  it("lets the output-derived id win on success, which is what a create needs", async () => {
    const { ports, rec } = testPorts();
    const cap = pathed({ resource_id: () => "frm_from_output" });
    await createInvoker(ports)(cap, { firm_id: "frm_7" }, testContext(), meta);
    expect(rec.rows[0]?.resource).toEqual({ type: "crm.firm", id: "frm_from_output" });
  });

  it("carries no id rather than losing the row when the path is not there", async () => {
    const { ports, rec } = testPorts();
    await expect(
      createInvoker(ports)(pathed(), {}, testContext({ scopes: [] }), meta),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(rec.rows).toHaveLength(1);
    expect(rec.rows[0]?.resource).toEqual({ type: "crm.firm" });
  });

  it("reads OWN properties only, so nothing inherited reaches an envelope", async () => {
    const { ports, rec } = testPorts();
    // On the prototype, not the object: a wrong id in an audit envelope reads as fact.
    const inherited = Object.create({ firm_id: "frm_from_prototype" }) as Record<string, unknown>;

    await expect(
      createInvoker(ports)(pathed(), inherited, testContext({ scopes: [] }), meta),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(rec.rows[0]?.resource).toEqual({ type: "crm.firm" });
  });

  it("does not throw on a raw input that is not an object at all", async () => {
    const { ports, rec } = testPorts();

    // The extractor runs before step 4 on raw input and must not throw (`AUD-10`).
    for (const raw of ["frm_7", null, undefined, 7]) {
      await expect(
        createInvoker(ports)(pathed(), raw, testContext(), meta),
      ).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(rec.rows).toHaveLength(4);
    expect(rec.rows.map((r) => r.resource)).toEqual(
      Array.from({ length: 4 }, () => ({ type: "crm.firm" })),
    );
  });

  it("carries no id when the path holds a value that is not a string", async () => {
    const { ports, rec } = testPorts();

    // A wrong-TYPE value is dropped: the kernel's `AuditRowSchema` types
    // `resource.id` as a string, and passing a number would refuse the whole row (`AUD-10`).
    for (const wrong of [7, true, null, { id: "frm_7" }, ["frm_7"]]) {
      await expect(
        createInvoker(ports)(pathed(), { firm_id: wrong }, testContext({ scopes: [] }), meta),
      ).rejects.toMatchObject({ code: "forbidden" });
    }
    expect(rec.rows).toHaveLength(5);
    expect(rec.rows.map((r) => r.resource)).toEqual(
      Array.from({ length: 5 }, () => ({ type: "crm.firm" })),
    );
  });
});

/**
 * `AUD-16`: the state digest is stamped only on the success path of a
 * committed change.
 */
describe("step 7, the AUD-16 state digest", () => {
  const hash = (value: unknown) => sha256Hex(canonicalize(value));
  const firm = (output: unknown) => (output as { firm: { id: string; name: string } }).firm;

  it("fills before and after on a success row, and carries no value", async () => {
    const { ports, rec } = testPorts();
    const cap = define({
      audit_state: {
        fields: ["name"],
        before: () => ({
          record: { name: "Northwind Capital" },
          version: "2026-05-08T00:00:00.000Z",
        }),
        after: ({ output }) => ({
          record: firm(output),
          version: "2026-05-09T00:00:00.000Z",
        }),
      },
    });
    await createInvoker(ports)(cap, { name: "Northwind Holdings" }, testContext(), meta);

    const row = rec.rows[0];
    expect(row?.result).toBe("success");
    expect(row?.before).toEqual({
      fields: { name: await hash("Northwind Capital") },
      version: "2026-05-08T00:00:00.000Z",
    });
    expect(row?.after).toEqual({
      fields: { name: await hash("Northwind Holdings") },
      version: "2026-05-09T00:00:00.000Z",
    });
    // `AUD-16`: the envelope carries hashes, not values.
    const serialized = JSON.stringify(row);
    expect(serialized).not.toContain("Northwind Capital");
    expect(serialized).not.toContain("Northwind Holdings");
  });

  it("reads the before side before the handler changes the record", async () => {
    const { ports, rec } = testPorts();
    const state = { name: "prior" };
    let seenByReader = "";
    const cap = define({
      handler: async (input: unknown) => {
        state.name = "changed";
        return { firm: { id: "frm_01", name: (input as { name: string }).name } };
      },
      audit_state: {
        fields: ["name"],
        before: () => {
          seenByReader = state.name;
          return { record: { name: state.name } };
        },
        after: () => ({ record: { name: state.name } }),
      },
    });
    await createInvoker(ports)(cap, { name: "N" }, testContext(), meta);
    expect(seenByReader).toBe("prior");
    expect(rec.rows[0]?.before?.fields.name).toBe(await hash("prior"));
    expect(rec.rows[0]?.after?.fields.name).toBe(await hash("changed"));
  });

  it("populates only the side the descriptor declares", async () => {
    const { ports, rec } = testPorts();
    const cap = define({
      audit_state: { fields: ["name"], after: ({ output }) => ({ record: firm(output) }) },
    });
    await createInvoker(ports)(cap, { name: "N" }, testContext(), meta);
    expect(rec.rows[0]).toHaveProperty("after");
    expect(rec.rows[0]).not.toHaveProperty("before");
  });

  it("carries no digest on a denial", async () => {
    const { ports, rec } = testPorts();
    const cap = define({
      audit_state: { fields: ["name"], after: ({ output }) => ({ record: firm(output) }) },
    });
    await expect(
      createInvoker(ports)(cap, { name: "N" }, testContext({ scopes: [] }), meta),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(rec.rows[0]?.result).toBe("denied");
    expect(rec.rows[0]).not.toHaveProperty("before");
    expect(rec.rows[0]).not.toHaveProperty("after");
  });

  it("carries no digest on an error", async () => {
    const { ports, rec } = testPorts();
    const cap = define({
      handler: async () => {
        throw new NotFound("firm", "frm_01");
      },
      audit_state: {
        fields: ["name"],
        before: () => ({ record: { name: "prior" } }),
        after: ({ output }) => ({ record: firm(output) }),
      },
    });
    await expect(
      createInvoker(ports)(cap, { name: "N" }, testContext(), meta),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(rec.rows[0]?.result).toBe("error");
    expect(rec.rows[0]).not.toHaveProperty("before");
    expect(rec.rows[0]).not.toHaveProperty("after");
  });

  it("omits a side whose reader throws, without losing the row", async () => {
    const { ports, rec } = testPorts();
    const cap = define({
      audit_state: {
        fields: ["name"],
        before: () => {
          throw new Error("the reader reached for a row that was not there");
        },
        after: ({ output }) => ({ record: firm(output) }),
      },
    });
    await expect(
      createInvoker(ports)(cap, { name: "N" }, testContext(), meta),
    ).resolves.toMatchObject({ firm: { name: "N" } });
    expect(rec.rows[0]?.result).toBe("success");
    expect(rec.rows[0]).not.toHaveProperty("before");
    expect(rec.rows[0]).toHaveProperty("after");
    expect(rec.logs).toContainEqual(
      expect.objectContaining({
        event: "audit_state_side_failed",
        fields: expect.objectContaining({ side: "before", error_name: "Error", error_message: "the reader reached for a row that was not there" }),
      }),
    );
  });

  it("omits a side whose declared field is missing from the record", async () => {
    const { ports, rec } = testPorts();
    const cap = define({
      audit_state: { fields: ["name"], after: () => ({ record: { other: "x" } }) },
    });
    await createInvoker(ports)(cap, { name: "N" }, testContext(), meta);
    expect(rec.rows[0]?.result).toBe("success");
    expect(rec.rows[0]).not.toHaveProperty("after");
    expect(rec.logs.map((l) => l.event)).toContain("audit_state_digest_failed");
  });

  it("writes no digest on an idempotent replay, which made no change", async () => {
    const { ports, rec } = testPorts();
    let runs = 0;
    const cap = define({
      handler: async (input: unknown) => {
        runs += 1;
        return { firm: { id: "frm_01", name: (input as { name: string }).name } };
      },
      audit_state: { fields: ["name"], after: ({ output }) => ({ record: firm(output) }) },
    });
    const invoke = createInvoker(ports);
    const keyed = { ...meta, idempotency_key: "k1" };
    await invoke(cap, { name: "N" }, testContext(), keyed);
    await invoke(cap, { name: "N" }, testContext(), keyed);
    expect(runs).toBe(1);
    expect(rec.rows.map((r) => r.result)).toEqual(["success", "success"]);
    expect(rec.rows[0]).toHaveProperty("after");
    expect(rec.rows[1]).not.toHaveProperty("before");
    expect(rec.rows[1]).not.toHaveProperty("after");
  });
});

/**
 * `CAP-15`: the pipeline admits a surface-origin call only on a surface the
 * capability offers, so a hand-written adapter inherits the gate. A nested
 * call keeps its parent's surface and is admitted by the parent.
 */
describe("CAP-15, a surface reaches only what it offers", () => {
  const readOnly = (o: Parameters<typeof descriptor>[0]) => {
    const cap = descriptor({ side_effects: ["read"], rest: { method: "POST", path: "/v1/firms/read" }, ...o });
    delete (cap as { idempotency?: unknown }).idempotency;
    return cap;
  };

  it("refuses a surface-origin call on a surface the capability does not offer, before any row", async () => {
    const registry = new Registry();
    let ran = false;
    const cap = registry.define(
      readOnly({
        surfaces: ["rest", "ui"],
        handler: async () => {
          ran = true;
          return { firm: { id: "frm_01", name: "N" } };
        },
      }),
    );
    const log = captureLogger();
    const { ports, rec } = testPorts({ logger: log });
    await expect(
      createInvoker(ports)(cap, { name: "N" }, testContext(), { ...meta, surface: "mcp" }),
    ).rejects.toMatchObject({ code: "not_found", status: 404 });
    log.expectEvent("surface_not_offered");
    expect(ran).toBe(false);
    expect(rec.rows).toEqual([]);

    await expect(
      createInvoker(ports)(cap, { name: "N" }, testContext(), { ...meta, surface: "ui" }),
    ).resolves.toMatchObject({ firm: { name: "N" } });
  });

  it("admits a nested call that inherits a surface its callee does not offer", async () => {
    const registry = new Registry();
    const child = registry.define(
      readOnly({
        name: "read_firm",
        audit_action: "crm.read_firm",
        surfaces: ["rest", "ui"],
        rest: { method: "POST", path: "/v1/firms/read" },
      }),
    );
    const parent = registry.define(
      readOnly({
        name: "summarize_firm",
        audit_action: "crm.summarize_firm",
        surfaces: ["mcp"],
        rest: { method: "POST", path: "/v1/firms/summarize" },
        handler: async (input: unknown, ctx) => ctx.invoke(child, input),
      }),
    );
    const { ports, rec } = testPorts();
    await expect(
      createInvoker(ports)(parent, { name: "N" }, testContext(), { ...meta, surface: "mcp" }),
    ).resolves.toMatchObject({ firm: { name: "N" } });
    expect(rec.rows.map((row) => [row.action, row.surface])).toEqual([
      ["crm.read_firm", "mcp"],
      ["crm.summarize_firm", "mcp"],
    ]);
  });
});
