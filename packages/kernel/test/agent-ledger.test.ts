/**
 * The agent ledger's declarations, shapes and timing (as-fsy.5, as-8wp.4,
 * `CAP-18b`, `CAP-31a`): its routes under the ledger scope and
 * `set_agent_budget` under the admin's, each reserve kind's body, a person
 * refused before any row is read, which buckets each kind books (the plan the
 * kernel and the in-memory stand-in share, driven here through the stand-in),
 * and the recovery drain's relation to a round's own settle (`ARCH-22a`,
 * `ARCH-22d`, `ARCH-22g`). The ledger's rows, its concurrency and its grants
 * are pinned against a real database in `live/agent-ledger.test.ts`.
 */

import { describe, expect, it } from "vitest";
import {
  AGENT_NAMES,
  DEFAULT_KERNEL_FETCH_TIMEOUT_MS,
  Registry,
  createInvoker,
  createMemoryAgentLedger,
  createMemoryEnvelopePort,
  createMemoryInboxPort,
  planAgentLedgerReservation,
} from "@yourfriendaaron/capability";
import type { ActReserve, AgentReserveInput, AuthzContext, MandateCap } from "@yourfriendaaron/capability";
import { buildAuthzContext, memoryRuntimePorts } from "@yourfriendaaron/capability/testing";
import { AGENT_LEDGER_NAMES, declareAgentLedgerCapabilities } from "../src/capabilities/agent-ledger/agent-ledger.js";
import { AGENT_LEDGER_RECOVERY } from "../src/domain/agent-ledger.js";
import { ALL_KERNEL_SCOPES, KERNEL_MACHINE_FORBIDDEN_SCOPES, KERNEL_SCOPES } from "../src/identity/scopes.js";

// A Thursday: its ISO week starts Monday 2026-05-04.
const NOW = new Date("2026-05-07T18:54:00Z");
const AGENT = "agt_01JD0000000000000000000000";
const MANDATE = "mdt_01JD0000000000000000000001";
const REPLACEMENT = "mdt_01JD0000000000000000000002";
const HASH = "a".repeat(64);

function ledger(): Registry {
  const registry = new Registry();
  declareAgentLedgerCapabilities({ now: () => NOW }, registry);
  return registry;
}

const context = (fields: { sub: string; type: "user" | "service" | "agent"; scopes: string[]; envelope_id?: string }): AuthzContext =>
  buildAuthzContext({
    principal: { sub: fields.sub, type: fields.type },
    // A cloud agent acts for the person who asked: its requester.
    acting_for: fields.type === "agent" ? { sub: "usr_alice", type: "user" } : { sub: fields.sub, type: fields.type },
    roles: [],
    scopes: fields.scopes,
    claims: "fresh",
    ...(fields.envelope_id === undefined ? {} : { envelope_id: fields.envelope_id }),
    token: { jti: `tok_${fields.sub}`, iss: "https://kernel.test", aud: "https://kernel.test", exp: 4102444800 },
  }) as unknown as AuthzContext;

/** An invoker over handles that record every query and answer each with one empty row. */
function recordingInvoker(registry: Registry) {
  const { ports } = memoryRuntimePorts({ app: "kernel", now: () => NOW });
  ports.limiter = { take: async () => ({ allowed: true }) };
  // An agent's envelope that names every kernel capability, so only the capability's own refusal stands.
  ports.agent_authority = {
    envelope: createMemoryEnvelopePort(
      [
        {
          active: true,
          envelope_id: "env_01",
          agent_sub: AGENT,
          mode: "on_request",
          request_id: "arq_01",
          requester_sub: "usr_alice",
          tenant: "acme",
          capabilities: registry.all().map((cap) => `kernel.${cap.name}`),
          read_set: { resource_types: ["kernel.agent_budget"], data_classes: ["confidential"] },
          exp: 4102444800,
          paused: false,
          requester_roles: [],
          required_roles: [],
        },
      ],
      { now: () => NOW },
    ),
    ledger: createMemoryAgentLedger({ now: () => NOW }),
    inbox: createMemoryInboxPort(),
    token: { exchange: async () => Promise.reject(new Error("not in this test")) },
  };
  const read: { text: string; values: readonly unknown[] }[] = [];
  const invoke = createInvoker(
    {
      ...ports,
      handles: {
        begin: async ({ domain, read_only }) => ({
          domain,
          read_only,
          handle: {
            query: async (text: string, values: readonly unknown[] = []) => {
              read.push({ text, values });
              return { rows: [] };
            },
          },
          commit: async () => undefined,
          rollback: async () => undefined,
        }),
      },
    },
    { registry },
  );
  return { invoke, read };
}

const meta = { correlation_id: "cor_01", request_id: "req_01", surface: "rest" as const };

describe("the agent ledger's routes", () => {
  it("declares reserve, settle and release under the one ledger scope, and set_agent_budget under the admin's", () => {
    expect(AGENT_LEDGER_NAMES.scope).toBe(AGENT_NAMES.scope_model_spend);
    expect(KERNEL_SCOPES.AGENT_MODEL_SPEND).toBe(AGENT_NAMES.scope_model_spend);
    expect(AGENT_LEDGER_NAMES.budget_scope).toBe("kernel:agent_budgets.manage");
    const routes = ledger()
      .all()
      .map((cap) => [cap.name, cap.required_scope, cap.rest?.path]);
    expect(routes).toEqual([
      [AGENT_LEDGER_NAMES.reserve, AGENT_NAMES.scope_model_spend, "/v1/agent-ledger/reservations"],
      [AGENT_LEDGER_NAMES.settle, AGENT_NAMES.scope_model_spend, "/v1/agent-ledger/reservations/{reservation_id}/settle"],
      [AGENT_LEDGER_NAMES.release, AGENT_NAMES.scope_model_spend, "/v1/agent-ledger/reservations/{reservation_id}/release"],
      ["set_agent_budget", "kernel:agent_budgets.manage", "/v1/agent-budgets"],
      ["read_agent_spend", "kernel:agent_registry.read", "/v1/agent-spend"],
    ]);
    const budget = ledger().get("set_agent_budget")!;
    expect(budget.agent_reachable).toBe(false);
    expect(budget.surfaces).not.toContain("mcp");
    // The kernel admin role carries every kernel scope; no service principal may hold this one.
    expect(ALL_KERNEL_SCOPES).toContain("kernel:agent_budgets.manage");
    expect(KERNEL_MACHINE_FORBIDDEN_SCOPES).toContain("kernel:agent_budgets.manage");
  });

  it("refuses a person holding the scope as not found, before any row is read", async () => {
    const registry = ledger();
    const { invoke, read } = recordingInvoker(registry);
    await expect(
      invoke(
        registry.get(AGENT_LEDGER_NAMES.release)!,
        { reservation_id: "rsv_01JD0000000000000000000000" },
        context({ sub: "usr_01PERSON", type: "user", scopes: [AGENT_LEDGER_NAMES.scope] }),
        meta,
      ),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(read).toEqual([]);
  });
});

describe("the reserve body of each kind (CAP-18b)", () => {
  const input = ledger().get(AGENT_LEDGER_NAMES.reserve)!.input as { safeParse(v: unknown): { success: boolean; error?: { issues: { path: PropertyKey[] }[] } } };
  const common = { operation_id: "op_01", agent_sub: AGENT, envelope_id: "env_01", app: "crm" };
  const deadline = "2026-05-07T19:00:00Z";
  const failsAt = (body: unknown) => {
    const parsed = input.safeParse(body);
    return parsed.success ? [] : (parsed.error?.issues ?? []).map((issue) => issue.path.join("."));
  };

  it("takes slice 1's model-round body unchanged, with kind omitted", () => {
    expect(input.safeParse({ ...common, amount_micro: 10, currency: "USD", round_deadline: deadline }).success).toBe(true);
    expect(input.safeParse({ ...common, kind: "model_round", amount_micro: 10, currency: "USD", round_deadline: deadline }).success).toBe(true);
    expect(failsAt({ ...common, amount_micro: 10, currency: "USD" })).toEqual(["round_deadline"]);
  });

  it("takes a sandbox run's ceiling: a count, optional micro-units in a currency, and a wall-clock deadline", () => {
    expect(input.safeParse({ ...common, kind: "sandbox", ceiling_count: 1, wall_clock_deadline: deadline }).success).toBe(true);
    expect(input.safeParse({ ...common, kind: "sandbox", ceiling_count: 1, ceiling_micro: 500, currency: "USD", wall_clock_deadline: deadline }).success).toBe(true);
    expect(failsAt({ ...common, kind: "sandbox", ceiling_count: 1, ceiling_micro: 500, wall_clock_deadline: deadline })).toEqual(["currency"]);
    expect(failsAt({ ...common, kind: "sandbox", ceiling_count: 0, wall_clock_deadline: deadline })).toEqual(["ceiling_count"]);
    expect(failsAt({ ...common, kind: "sandbox", ceiling_count: 1, wall_clock_deadline: deadline, round_deadline: deadline })).toEqual(["round_deadline"]);
  });

  it("takes a mandated act's mandate, payload hash, amounts, count, exposure and deadline, with optional mitigation", () => {
    const act = {
      ...common,
      operation_id: "bop:tsk_01:2:1",
      kind: "act",
      mandate_id: MANDATE,
      capability: "crm.place_order",
      payload_hash: HASH,
      amounts: [{ currency: "USD", amount_micro: 1_000 }],
      count: 1,
      exposure_micro: 30_000,
      effect_deadline: deadline,
    };
    expect(input.safeParse(act).success).toBe(true);
    expect(input.safeParse({ ...act, mitigation: { capabilities: ["crm.cancel_order"], target: { resource_type: "crm.order", id: "ord_1" } } }).success).toBe(true);
    expect(failsAt({ ...act, payload_hash: undefined })).toEqual(["payload_hash"]);
    expect(failsAt({ ...act, capability: undefined })).toEqual(["capability"]);
    // An act is the reserving app's own capability.
    expect(failsAt({ ...act, capability: "desk.place_order" })).toEqual(["capability"]);
    expect(failsAt({ ...act, payload_hash: "ABC" })).toContain("payload_hash");
    expect(failsAt({ ...act, amounts: [{ currency: "USD", amount_micro: 1 }, { currency: "USD", amount_micro: 2 }] })).toEqual(["amounts"]);
    expect(failsAt({ ...act, amounts: [{ currency: "XXX", amount_micro: 1 }] })).toEqual(["amounts.0.currency"]);
    expect(failsAt({ ...act, amount_micro: 1 })).toEqual(["amount_micro"]);
  });
});

describe("set_agent_budget (CAP-18b)", () => {
  const body = { kind: "organisation", subject: "default", window_kind: "utc_month", currency: "USD", limit_micro: 5_000_000 };

  it("writes kernel.agent_budget for a kernel admin", async () => {
    const registry = ledger();
    const { invoke, read } = recordingInvoker(registry);
    const admin = context({ sub: "usr_01ADMIN", type: "user", scopes: [...ALL_KERNEL_SCOPES] });
    await expect(invoke(registry.get("set_agent_budget")!, body, admin, meta)).resolves.toEqual({ ...body, limit_count: null });
    const write = read.find((q) => q.text.includes("INSERT INTO kernel.agent_budget"));
    expect(write?.values.slice(0, 7)).toEqual(["organisation", "default", "utc_month", "USD", "5000000", null, "usr_01ADMIN"]);
  });

  it("is forbidden to any other caller: a person without the scope, a service principal or a cloud agent holding it", async () => {
    const registry = ledger();
    const cap = registry.get("set_agent_budget")!;
    const scope = AGENT_LEDGER_NAMES.budget_scope;
    for (const caller of [
      context({ sub: "usr_01SPONSOR", type: "user", scopes: [KERNEL_SCOPES.CLOUD_AGENT_SPONSOR] }),
      context({ sub: "svc_01CRM", type: "service", scopes: [scope] }),
      context({ sub: AGENT, type: "agent", scopes: [scope], envelope_id: "env_01" }),
    ]) {
      const { invoke, read } = recordingInvoker(registry);
      await expect(invoke(cap, body, caller, meta)).rejects.toMatchObject({ code: "forbidden" });
      expect(read.filter((q) => q.text.includes("kernel.agent_budget"))).toEqual([]);
    }
  });

  it("sets a count under XXX alone, and money in a currency alone", () => {
    const input = ledger().get("set_agent_budget")!.input as { safeParse(v: unknown): { success: boolean } };
    expect(input.safeParse({ ...body, currency: "XXX", limit_micro: undefined, limit_count: 20 }).success).toBe(true);
    expect(input.safeParse({ ...body, currency: "XXX" }).success).toBe(false);
    expect(input.safeParse({ ...body, limit_count: 20 }).success).toBe(false);
    expect(input.safeParse({ ...body, window_kind: "mandate_life" }).success).toBe(false);
  });
});

// --- Which buckets each kind books, through the stand-in that shares the kernel's plan ---

const caps: MandateCap[] = [
  { window: "day", currency: "USD", amount_micro: 3_000 },
  { window: "iso_week", count: 5 },
  { window: "utc_month", currency: "USD", exposure_micro: 50_000 },
  { window: "mandate_life", currency: "USD", amount_micro: 20_000 },
];

function stand(options: { budgets?: boolean } = {}) {
  let ids = 0;
  const ledgerOf = createMemoryAgentLedger({ now: () => NOW, newId: () => `rsv_${String(++ids)}`, organisationOf: () => "acme" });
  ledgerOf.setBudget(AGENT, "USD", 100_000);
  ledgerOf.setMandate({
    id: MANDATE,
    chain_id: MANDATE,
    grantor_sub: "usr_grantor",
    agent_ids: [AGENT],
    state: "active",
    not_before: new Date("2026-04-20T08:00:00Z"),
    chain_not_before: new Date("2026-04-20T08:00:00Z"),
    not_after: new Date("2026-08-01T00:00:00Z"),
    caps,
  });
  if (options.budgets !== false) {
    for (const kind of ["grantor", "organisation"] as const) {
      const subject = kind === "grantor" ? "usr_grantor" : "acme";
      ledgerOf.setAgentBudget({ kind, subject, window_kind: "utc_day", currency: "USD", limit_micro: 10_000, limit_count: null });
      ledgerOf.setAgentBudget({ kind, subject, window_kind: "utc_month", currency: "XXX", limit_micro: null, limit_count: 100 });
    }
  }
  return ledgerOf;
}

const act = (over: Partial<ActReserve> = {}): ActReserve => ({
  kind: "act",
  operation_id: "bop:tsk_01:1:1",
  agent_sub: AGENT,
  envelope_id: "env_01",
  app: "crm",
  correlation_id: "cor_01",
  mandate_id: MANDATE,
  payload_hash: HASH,
  amounts: [{ currency: "USD", amount_micro: 1_000 }],
  count: 1,
  exposure_micro: 10_000,
  effect_deadline: new Date(NOW.getTime() + 60_000),
  ...over,
});

const round = (over: Partial<AgentReserveInput> = {}): AgentReserveInput =>
  ({
    operation_id: "cor_01:summarise",
    agent_sub: AGENT,
    envelope_id: "env_01",
    app: "crm",
    correlation_id: "cor_01",
    amount_micro: 500,
    currency: "USD",
    round_deadline: new Date(NOW.getTime() + 60_000),
    ...over,
  }) as AgentReserveInput;

const shape = (b: { kind: string; subject: string; window_kind: string; window_start: string; currency: string; reserved_micro: number; reserved_count: number }) =>
  [b.kind, b.subject, b.window_kind, b.window_start, b.currency, b.reserved_micro, b.reserved_count].join(" ");

describe("which buckets a reservation books (CAP-18b)", () => {
  it("books a model round, kind omitted, against the cloud agent's UTC-day bucket alone", async () => {
    const l = stand();
    await expect(l.reserve(round())).resolves.toMatchObject({ ok: true });
    expect(l.buckets("cloud_agent", AGENT).map(shape)).toEqual([`cloud_agent ${AGENT} utc_day 2026-05-07 USD 500 0`]);
    expect([...l.buckets("mandate", MANDATE), ...l.buckets("grantor", "usr_grantor"), ...l.buckets("organisation", "acme")]).toEqual([]);
  });

  it("books a model round under a mandated envelope also against the mandate its envelope names, its grantor and its organisation (as-8wp.5)", async () => {
    let ids = 0;
    const l = createMemoryAgentLedger({
      now: () => NOW,
      newId: () => `rsv_m${String(++ids)}`,
      organisationOf: () => "acme",
      mandateOf: (envelope_id) => (envelope_id === "env_mandated" ? MANDATE : undefined),
    });
    l.setBudget(AGENT, "USD", 100_000);
    l.setMandate({
      id: MANDATE,
      chain_id: MANDATE,
      grantor_sub: "usr_grantor",
      agent_ids: [AGENT],
      state: "active",
      not_before: new Date("2026-04-20T08:00:00Z"),
      chain_not_before: new Date("2026-04-20T08:00:00Z"),
      not_after: new Date("2026-08-01T00:00:00Z"),
      caps,
    });
    // Unset grantor and organisation budgets refuse it, as they refuse an act.
    await expect(l.reserve(round({ envelope_id: "env_mandated" }))).resolves.toMatchObject({ ok: false, reason: "budget_exhausted" });
    for (const kind of ["grantor", "organisation"] as const) {
      l.setAgentBudget({ kind, subject: kind === "grantor" ? "usr_grantor" : "acme", window_kind: "utc_day", currency: "USD", limit_micro: 10_000, limit_count: null });
    }
    await expect(l.reserve(round({ envelope_id: "env_mandated" }))).resolves.toMatchObject({ ok: true });
    expect(l.buckets("cloud_agent", AGENT).map(shape)).toEqual([`cloud_agent ${AGENT} utc_day 2026-05-07 USD 500 0`]);
    expect(l.buckets("mandate", MANDATE).map(shape)).toEqual([`mandate ${MANDATE} mandate_life 2026-04-20 USD 500 0`, `mandate ${MANDATE} utc_day 2026-05-07 USD 500 0`]);
    expect(l.buckets("grantor", "usr_grantor").map(shape)).toEqual(["grantor usr_grantor utc_day 2026-05-07 USD 500 0"]);
    expect(l.buckets("organisation", "acme").map(shape)).toEqual(["organisation acme utc_day 2026-05-07 USD 500 0"]);
    // The round is no act: it carries no chain of its own.
    expect(l.reservations().at(-1)?.kind).toBe("model_round");
    expect(l.reservations().at(-1)).not.toHaveProperty("mandate_chain_id");
  });

  it("books an act against its mandate's buckets keyed on the chain, over each window, and its grantor's and organisation's", async () => {
    const l = stand();
    await expect(l.reserve(act())).resolves.toMatchObject({ ok: true });
    expect(l.buckets("mandate", MANDATE).map(shape)).toEqual([
      `mandate ${MANDATE} iso_week 2026-05-04 XXX 0 1`,
      `mandate ${MANDATE} mandate_life 2026-04-20 USD 1000 0`,
      `mandate ${MANDATE} utc_day 2026-05-07 USD 1000 0`,
    ]);
    expect(l.buckets("grantor", "usr_grantor").map(shape)).toEqual([
      "grantor usr_grantor utc_day 2026-05-07 USD 1000 0",
      "grantor usr_grantor utc_month 2026-05-01 XXX 0 1",
    ]);
    expect(l.buckets("organisation", "acme").map(shape)).toEqual([
      "organisation acme utc_day 2026-05-07 USD 1000 0",
      "organisation acme utc_month 2026-05-01 XXX 0 1",
    ]);
    expect(l.buckets("cloud_agent", AGENT)).toEqual([]);
    expect(l.reservations()[0]).toMatchObject({ kind: "act", mandate_chain_id: MANDATE, payload_hash: HASH, count: 1, exposure_micro: 10_000 });
  });

  it("books an act under a replacement mandate on its predecessor's chain buckets", async () => {
    const l = stand();
    await l.reserve(act());
    l.setMandate({
      id: REPLACEMENT,
      chain_id: MANDATE,
      grantor_sub: "usr_grantor",
      agent_ids: [AGENT],
      state: "active",
      not_before: new Date("2026-05-06T00:00:00Z"),
      chain_not_before: new Date("2026-04-20T08:00:00Z"),
      not_after: new Date("2026-08-01T00:00:00Z"),
      caps,
    });
    await expect(l.reserve(act({ operation_id: "bop:tsk_01:2:1", mandate_id: REPLACEMENT }))).resolves.toMatchObject({ ok: true });
    expect(l.buckets("mandate", MANDATE).find((b) => b.window_kind === "mandate_life")).toMatchObject({ window_start: "2026-04-20", reserved_micro: 2_000 });
    expect(l.buckets("mandate", REPLACEMENT)).toEqual([]);
  });

  it("books a sandbox run against its organisation's buckets, and a worker's reservation against its orchestrator's task bucket", async () => {
    const l = stand();
    l.openTaskBucket("tsk_orchestrator", { window_kind: "utc_day", window_start: "2026-05-07", currency: "USD", limit_micro: 2_000, limit_count: null });
    l.openTaskBucket("tsk_orchestrator", { window_kind: "utc_day", window_start: "2026-05-07", currency: "XXX", limit_micro: 0, limit_count: 3 });
    const sandbox: AgentReserveInput = {
      kind: "sandbox",
      operation_id: "sbx_01",
      agent_sub: AGENT,
      envelope_id: "env_01",
      app: "crm",
      correlation_id: "cor_01",
      parent_task_id: "tsk_orchestrator",
      ceiling_count: 1,
      wall_clock_deadline: new Date(NOW.getTime() + 60_000),
    };
    await expect(l.reserve(sandbox)).resolves.toMatchObject({ ok: true });
    expect(l.buckets("organisation", "acme").map(shape)).toEqual(["organisation acme utc_month 2026-05-01 XXX 0 1"]);
    expect(l.buckets("task", "tsk_orchestrator").map(shape)).toEqual(["task tsk_orchestrator utc_day 2026-05-07 XXX 0 1"]);
    await expect(l.reserve(round({ parent_task_id: "tsk_orchestrator", amount_micro: 1_500 }))).resolves.toMatchObject({ ok: true });
    // Past the orchestrator's allowance, though the agent's own budget has room.
    await expect(l.reserve(round({ operation_id: "cor_02:summarise", parent_task_id: "tsk_orchestrator", amount_micro: 600 }))).resolves.toMatchObject({ ok: false });
  });

  it("books an own-account sandbox run at its ceiling against its organisation's buckets alone, and refuses one with no organisation budget (SEC-31a)", async () => {
    // An own-account envelope names no mandate: its sandbox run books the organisation, never the agent's model budget.
    const own: AgentReserveInput = {
      kind: "sandbox",
      operation_id: "tsk_own:r1:c0:sandbox:1",
      agent_sub: AGENT,
      envelope_id: "env_own",
      app: "lab",
      correlation_id: "cor_own",
      ceiling_count: 1,
      ceiling_micro: 4_000,
      currency: "USD",
      wall_clock_deadline: new Date(NOW.getTime() + 120_000),
    };
    const l = stand();
    await expect(l.reserve(own)).resolves.toMatchObject({ ok: true });
    expect(l.buckets("organisation", "acme").map(shape).sort()).toEqual([
      "organisation acme utc_day 2026-05-07 USD 4000 0",
      "organisation acme utc_month 2026-05-01 XXX 0 1",
    ]);
    expect(l.buckets("cloud_agent", AGENT)).toEqual([]);
    expect(l.reservations().at(-1)).toMatchObject({ kind: "sandbox", count: 1, amount_micro: 4_000, currency: "USD" });
    await expect(stand({ budgets: false }).reserve(own)).resolves.toMatchObject({ ok: false, reason: "budget_exhausted" });
  });

  it("refuses all or nothing: no bucket moves when any one would pass its limit", async () => {
    const l = stand();
    // The mandate's day cap is 3 000 USD; the grantor's 10 000.
    await expect(l.reserve(act({ amounts: [{ currency: "USD", amount_micro: 3_001 }] }))).resolves.toMatchObject({ ok: false, reason: "budget_exhausted" });
    expect([...l.buckets("mandate", MANDATE), ...l.buckets("grantor", "usr_grantor"), ...l.buckets("organisation", "acme")].every((b) => b.reserved_micro === 0 && b.reserved_count === 0)).toBe(true);
    expect(l.reservations()).toEqual([]);
  });

  it("refuses an act past its mandate's exposure cap", async () => {
    await expect(stand().reserve(act({ exposure_micro: 50_001 }))).resolves.toMatchObject({ ok: false, reason: "budget_exhausted" });
  });

  it("refuses a reservation needing a grantor or organisation budget never set", async () => {
    const l = stand({ budgets: false });
    await expect(l.reserve(act())).resolves.toMatchObject({ ok: false, reason: "budget_exhausted" });
    l.setAgentBudget({ kind: "grantor", subject: "usr_grantor", window_kind: "utc_day", currency: "USD", limit_micro: 10_000, limit_count: null });
    l.setAgentBudget({ kind: "grantor", subject: "usr_grantor", window_kind: "utc_day", currency: "XXX", limit_micro: null, limit_count: 10 });
    l.setAgentBudget({ kind: "organisation", subject: "acme", window_kind: "utc_day", currency: "USD", limit_micro: 10_000, limit_count: null });
    // The organisation has money but no count: still unset for an act that counts.
    await expect(l.reserve(act())).resolves.toMatchObject({ ok: false });
    l.setAgentBudget({ kind: "organisation", subject: "acme", window_kind: "utc_day", currency: "XXX", limit_micro: null, limit_count: 10 });
    await expect(l.reserve(act())).resolves.toMatchObject({ ok: true });
  });

  it("refuses an act under a mandate that is not active or does not cover the agent", async () => {
    const l = stand();
    await expect(l.reserve(act({ agent_sub: "agt_01JD0000000000000000000009" }))).rejects.toMatchObject({ code: "forbidden" });
    await expect(l.reserve(act({ mandate_id: REPLACEMENT }))).rejects.toMatchObject({ code: "forbidden" });
  });

  it("answers the same business operation with the same payload hash with the first reservation, and another hash 409 conflict", async () => {
    const l = stand();
    const first = await l.reserve(act());
    await expect(l.reserve(act())).resolves.toEqual(first);
    await expect(l.reserve(act({ payload_hash: "b".repeat(64) }))).rejects.toMatchObject({ code: "conflict" });
    await expect(l.reserve(round({ operation_id: "bop:tsk_01:1:1" }))).rejects.toMatchObject({ code: "conflict" });
    expect(l.reservations()).toHaveLength(1);
  });

  it("releases on rollback, settles on outcome, and keeps an indeterminate reservation from recovery until a reconcile outcome", async () => {
    const l = stand();
    const released = await l.reserve(act());
    const settled = await l.reserve(act({ operation_id: "bop:tsk_01:2:1" }));
    const unknown = await l.reserve(act({ operation_id: "bop:tsk_01:3:1" }));
    if (!released.ok || !settled.ok || !unknown.ok) throw new Error("refused");
    await l.release({ reservation_id: released.reservation_id, correlation_id: "c" });
    await l.settle({ reservation_id: settled.reservation_id, correlation_id: "c" });
    await l.release({ reservation_id: unknown.reservation_id, correlation_id: "c", indeterminate: true });
    expect(l.recover(new Date(NOW.getTime() + 10 * 24 * 3600 * 1000))).toBe(0);
    const day = l.buckets("mandate", MANDATE).find((b) => b.window_kind === "utc_day");
    expect(day).toMatchObject({ reserved_micro: 1_000, settled_micro: 1_000 });
    expect(l.reservations().map((r) => [r.state, r.indeterminate])).toEqual([
      ["released", false],
      ["settled", false],
      ["reserved", true],
    ]);
    // The reconcile drain's outcome: sent settles it.
    await l.settle({ reservation_id: unknown.reservation_id, correlation_id: "c" });
    expect(l.buckets("mandate", MANDATE).find((b) => b.window_kind === "utc_day")).toMatchObject({ reserved_micro: 0, settled_micro: 2_000 });
    expect(l.buckets("grantor", "usr_grantor").find((b) => b.currency === "XXX")).toMatchObject({ reserved_count: 0, settled_count: 2 });
  });

  it("plans the same buckets the stand-in books, so the kernel's ledger and the stand-in agree", () => {
    const plan = planAgentLedgerReservation(round(), { model_budget_micro: 100_000, budgets: [], task_buckets: [] }, NOW);
    expect(plan).toMatchObject({ ok: true, buckets: [{ kind: "cloud_agent", window_kind: "utc_day", window_start: "2026-05-07", amount_micro: 500 }] });
    expect(planAgentLedgerReservation(round(), { budgets: [], task_buckets: [] }, NOW)).toMatchObject({ ok: false });
  });
});

describe("the recovery drain's timing (ARCH-22a, ARCH-22d, ARCH-22g)", () => {
  it("releases an hour past a round's deadline, well clear of the round's own settle", () => {
    expect(AGENT_LEDGER_RECOVERY.window_seconds).toBe(60 * 60);
    // The round settles by its deadline plus the client's call, its retry included.
    expect(AGENT_LEDGER_RECOVERY.settle_worst_case_seconds).toBeGreaterThanOrEqual(DEFAULT_KERNEL_FETCH_TIMEOUT_MS / 1000);
    expect(AGENT_LEDGER_RECOVERY.window_seconds).toBeGreaterThan(AGENT_LEDGER_RECOVERY.settle_worst_case_seconds);
    expect(AGENT_LEDGER_RECOVERY.run_limit).toBeGreaterThan(0);
  });
});
