/**
 * as-fsy.5: a cloud agent's model round at pipeline step 4b and after 7b
 * (`CAP-18`). Pinned: N concurrent agent invocations in two apps against one
 * cloud agent's daily budget never pass it, with exact ledger totals; a
 * reservation is the round's declared ceiling and settles to reported usage
 * in its currency; a failed invocation releases its reservation; one that
 * never settles is released by recovery; the per-app `spend_cap` is still
 * asked; an unreachable ledger refuses with 503; a spent budget refuses with
 * `spend_cap_reached`. The HTTP client maps the kernel's answers.
 *
 * Admission is the real one (`agent-admission.ts`), over the test's
 * in-memory `EnvelopePort`.
 */
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  KernelUnreachable,
  problemDetails,
  Registry,
  createInvoker,
  Conflict,
  createKernelAgentLedger,
  createKernelModelSpendLedger,
  createMemoryAgentLedger,
  createMemoryModelSpendLedger,
  modelRoundCeilingMicro,
  modelRoundInputChars,
  secondsToSpendWindowReset,
} from "../src/index.js";
import type {
  AgentAuthorityPorts,
  EnvelopeIntrospection,
  EnvelopePort,
  InvocationContext,
  MemoryModelSpendLedger,
  ModelRoundDeclaration,
  ReportedSpend,
} from "../src/index.js";
import { captureLogger } from "../src/testing.js";
import { descriptor, meta, testContext, testPorts } from "./helpers.js";

/** The real admission reads `on_confirm` from a registry; none of these capabilities is one. */
const ADMITTING = { registry: { all: () => [] } };

const NOW = new Date("2026-05-08T18:54:00.123Z");
const AGENT = "agt_01WATCHER";
const ENVELOPE = "env_01WATCHER";

const ROUND: ModelRoundDeclaration = {
  currency: "USD",
  round_timeout_seconds: 120,
  max_output_tokens: 1000,
  input_price_micro_per_token: 2,
  output_price_micro_per_token: 10,
  chars_per_token: 4,
};

const INPUT = { name: "Northwind" };
/** `{"name":"Northwind"}` is 20 characters, 5 tokens at 4 a token: 1000 × 10 + 5 × 2. */
const CEILING = 10_010;

/** The test's own envelope port: one active envelope for the agent, read fresh each call. */
function memoryEnvelopePort(): EnvelopePort & { active: boolean } {
  const port = {
    active: true,
    async introspect(args: { envelope_id: string }): Promise<EnvelopeIntrospection> {
      return {
        active: port.active && args.envelope_id === ENVELOPE,
        envelope_id: args.envelope_id,
        agent_sub: AGENT,
        mode: "on_request",
        request_id: "req_01REQUEST",
        requester_sub: "usr_alice",
        tenant: "acme",
        capabilities: ["crm.create_firm", "desk.create_firm"],
        read_set: { resource_types: ["crm.firm"], data_classes: ["internal"] },
        exp: 4102444800,
        paused: false,
        requester_roles: ["crm.user"],
        required_roles: ["crm.user"],
      };
    },
    async revoke(): Promise<void> {},
  };
  return port;
}

function authority(ledger: MemoryModelSpendLedger): AgentAuthorityPorts {
  const unused = async (): Promise<never> => {
    throw new Error("not in this test");
  };
  return {
    envelope: memoryEnvelopePort(),
    ledger: ledger,
    inbox: { post: unused },
    token: { exchange: unused },
  };
}

function ledgerAt(now: () => Date = () => NOW): MemoryModelSpendLedger {
  const ledger = createMemoryModelSpendLedger({ now });
  ledger.setBudget(AGENT, "USD", 7 * CEILING);
  return ledger;
}

const agentContext = () =>
  testContext({
    principal: { sub: AGENT, type: "agent" },
    acting_for: { sub: "usr_alice", type: "user" },
    envelope_id: ENVELOPE,
  });

/** A capability whose handler calls a model: `spend_cap` and `external` with it (`CAP-18`), and its round. */
function modelCapability(
  handler: (input: unknown, ctx: InvocationContext) => Promise<unknown>,
  extra: Parameters<typeof descriptor>[0] = {},
) {
  const declared = descriptor({
    side_effects: ["write", "external"],
    rate_limit: { per_principal: "30/minute" },
    spend_cap: { currency: "USD", per_principal_per_day: 5 },
    model_round: ROUND,
    handler: handler as (input: z.infer<z.ZodType>, ctx: InvocationContext) => Promise<unknown>,
    ...extra,
  } as Parameters<typeof descriptor>[0]);
  // No key: each invocation is its own business operation, `<correlation_id>:<capability>`.
  delete (declared as { idempotency?: unknown }).idempotency;
  return new Registry().define(declared);
}

const reports = (spend: ReportedSpend) => async (_input: unknown, ctx: InvocationContext) => {
  ctx.reportSpend(spend);
  return { firm: { id: "frm_01", name: "Northwind" } };
};

function appPorts(app: string, ledger: MemoryModelSpendLedger) {
  const { ports, rec } = testPorts({ agent_authority: authority(ledger) });
  ports.app = app;
  return { ports, rec };
}

describe("a model round's ceiling (CAP-18)", () => {
  it("is the declared output ceiling plus input bounded by the validated input's characters", () => {
    expect(modelRoundInputChars(INPUT)).toBe(20);
    expect(modelRoundCeilingMicro(ROUND, { chars: modelRoundInputChars(INPUT) })).toBe(CEILING);
  });
});

describe("a cloud agent's model round in the pipeline (as-fsy.5)", () => {
  it("never passes one agent's daily budget under N concurrent invocations in two apps, with exact totals", async () => {
    const ledger = ledgerAt();
    const crm = appPorts("crm", ledger);
    const desk = appPorts("desk", ledger);
    const N = 20;
    let entered = 0;
    let refused = 0;
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    // Every round reserves before any settles: a handler waits until each
    // invocation has either entered or been refused.
    const check = () => {
      if (entered + refused === N) open();
    };
    const cap = modelCapability(async (_input, ctx) => {
      entered += 1;
      check();
      await gate;
      ctx.reportSpend({ currency: "USD", amount: "0.004" });
      return { firm: { id: "frm_01", name: "Northwind" } };
    });

    const runs = Array.from({ length: N }, (_, i) => {
      const { ports } = i % 2 === 0 ? crm : desk;
      const run = createInvoker(ports, ADMITTING)(cap, INPUT, agentContext(), { ...meta, correlation_id: `cor_${String(i)}` });
      run.catch(() => {
        refused += 1;
        check();
      });
      return run;
    });
    const outcomes = await Promise.allSettled(runs);

    const passed = outcomes.filter((o) => o.status === "fulfilled");
    const failed = outcomes.flatMap((o) => (o.status === "rejected" ? [o.reason as { code?: string }] : []));
    expect(passed).toHaveLength(7);
    expect(failed).toHaveLength(N - 7);
    expect(failed.every((err) => err.code === "spend_cap_reached")).toBe(true);
    // Both apps booked against the one bucket.
    expect(new Set(ledger.reservations().map((r) => r.app))).toEqual(new Set(["crm", "desk"]));
    expect(ledger.bucket(AGENT, "USD", "2026-05-08")).toEqual({
      limit_micro: 7 * CEILING,
      reserved_micro: 0,
      settled_micro: 7 * 4_000,
    });
  });

  it("reserves the declared ceiling and settles it to the usage reported in the round's currency", async () => {
    const ledger = ledgerAt();
    const { ports, rec } = appPorts("crm", ledger);
    const cap = modelCapability(async (_input, ctx) => {
      ctx.reportSpend({ currency: "USD", amount: "0.004" });
      ctx.reportSpend({ currency: "USD", amount: 0.0015 });
      ctx.reportSpend({ currency: "EUR", amount: "0.5" });
      return { firm: { id: "frm_01", name: "Northwind" } };
    });

    await createInvoker(ports, ADMITTING)(cap, INPUT, agentContext(), meta);

    const [reservation] = ledger.reservations();
    expect(reservation).toMatchObject({
      operation_id: expect.stringMatching(/^cor_01:create_firm:./),
      agent_sub: AGENT,
      envelope_id: ENVELOPE,
      app: "crm",
      currency: "USD",
      amount_micro: CEILING,
      state: "settled",
      settled_micro: 5_500,
      // The round's deadline (now + 120 s) plus the one-hour recovery window.
      release_after: new Date(NOW.getTime() + 120_000 + 3_600_000),
    });
    expect(ledger.bucket(AGENT, "USD", "2026-05-08")).toMatchObject({ reserved_micro: 0, settled_micro: 5_500 });
    expect(rec.logs.filter((line) => line.event === "model_spend_unsettled_reports")).toHaveLength(1);
    // The per-app ledger still records every report (`CAP-18`).
    expect(rec.spend).toHaveLength(3);
  });

  it("settles a round reported past its ceiling and logs model_spend_over_ceiling, with no secret on the line", async () => {
    const CANARY = "canary-3f9a-credential";
    const ledger = ledgerAt();
    const { ports } = appPorts("crm", ledger);
    const logger = captureLogger();
    ports.logger = logger;
    const cap = modelCapability(async (_input, ctx) => {
      ctx.reportSpend({ currency: "USD", amount: "0.02" });
      return { firm: { id: "frm_01", name: CANARY } };
    });

    await createInvoker(ports, ADMITTING)(cap, INPUT, agentContext(), meta);

    logger.expectEvent("model_spend_over_ceiling", { currency: "USD", correlation_id: "cor_01" });
    expect(JSON.stringify(logger.lines)).not.toContain(CANARY);
    expect(ledger.bucket(AGENT, "USD", "2026-05-08")).toMatchObject({ reserved_micro: 0, settled_micro: 20_000 });
  });

  it("books and settles each run of an unkeyed round in one request on its own reservation", async () => {
    const ledger = ledgerAt();
    const { ports } = appPorts("crm", ledger);
    const cap = modelCapability(async (_input, ctx) => {
      ctx.reportSpend({ currency: "USD", amount: "0.001" });
      return { firm: { id: "frm_01", name: "Northwind" } };
    });
    const invoke = createInvoker(ports, ADMITTING);

    await invoke(cap, INPUT, agentContext(), meta);
    await invoke(cap, INPUT, agentContext(), meta);

    const reservations = ledger.reservations();
    expect(reservations).toHaveLength(2);
    expect(new Set(reservations.map((row) => row.operation_id)).size).toBe(2);
    expect(reservations.every((row) => row.state === "settled")).toBe(true);
    expect(ledger.bucket(AGENT, "USD", "2026-05-08")).toMatchObject({ reserved_micro: 0, settled_micro: 2_000 });
  });

  it("releases the reservation when the invocation fails and its unit rolls back", async () => {
    const ledger = ledgerAt();
    const { ports } = appPorts("crm", ledger);
    const cap = modelCapability(async () => {
      throw new Error("the model call failed");
    });

    await expect(createInvoker(ports, ADMITTING)(cap, INPUT, agentContext(), meta)).rejects.toThrow();

    expect(ledger.reservations()).toEqual([expect.objectContaining({ state: "released", amount_micro: CEILING })]);
    expect(ledger.bucket(AGENT, "USD", "2026-05-08")).toMatchObject({ reserved_micro: 0, settled_micro: 0 });
  });

  it("leaves a round whose settle never arrives to recovery, which releases it an hour after its deadline", async () => {
    const ledger = ledgerAt();
    const { ports, rec } = appPorts("crm", ledger);
    const cap = modelCapability(async (_input, ctx) => {
      // The kernel goes away after the reserve: the settle cannot reach it.
      ledger.unreachable = true;
      ctx.reportSpend({ currency: "USD", amount: "0.004" });
      return { firm: { id: "frm_01", name: "Northwind" } };
    });

    // A committed invocation answers whatever the settle did (contract note 1).
    await expect(createInvoker(ports, ADMITTING)(cap, INPUT, agentContext(), meta)).resolves.toEqual({
      firm: { id: "frm_01", name: "Northwind" },
    });
    expect(rec.logs.find((line) => line.event === "model_spend_finish_failed")?.fields).toMatchObject({ outcome: "settle" });
    expect(ledger.bucket(AGENT, "USD", "2026-05-08")).toMatchObject({ reserved_micro: CEILING });

    ledger.unreachable = false;
    const deadline = NOW.getTime() + ROUND.round_timeout_seconds * 1000;
    expect(ledger.recover(new Date(deadline + 3_600_000 - 1))).toBe(0);
    expect(ledger.recover(new Date(deadline + 3_600_000))).toBe(1);
    expect(ledger.bucket(AGENT, "USD", "2026-05-08")).toMatchObject({ reserved_micro: 0, settled_micro: 0 });
  });

  it("still asks the per-app spend cap, and reserves nothing once it refuses", async () => {
    const ledger = ledgerAt();
    const { ports, rec } = appPorts("crm", ledger);
    let asked = 0;
    ports.budget = {
      hasRoom: async () => {
        asked += 1;
        return false;
      },
      record: async () => undefined,
    };

    await expect(
      createInvoker(ports, ADMITTING)(modelCapability(reports({ currency: "USD", amount: "0.004" })), INPUT, agentContext(), meta),
    ).rejects.toMatchObject({ code: "spend_cap_reached" });

    expect(asked).toBeGreaterThan(0);
    expect(ledger.reservations()).toEqual([]);
    expect(rec.rows[0]).toMatchObject({ result: "denied", denied_reason: "rate_limited" });
  });

  it("refuses with 503 when the kernel ledger cannot be reached, and runs no handler", async () => {
    const ledger = ledgerAt();
    ledger.unreachable = true;
    const { ports, rec } = appPorts("crm", ledger);
    let ran = false;
    const cap = modelCapability(async () => {
      ran = true;
      return { firm: { id: "frm_01", name: "Northwind" } };
    });

    await expect(createInvoker(ports, ADMITTING)(cap, INPUT, agentContext(), meta)).rejects.toMatchObject({
      code: "service_unavailable",
    });
    expect(ran).toBe(false);
    expect(rec.rows[0]).toMatchObject({ result: "denied", denied_reason: "other" });
    expect(rec.logs.map((line) => line.event)).toContain("model_spend_unavailable");
  });

  it("refuses a spent budget as spend_cap_reached with Retry-After at the UTC day's reset", async () => {
    const ledger = createMemoryModelSpendLedger({ now: () => NOW });
    ledger.setBudget(AGENT, "USD", CEILING - 1);
    const { ports, rec } = appPorts("crm", ledger);

    await expect(
      createInvoker(ports, ADMITTING)(modelCapability(reports({ currency: "USD", amount: "0.004" })), INPUT, agentContext(), meta),
    ).rejects.toMatchObject({ code: "spend_cap_reached", retry_after_seconds: secondsToSpendWindowReset(NOW) });

    expect(rec.rows[0]).toMatchObject({ result: "denied", denied_reason: "rate_limited" });
    expect(rec.logs.map((line) => line.event)).toContain("agent_model_budget_refused");
    expect(ledger.reservations()).toEqual([]);
  });

  it("books one reservation for a repeated operation id", async () => {
    const ledger = ledgerAt();
    const args = {
      operation_id: "op_01",
      agent_sub: AGENT,
      envelope_id: ENVELOPE,
      app: "crm",
      amount_micro: CEILING,
      currency: "USD",
      round_deadline: NOW,
      correlation_id: "cor_01",
    };
    const [a, b] = await Promise.all([ledger.reserve(args), ledger.reserve(args)]);
    expect(a).toEqual(b);
    expect(ledger.bucket(AGENT, "USD", "2026-05-08")).toMatchObject({ reserved_micro: CEILING });
  });

  it("reserves nothing for a person, even on a capability that declares a round", async () => {
    const ledger = ledgerAt();
    const { ports } = appPorts("crm", ledger);
    await createInvoker(ports, ADMITTING)(modelCapability(reports({ currency: "USD", amount: "0.004" })), INPUT, testContext(), meta);
    expect(ledger.reservations()).toEqual([]);
  });
});

describe("the kernel model-spend client", () => {
  const sent: { url: string; body: unknown; auth: string | null }[] = [];
  const answering = (status: number, body: unknown): typeof fetch =>
    (async (input: string | URL | Request, init?: RequestInit) => {
      sent.push({
        url: String(input),
        body: JSON.parse(String(init?.body)),
        auth: new Headers(init?.headers).get("authorization"),
      });
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
  const client = (fetch: typeof globalThis.fetch) =>
    createKernelModelSpendLedger({
      endpoint: "https://kernel.test/v1/agent-ledger/",
      serviceToken: async () => "svc-token",
      logger: { internal: () => undefined },
      timeoutMs: 1_000,
      fetch,
    });
  const reserve = {
    operation_id: "op_01",
    agent_sub: AGENT,
    envelope_id: ENVELOPE,
    app: "crm",
    amount_micro: CEILING,
    currency: "USD",
    round_deadline: NOW,
    correlation_id: "cor_01",
  };

  it("posts a reserve under the service token and reads the kernel's verdict", async () => {
    sent.length = 0;
    await expect(client(answering(200, { ok: true, reservation_id: "rsv_01" })).reserve(reserve)).resolves.toEqual({
      ok: true,
      reservation_id: "rsv_01",
    });
    expect(sent[0]).toEqual({
      url: "https://kernel.test/v1/agent-ledger/reservations",
      body: { ...reserve, round_deadline: NOW.toISOString(), correlation_id: undefined },
      auth: "Bearer svc-token",
    });
    await expect(
      client(answering(200, { ok: false, reason: "budget_exhausted", retry_after_seconds: 60 })).reserve(reserve),
    ).resolves.toEqual({ ok: false, reason: "budget_exhausted", retry_after_seconds: 60 });
  });

  it("posts settle and release to the reservation's routes", async () => {
    sent.length = 0;
    const ledger = client(answering(200, { outcome: "settled" }));
    await ledger.settle({ reservation_id: "rsv_01", amount_micro: 4_000, correlation_id: "cor_01" });
    await ledger.release({ reservation_id: "rsv_01", correlation_id: "cor_01" });
    expect(sent.map((s) => [s.url, s.body])).toEqual([
      ["https://kernel.test/v1/agent-ledger/reservations/rsv_01/settle", { amount_micro: 4_000 }],
      ["https://kernel.test/v1/agent-ledger/reservations/rsv_01/release", {}],
    ]);
  });

  it("throws KernelUnreachable on a 5xx or no answer, and a plain error on another refusal or a malformed answer", async () => {
    await expect(client(answering(503, {})).reserve(reserve)).rejects.toBeInstanceOf(KernelUnreachable);
    const down = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    await expect(client(down).settle({ reservation_id: "rsv_01", amount_micro: 1, correlation_id: "c" })).rejects.toBeInstanceOf(
      KernelUnreachable,
    );
    const forbidden = client(answering(403, {})).reserve(reserve);
    await expect(forbidden).rejects.toThrow(/status 403/);
    await expect(forbidden).rejects.not.toBeInstanceOf(KernelUnreachable);
    await expect(client(answering(200, { ok: "yes" })).reserve(reserve)).rejects.toThrow(/malformed/);
  });
});

describe("the kernel agent-ledger client (CAP-18b)", () => {
  const sent: { url: string; body: unknown }[] = [];
  const answering = (status: number, body: unknown): typeof fetch =>
    (async (input: string | URL | Request, init?: RequestInit) => {
      sent.push({ url: String(input), body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
  const client = (fetch: typeof globalThis.fetch) =>
    createKernelAgentLedger({ endpoint: "https://kernel.test/v1/agent-ledger", serviceToken: async () => "svc-token", logger: { internal: () => undefined }, timeoutMs: 1_000, fetch });
  const act = {
    kind: "act" as const,
    operation_id: "bop:tsk_01:2:1",
    agent_sub: AGENT,
    envelope_id: ENVELOPE,
    app: "crm",
    correlation_id: "cor_01",
    parent_task_id: "tsk_orchestrator",
    mandate_id: "mdt_01JD0000000000000000000001",
    capability: "crm.place_order",
    payload_hash: "a".repeat(64),
    amounts: [{ currency: "USD", amount_micro: 1_000 }],
    count: 1,
    exposure_micro: 30_000,
    effect_deadline: NOW,
  };

  it("posts an act's and a sandbox run's reservation in their kind's shape", async () => {
    sent.length = 0;
    const ledger = client(answering(200, { ok: true, reservation_id: "rsv_01" }));
    await expect(ledger.reserve(act)).resolves.toEqual({ ok: true, reservation_id: "rsv_01" });
    await ledger.reserve({ kind: "sandbox", operation_id: "sbx_01", agent_sub: AGENT, envelope_id: ENVELOPE, app: "crm", correlation_id: "cor_02", ceiling_count: 1, wall_clock_deadline: NOW });
    expect(sent.map((s) => s.body)).toEqual([
      { ...act, correlation_id: undefined, effect_deadline: NOW.toISOString() },
      { kind: "sandbox", operation_id: "sbx_01", agent_sub: AGENT, envelope_id: ENVELOPE, app: "crm", ceiling_count: 1, wall_clock_deadline: NOW.toISOString() },
    ]);
  });

  it("settles per currency and a count, marks a release indeterminate, and throws Conflict on a reused business operation", async () => {
    sent.length = 0;
    const ledger = client(answering(200, { outcome: "held" }));
    await ledger.settle({ reservation_id: "rsv_01", amounts: [{ currency: "USD", amount_micro: 900 }], count: 1, correlation_id: "c" });
    await ledger.release({ reservation_id: "rsv_01", correlation_id: "c", indeterminate: true });
    expect(sent.map((s) => [s.url, s.body])).toEqual([
      ["https://kernel.test/v1/agent-ledger/reservations/rsv_01/settle", { amounts: [{ currency: "USD", amount_micro: 900 }], count: 1 }],
      ["https://kernel.test/v1/agent-ledger/reservations/rsv_01/release", { indeterminate: true }],
    ]);
    await expect(client(answering(409, {})).reserve(act)).rejects.toBeInstanceOf(Conflict);
  });

  it("carries the kernel's own code for a refused operation, and nothing else of its body", async () => {
    const refusal = (code: string, detail: string) => problemDetails({ err: new Conflict(code, detail), correlation_id: "cor_kernel", typeBaseUri: "https://kernel.test/errors" });
    const conflictOf = async (body: unknown): Promise<string> => {
      const err: unknown = await client(answering(409, body)).reserve(act).catch((thrown: unknown) => thrown);
      if (!(err instanceof Conflict)) throw new Error("not a Conflict");
      return err.detail;
    };
    expect(await conflictOf(refusal("operation_settled", "this business operation already took effect"))).toMatch(/^operation_settled: /);
    expect(await conflictOf(refusal("operation_reused", "this operation id was reserved with another payload"))).toMatch(/^operation_reused: /);
    expect(await conflictOf(refusal("currency_mismatch", "a settled amount is in a currency the reservation never booked"))).toMatch(/^currency_mismatch: /);

    const unknown = await conflictOf(refusal("operation_paused", "customer Orla Fenwick"));
    expect(unknown).toMatch(/^operation_reused: /);
    expect(unknown).not.toContain("Fenwick");
    expect(await conflictOf(refusal("operation_settled", "customer Orla Fenwick"))).not.toContain("Fenwick");
    for (const body of [null, "operation_settled: ", { detail: 7 }, { detail: "operation_settledness: x" }, { detail: `operation_settled: ${"x".repeat(100_000)}` }]) {
      expect(await conflictOf(body)).toMatch(/^operation_reused: /);
    }
  });
});

describe("a refused operation whose body is over the bound", () => {
  const CHUNK = 8 * 1024;
  it.each([["streamed", {}], ["declared", { "content-length": String(6 * 1024 * 1024) }]])(
    "reads as operation_reused, and its %s body is read no further than the bound",
    async (_how, headers) => {
      let pulled = 0;
      let cancelled = false;
      // Whole JSON in the first chunk, then spaces: only the size makes it unreadable.
      const head = `{"detail":"operation_settled: x"}`.padEnd(CHUNK);
      const body = () => new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new TextEncoder().encode(pulled === 0 ? head : " ".repeat(CHUNK)));
          pulled += CHUNK;
          if (pulled >= 6 * 1024 * 1024) controller.close();
        },
        cancel() {
          cancelled = true;
        },
      }, { highWaterMark: 0 });
      const ledger = createKernelAgentLedger({
        endpoint: "https://kernel.test/v1/agent-ledger",
        serviceToken: async () => "svc-token",
        logger: { internal: () => undefined },
        timeoutMs: 1_000,
        fetch: (async () => new Response(body(), { status: 409, headers })) as typeof fetch,
      });
      const err: unknown = await ledger.release({ reservation_id: "rsv_01", correlation_id: "c" }).catch((thrown: unknown) => thrown);
      expect(err).toBeInstanceOf(Conflict);
      expect((err as Conflict).detail).toMatch(/^operation_reused: /);
      expect(pulled).toBeLessThanOrEqual(5 * CHUNK);
      expect(cancelled).toBe(true);
    },
  );
});

describe("the in-memory agent ledger's mandated acts (CAP-18b, CAP-31a)", () => {
  const MANDATE = "mdt_01JD0000000000000000000001";
  const ledgerWith = () => {
    const ledger = createMemoryAgentLedger({ now: () => NOW });
    ledger.setMandate({
      id: MANDATE,
      chain_id: MANDATE,
      grantor_sub: "usr_grantor",
      agent_ids: [AGENT],
      state: "active",
      not_before: new Date(NOW.getTime() - 60_000),
      chain_not_before: new Date(NOW.getTime() - 60_000),
      not_after: new Date(NOW.getTime() + 86_400_000),
      caps: [],
      entries: [
        { capability: "crm.place_order", caps: [{ window: "day", currency: "USD", amount_micro: 3_000 }] },
        { capability: "crm.ping", per_act: { currency: "USD", amount_micro: 500 }, frequency: { count: 1, window: "day" }, caps: [] },
      ],
    });
    for (const kind of ["grantor", "organisation"] as const) {
      const subject = kind === "grantor" ? "usr_grantor" : "default";
      ledger.setAgentBudget({ kind, subject, window_kind: "utc_day", currency: "USD", limit_micro: 1_000_000, limit_count: null });
      ledger.setAgentBudget({ kind, subject, window_kind: "utc_day", currency: "XXX", limit_micro: null, limit_count: 100 });
    }
    return ledger;
  };
  const act = (operation_id: string, capability: string, amount_micro = 1_000) => ({
    kind: "act" as const,
    operation_id,
    agent_sub: AGENT,
    envelope_id: ENVELOPE,
    app: "crm",
    capability,
    correlation_id: "cor_act",
    mandate_id: MANDATE,
    payload_hash: "a".repeat(64),
    amounts: [{ currency: "USD", amount_micro }],
    count: 0,
    exposure_micro: 0,
    effect_deadline: new Date(NOW.getTime() + 60_000),
  });

  it("books a released operation afresh against its buckets, refusing it once they filled, and answers a settled one Conflict", async () => {
    const ledger = ledgerWith();
    const first = await ledger.reserve(act("bop:tsk_01:1:0", "crm.place_order"));
    if (!first.ok) throw new Error("refused");
    await ledger.release({ reservation_id: first.reservation_id, correlation_id: "c" });
    for (const step of [2, 3, 4]) {
      const verdict = await ledger.reserve(act(`bop:tsk_01:${String(step)}:0`, "crm.place_order"));
      if (!verdict.ok) throw new Error("refused");
      await ledger.settle({ reservation_id: verdict.reservation_id, correlation_id: "c" });
    }
    await expect(ledger.reserve(act("bop:tsk_01:1:0", "crm.place_order"))).resolves.toMatchObject({ ok: false, reason: "budget_exhausted" });
    const settled = ledger.reservations().find((r) => r.operation_id === "bop:tsk_01:2:0");
    await expect(ledger.reserve(act("bop:tsk_01:2:0", "crm.place_order"))).rejects.toBeInstanceOf(Conflict);
    expect(settled?.state).toBe("settled");
  });

  it("refuses a settle in a currency the act never booked, and keeps its hold", async () => {
    const ledger = ledgerWith();
    const held = await ledger.reserve(act("bop:tsk_03:1:0", "crm.place_order"));
    if (!held.ok) throw new Error("refused");
    const settle = (amounts: { currency: string; amount_micro: number }[]) =>
      ledger.settle({ reservation_id: held.reservation_id, amounts, correlation_id: "c" });
    await expect(settle([{ currency: "USD", amount_micro: 400 }, { currency: "EUR", amount_micro: 1 }])).rejects.toMatchObject({ code: "conflict", detail: expect.stringMatching(/^currency_mismatch: /) });
    expect(ledger.reservations()).toMatchObject([{ state: "reserved" }]);
    expect(ledger.buckets("mandate", `${MANDATE}/crm.place_order`)).toMatchObject([{ currency: "USD", reserved_micro: 1_000, settled_micro: 0 }]);
    // Zero moves nothing, so a currency nothing was spent in is no mismatch.
    await settle([{ currency: "USD", amount_micro: 400 }, { currency: "EUR", amount_micro: 0 }]);
    expect(ledger.buckets("mandate", `${MANDATE}/crm.place_order`)).toMatchObject([{ currency: "USD", reserved_micro: 0, settled_micro: 400 }]);
  });

  it("holds a repeated reserve until an hour past its latest deadline, never an earlier one", async () => {
    const ledger = ledgerWith();
    const first = act("bop:tsk_04:1:0", "crm.place_order");
    const at = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);
    const held = await ledger.reserve(first);
    await expect(ledger.reserve({ ...first, effect_deadline: at(300) })).resolves.toEqual(held);
    await expect(ledger.reserve({ ...first, effect_deadline: at(30) })).resolves.toEqual(held);
    expect(ledger.recover(at(300 + 3_600 - 1))).toBe(0);
    expect(ledger.recover(at(300 + 3_600))).toBe(1);
  });

  it("keeps an orchestrator task to the one bucket its first worker opened, across a day (IDN-14e)", async () => {
    const ledger = ledgerWith();
    ledger.setBudget(AGENT, "USD", 1_000_000);
    const open = (window_start: string, limit_micro: number) =>
      ledger.openTaskBucket("tsk_orchestrator", { window_kind: "utc_day", window_start, currency: "USD", limit_micro, limit_count: null });
    open("2026-05-08", 1_000);
    open("2026-05-08", 9_000);
    open("2026-05-09", 500);
    const verdict = await ledger.reserve({
      operation_id: "op_worker", agent_sub: AGENT, envelope_id: ENVELOPE, app: "crm", parent_task_id: "tsk_orchestrator",
      amount_micro: 800, currency: "USD", round_deadline: NOW, correlation_id: "c",
    });
    expect(verdict.ok).toBe(true);
    expect(ledger.buckets("task", "tsk_orchestrator")).toMatchObject([{ window_start: "2026-05-08", limit_micro: 1_000, reserved_micro: 800 }]);
  });

  it("refuses an act past its entry's per-act cap or on no entry, and counts its frequency at one an act though it counts nothing", async () => {
    const ledger = ledgerWith();
    await expect(ledger.reserve(act("bop:tsk_02:1:0", "crm.ping", 501))).rejects.toMatchObject({ code: "forbidden" });
    await expect(ledger.reserve(act("bop:tsk_02:1:0", "crm.delete_firm"))).rejects.toMatchObject({ code: "forbidden" });
    const once = await ledger.reserve(act("bop:tsk_02:2:0", "crm.ping", 500));
    if (!once.ok) throw new Error("refused");
    await ledger.settle({ reservation_id: once.reservation_id, correlation_id: "c" });
    await expect(ledger.reserve(act("bop:tsk_02:3:0", "crm.ping", 500))).resolves.toMatchObject({ ok: false, reason: "budget_exhausted" });
    expect(ledger.buckets("mandate", `${MANDATE}/crm.ping`)).toMatchObject([{ currency: "XXX", reserved_count: 0, settled_count: 1 }]);
  });
});

// The bug: the per-app ledger booked spend with no owner, so the kernel's spend
// record could not say whose chat or background work a model call was.
describe("the owner and workload a spend is booked for (CAP-18)", () => {
  const plain = (extra: Parameters<typeof descriptor>[0] = {}) => {
    const declared = descriptor({
      side_effects: ["write", "external"],
      rate_limit: { per_principal: "30/minute" },
      spend_cap: { currency: "USD", per_principal_per_day: 5 },
      handler: reports({ currency: "USD", amount: "0.004" }) as (input: z.infer<z.ZodType>, ctx: InvocationContext) => Promise<unknown>,
      ...extra,
    } as Parameters<typeof descriptor>[0]);
    delete (declared as { idempotency?: unknown }).idempotency;
    return new Registry().define(declared);
  };

  it("books a cloud agent's model round to the user it works for, as background work", async () => {
    const ledger = ledgerAt();
    const { ports, rec } = appPorts("crm", ledger);

    await createInvoker(ports, ADMITTING)(modelCapability(reports({ currency: "USD", amount: "0.004" })), INPUT, agentContext(), meta);

    expect(rec.spend).toEqual([
      expect.objectContaining({ owner: { budget_subject: "usr_alice", workload: "background" }, spend: { currency: "USD", amount: "0.004" } }),
    ]);
  });

  it("books a person's own call on an interactive surface as chat, and the same call from a job as background", async () => {
    const { ports, rec } = testPorts();
    const invoke = createInvoker(ports);

    await invoke(plain(), INPUT, testContext(), { ...meta, surface: "mcp" });
    await invoke(plain(), INPUT, testContext(), { ...meta, correlation_id: "cor_02", surface: "job" });

    expect(rec.spend.map((args) => args.owner)).toEqual([
      { budget_subject: "usr_alice", workload: "chat" },
      { budget_subject: "usr_alice", workload: "background" },
    ]);
  });

  it("books no owner for a service on its own account", async () => {
    const { ports, rec } = testPorts();
    const service = testContext({ principal: { sub: "svc_sync", type: "service" }, acting_for: { sub: "svc_sync", type: "service" } });

    await createInvoker(ports)(plain(), INPUT, service, { ...meta, surface: "job" });

    expect(rec.spend).toHaveLength(1);
    expect(rec.spend[0]).not.toHaveProperty("owner");
  });

  // The bug: an enrolled app applied no kernel spend policy, so a user past
  // their chat limit kept spending.
  it("refuses at step 3 once the owner's spend policy holds no room for the workload, before the handler runs", async () => {
    const { ports, rec } = testPorts();
    const asked: unknown[] = [];
    let ran = 0;
    ports.budget = {
      ...ports.budget,
      ownerRoom: async (args) => {
        asked.push(args.owner);
        return false;
      },
    };
    const cap = plain({
      handler: (async () => {
        ran += 1;
        return { firm: { id: "frm_01", name: "Northwind" } };
      }) as (input: z.infer<z.ZodType>, ctx: InvocationContext) => Promise<unknown>,
    });

    await expect(createInvoker(ports)(cap, INPUT, testContext(), meta)).rejects.toMatchObject({ code: "spend_cap_reached" });
    expect(asked).toEqual([{ budget_subject: "usr_alice", workload: "chat" }]);
    expect(ran).toBe(0);
    expect(rec.spend).toEqual([]);
  });

  it("runs the call when the owner's policy holds room", async () => {
    const { ports, rec } = testPorts();
    ports.budget = { ...ports.budget, ownerRoom: async () => true };

    await createInvoker(ports)(plain(), INPUT, testContext(), meta);

    expect(rec.spend).toHaveLength(1);
  });
});
