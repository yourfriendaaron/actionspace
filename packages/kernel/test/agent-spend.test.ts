/**
 * Spend per cloud agent and per agent task (as-cxl.7, `CAP-18b`): a
 * reservation carries the task it spends for from every reserve site to the
 * kernel, and `read_agent_spend` answers settled spend per agent and per task
 * under `kernel:agent_registry.read`, which `kernel.admin` holds; a reader
 * without it and a cloud agent are refused before any row is read. The sums'
 * equality with the ledger's settled totals under 20 concurrent tasks is
 * pinned against a real database in `live/agent-ledger.test.ts`.
 */

import { describe, expect, it } from "vitest";
import {
  Registry,
  createInvoker,
  createKernelAgentLedger,
  createMemoryAgentLedger,
  createMemoryEnvelopePort,
  createMemoryInboxPort,
} from "@yourfriendaaron/capability";
import type { AuthzContext } from "@yourfriendaaron/capability";
import { buildAuthzContext, memoryRuntimePorts } from "@yourfriendaaron/capability/testing";
import { AGENT_LEDGER_NAMES, declareAgentLedgerCapabilities } from "../src/capabilities/agent-ledger/agent-ledger.js";
import { ALL_KERNEL_SCOPES, KERNEL_MACHINE_FORBIDDEN_SCOPES, KERNEL_ORDINARY_CEILING, KERNEL_SCOPES } from "../src/identity/scopes.js";
import { KERNEL_AGENT_NAMES } from "../src/identity/agent-names.js";

const NOW = new Date("2026-05-08T18:54:00Z");
const AGENT = "agt_01JD0000000000000000000000";
const OTHER = "agt_01JD0000000000000000000009";
const WINDOW = { from: "2026-05-08T00:00:00Z", to: "2026-05-09T00:00:00Z" };
const meta = { correlation_id: "cor_01", request_id: "req_01", surface: "rest" as const };

function ledger(): Registry {
  const registry = new Registry();
  declareAgentLedgerCapabilities({ now: () => NOW }, registry);
  return registry;
}

const person = (scopes: string[]): AuthzContext =>
  buildAuthzContext({
    principal: { sub: "usr_01ADMIN", type: "user" },
    acting_for: { sub: "usr_01ADMIN", type: "user" },
    roles: [],
    scopes,
    claims: "fresh",
    token: { jti: "tok_admin", iss: "https://kernel.test", aud: "https://kernel.test", exp: 4102444800 },
  }) as unknown as AuthzContext;

const agent = (scopes: string[]): AuthzContext =>
  buildAuthzContext({
    principal: { sub: AGENT, type: "agent" },
    acting_for: { sub: "usr_alice", type: "user" },
    roles: [],
    scopes,
    claims: "fresh",
    envelope_id: "env_01",
    token: { jti: "tok_agent", iss: "https://kernel.test", aud: "https://kernel.test", exp: 4102444800 },
  }) as unknown as AuthzContext;

/** A nondelegated service principal: the shape `checkMachineGrants` refuses the scope for. */
const service = (scopes: string[]): AuthzContext =>
  buildAuthzContext({
    principal: { sub: "svc_01CRM", type: "service" },
    acting_for: { sub: "svc_01CRM", type: "service" },
    roles: [],
    scopes,
    claims: "fresh",
    token: { jti: "tok_svc", iss: "https://kernel.test", aud: "https://kernel.test", exp: 4102444800 },
  }) as unknown as AuthzContext;

/** The spend read's grouped rows, as Postgres answers its query, oldest agent first. */
const GROUPED = [
  { agent_sub: AGENT, task_id: null, currency: "USD", settled_micro: "500" },
  { agent_sub: AGENT, task_id: "tsk_a", currency: "EUR", settled_micro: "70" },
  { agent_sub: AGENT, task_id: "tsk_a", currency: "USD", settled_micro: "3000" },
  { agent_sub: AGENT, task_id: "tsk_b", currency: "USD", settled_micro: "1200" },
  { agent_sub: OTHER, task_id: "tsk_c", currency: "USD", settled_micro: "40" },
];

/** An invoker over handles that record every query and answer the spend read with `GROUPED`. */
function invoker(registry: Registry) {
  const { ports } = memoryRuntimePorts({ app: "kernel", now: () => NOW });
  ports.limiter = { take: async () => ({ allowed: true }) };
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
          read_set: { resource_types: ["kernel.agent_spend"], data_classes: ["confidential"] },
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
              return { rows: text.includes("agent_ledger_settlement") ? GROUPED : [] };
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

describe("read_agent_spend's declaration (CAP-18b)", () => {
  it("is a GET under kernel:agent_registry.read, a kernel admin's, which no cloud agent reaches", () => {
    const cap = ledger().get(AGENT_LEDGER_NAMES.read_spend)!;
    expect(AGENT_LEDGER_NAMES.read_spend).toBe("read_agent_spend");
    expect(cap.required_scope).toBe("kernel:agent_registry.read");
    expect(KERNEL_AGENT_NAMES.scopes.read_registry).toBe("kernel:agent_registry.read");
    expect(cap.rest).toMatchObject({ method: "GET", path: "/v1/agent-spend" });
    expect(cap.side_effects).toEqual(["read"]);
    expect(cap.data_class).toBe("confidential");
    expect(cap.agent_reachable).toBe(false);
    // `kernel.admin` carries every kernel scope, and its first-party session keeps this one.
    expect(ALL_KERNEL_SCOPES).toContain(KERNEL_SCOPES.AGENT_REGISTRY_READ);
    expect(KERNEL_ORDINARY_CEILING).toContain(KERNEL_SCOPES.AGENT_REGISTRY_READ);
    // The registry's read is an administrator's alone: no service principal may be granted it.
    expect(KERNEL_MACHINE_FORBIDDEN_SCOPES).toContain(KERNEL_SCOPES.AGENT_REGISTRY_READ);
  });

  it("takes a half-open window of at most 367 days, with an optional agent and task", () => {
    const input = ledger().get(AGENT_LEDGER_NAMES.read_spend)!.input as { safeParse(v: unknown): { success: boolean } };
    expect(input.safeParse(WINDOW).success).toBe(true);
    expect(input.safeParse({ ...WINDOW, agent_id: AGENT, task_id: "tsk_a" }).success).toBe(true);
    expect(input.safeParse({ from: WINDOW.to, to: WINDOW.from }).success).toBe(false);
    expect(input.safeParse({ from: WINDOW.from, to: WINDOW.from }).success).toBe(false);
    expect(input.safeParse({ from: "2025-01-01T00:00:00Z", to: "2026-01-04T00:00:00Z" }).success).toBe(false);
    expect(input.safeParse({ ...WINDOW, app: "crm" }).success).toBe(false);
  });
});

describe("read_agent_spend's answer (CAP-18b)", () => {
  it("sums each agent's settled spend per currency, its tasks' beneath it, from settlements alone", async () => {
    const registry = ledger();
    const { invoke, read } = invoker(registry);
    const answer = await invoke(registry.get(AGENT_LEDGER_NAMES.read_spend)!, WINDOW, person([KERNEL_SCOPES.AGENT_REGISTRY_READ]), meta);
    expect(answer).toEqual({
      agents: [
        {
          agent_id: AGENT,
          // Spend outside any task counts in the agent's totals alone.
          totals: [
            { currency: "EUR", settled_micro: 70 },
            { currency: "USD", settled_micro: 4700 },
          ],
          tasks: [
            { task_id: "tsk_a", totals: [{ currency: "EUR", settled_micro: 70 }, { currency: "USD", settled_micro: 3000 }] },
            { task_id: "tsk_b", totals: [{ currency: "USD", settled_micro: 1200 }] },
          ],
        },
        { agent_id: OTHER, totals: [{ currency: "USD", settled_micro: 40 }], tasks: [{ task_id: "tsk_c", totals: [{ currency: "USD", settled_micro: 40 }] }] },
      ],
    });
    const query = read.find((q) => q.text.includes("agent_ledger_settlement"));
    // Settled amounts over the half-open window, never an act's money or a count.
    expect(query?.text).toMatch(/s\.settled_at >= \$1 AND s\.settled_at < \$2 AND r\.kind <> 'act' AND r\.currency <> \$3/);
    expect(query?.values).toEqual([new Date(WINDOW.from), new Date(WINDOW.to), "XXX", null, null]);
  });

  it("refuses a reader without kernel:agent_registry.read, a cloud agent holding it, and a service principal holding it, before any row is read", async () => {
    const registry = ledger();
    const { invoke, read } = invoker(registry);
    const cap = registry.get(AGENT_LEDGER_NAMES.read_spend)!;
    await expect(invoke(cap, WINDOW, person([KERNEL_SCOPES.SPEND_READ, KERNEL_SCOPES.CLOUD_AGENT_MANAGE]), meta)).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(invoke(cap, WINDOW, agent([KERNEL_SCOPES.AGENT_REGISTRY_READ]), meta)).rejects.toMatchObject({ code: "forbidden" });
    await expect(invoke(cap, WINDOW, service([KERNEL_SCOPES.AGENT_REGISTRY_READ]), meta)).rejects.toMatchObject({ code: "forbidden" });
    expect(read.filter((q) => q.text.includes("agent_ledger_settlement"))).toEqual([]);
  });
});

describe("a reservation's task id (CAP-18b)", () => {
  it("is carried by the kernel client's reserve body and taken by the kernel's reserve input", async () => {
    const bodies: unknown[] = [];
    const client = createKernelAgentLedger({
      endpoint: "https://kernel.test/v1/agent-ledger",
      serviceToken: async () => "svc_01",
      logger: { internal: () => undefined },
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ ok: true, reservation_id: "rsv_01JD0000000000000000000000" }), { status: 200 });
      }) as typeof fetch,
    });
    const round = {
      operation_id: "op_01",
      agent_sub: AGENT,
      envelope_id: "env_01",
      app: "crm",
      amount_micro: 10,
      currency: "USD",
      round_deadline: new Date(NOW.getTime() + 60_000),
      correlation_id: "cor_01",
    };
    await client.reserve({ ...round, task_id: "tsk_a" });
    const { amount_micro: _amount, currency: _currency, round_deadline, ...common } = round;
    await client.reserve({ ...common, kind: "sandbox", ceiling_count: 1, wall_clock_deadline: round_deadline, task_id: "tsk_b" });
    await client.reserve(round);
    expect(bodies.map((body) => (body as { task_id?: string }).task_id)).toEqual(["tsk_a", "tsk_b", undefined]);
    const input = ledger().get(AGENT_LEDGER_NAMES.reserve)!.input as { safeParse(v: unknown): { success: boolean } };
    for (const body of bodies) expect(input.safeParse(body).success).toBe(true);
    expect(input.safeParse({ ...(bodies[0] as object), task_id: "" }).success).toBe(false);
  });

  it("is recorded by the in-memory stand-in under 20 concurrent tasks, beside each reservation it booked", async () => {
    const memory = createMemoryAgentLedger({ now: () => NOW });
    memory.setBudget(AGENT, "USD", 1_000_000);
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        memory.reserve({
          operation_id: `op_${String(i)}`,
          agent_sub: AGENT,
          envelope_id: "env_01",
          app: "crm",
          amount_micro: 100,
          currency: "USD",
          round_deadline: new Date(NOW.getTime() + 60_000),
          correlation_id: `cor_${String(i)}`,
          task_id: `tsk_${String(i % 5)}`,
        }),
      ),
    );
    const perTask = new Map<string, number>();
    for (const reservation of memory.reservations()) perTask.set(reservation.task_id ?? "", (perTask.get(reservation.task_id ?? "") ?? 0) + 1);
    expect(Object.fromEntries(perTask)).toEqual({ tsk_0: 4, tsk_1: 4, tsk_2: 4, tsk_3: 4, tsk_4: 4 });
  });

  it("refuses a repeat of one operation id under another task, so the first task keeps its attribution", async () => {
    const memory = createMemoryAgentLedger({ now: () => NOW });
    memory.setBudget(AGENT, "USD", 1_000_000);
    const round = {
      agent_sub: AGENT,
      envelope_id: "env_01",
      app: "crm",
      amount_micro: 100,
      currency: "USD",
      round_deadline: new Date(NOW.getTime() + 60_000),
      correlation_id: "cor_repeat",
    };
    const booked = await memory.reserve({ ...round, operation_id: "op_repeat", task_id: "tsk_first" });
    // The same task's repeat answers the reservation it booked.
    await expect(memory.reserve({ ...round, operation_id: "op_repeat", task_id: "tsk_first" })).resolves.toEqual(booked);
    await expect(memory.reserve({ ...round, operation_id: "op_repeat", task_id: "tsk_second" })).rejects.toMatchObject({ code: "conflict", detail: expect.stringMatching(/^operation_reused:/) as unknown });
    await expect(memory.reserve({ ...round, operation_id: "op_repeat" })).rejects.toMatchObject({ code: "conflict", detail: expect.stringMatching(/^operation_reused:/) as unknown });
    expect(memory.reservations().map((reservation) => [reservation.operation_id, reservation.task_id ?? null])).toEqual([["op_repeat", "tsk_first"]]);
  });
});
