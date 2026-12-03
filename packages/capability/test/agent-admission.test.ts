/**
 * as-fsy.4, the app side of an on-request cloud agent's authority envelope,
 * as a fault-injection suite over the real pipeline and the in-memory
 * envelope port:
 *
 * - the verifier admits `principal_type: "agent"` only with an `envelope_id`,
 *   and copies it onto the context;
 * - admission introspects on every call, nested ones included, and admits
 *   only a capability in the envelope's `<app>.<capability>` set (403,
 *   `out_of_scope`), whose resource type and data class are in the declared
 *   read set (404), and never one some descriptor names as `on_confirm`;
 * - an expired, revoked, paused, demoted or unreachable envelope
 *   refuses with 503, audited `other`;
 * - a token derived from an agent's (an app's own exchange, `sub` the app)
 *   is held to the same envelope;
 * - every row after admission carries `authority_mode` and `envelope_id`.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  AgentTokenRefused,
  Conflict,
  assertAgentDefinitionStages,
  onRequestOutwardIssues,
  Indeterminate,
  NotFound,
  KernelUnreachable,
  Registry,
  admitAgent,
  createInvoker,
  createKernelAgentTokenPort,
  createKernelEnvelopePort,
  createKernelMitigationPort,
  createMemoryAgentTokenPort,
  createMemoryAgentLedger,
  createMemoryEnvelopePort,
  enqueuedIdentity,
  OwnAccountOutwardRefused,
} from "../src/index.js";
import type {
  AgentAuthorityPorts,
  Capability,
  CapabilityRuntimePorts,
  EnvelopeIntrospection,
  InvocationContext,
  MandatePolicy,
  RelationStore,
  VisibilitySession,
} from "../src/index.js";
import { createMemoryEffects, createTestTokens } from "../src/testing.js";
import { descriptor, meta, silentLogger, testContext, testPorts } from "./helpers.js";
import { refundContribution } from "./money-fixture.js";

const ENVELOPE = "env_01K9ENVE0PE000000000000000";
const AGENT = "agt_01K9WATCHER0000000000000";
const REQUESTER = "usr_alice";
const NOW = new Date("2026-05-08T18:54:00.123Z");

function envelope(overrides: Partial<EnvelopeIntrospection> = {}): EnvelopeIntrospection {
  return {
    active: true,
    envelope_id: ENVELOPE,
    agent_sub: AGENT,
    mode: "on_request",
    request_id: "arq_01K9REQ000000000000000000",
    requester_sub: REQUESTER,
    tenant: "default",
    capabilities: ["crm.create_firm", "crm.list_notes"],
    read_set: { resource_types: ["crm.firm"], data_classes: ["internal"] },
    exp: Math.floor(NOW.getTime() / 1000) + 3600,
    paused: false,
    requester_roles: ["crm.user"],
    required_roles: ["crm.user"],
    ...overrides,
  };
}

function agentContext(overrides: Parameters<typeof testContext>[0] = {}) {
  return testContext({
    principal: { sub: AGENT, type: "agent" },
    acting_for: { sub: REQUESTER, type: "user" },
    envelope_id: ENVELOPE,
    ...overrides,
  });
}

function setup(envelopes: EnvelopeIntrospection[] = [envelope()]) {
  const port = createMemoryEnvelopePort(envelopes, { now: () => NOW });
  const authority: AgentAuthorityPorts = {
    envelope: port,
    token: createMemoryAgentTokenPort({ now: () => NOW }),
    ledger: {
      reserve: async () => ({ ok: true, reservation_id: "rsv_unused" }),
      settle: async () => undefined,
      release: async () => undefined,
    },
    inbox: { post: async () => ({ inbox_item_id: "inb_unused" }) },
  };
  const { ports, rec } = testPorts({ agent_authority: authority } as Partial<CapabilityRuntimePorts>);
  const registry = new Registry();
  const create = registry.define(descriptor());
  const notes = registry.define(
    descriptor({
      name: "list_notes",
      title: "List notes",
      summary: "List the notes on a firm.",
      required_scope: "crm:read",
      side_effects: ["read"],
      audit_action: "crm.list_notes",
      resource_type: "crm.note",
      rest: { method: "GET", path: "/v1/notes" },
      idempotency: undefined,
      concurrency: undefined,
      reversal: undefined,
      input: z.strictObject({}),
      output: z.object({ count: z.number() }),
      handler: async () => ({ count: 0 }),
    } as never),
  );
  const invoke = createInvoker(ports, { registry });
  return { port, ports, rec, registry, invoke, create, notes };
}

describe("admitAgent, directly", () => {
  it("refuses an introspection that answers active with a past exp", async () => {
    const registry = new Registry();
    const cap = registry.define(descriptor());
    const state = envelope({ exp: Math.floor(NOW.getTime() / 1000) });
    const authority: AgentAuthorityPorts = {
      envelope: { introspect: async () => ({ ...state }), revoke: async () => undefined },
      token: createMemoryAgentTokenPort({ now: () => NOW }),
      ledger: {
        reserve: async () => ({ ok: true, reservation_id: "rsv_unused" }),
        settle: async () => undefined,
        release: async () => undefined,
      },
      inbox: { post: async () => ({ inbox_item_id: "inb_unused" }) },
    };
    const { ports } = testPorts({ agent_authority: authority } as Partial<CapabilityRuntimePorts>);
    await expect(
      admitAgent({ ports, cap, ctx: agentContext(), correlation_id: meta.correlation_id, registry }),
    ).resolves.toEqual({ kind: "unavailable", reason: "envelope_inactive" });
  });
});

describe("a capability out of agents' reach (IDN-15d)", () => {
  it("refuses it 403 out_of_scope at step 3c to an agent's call, before its handler, and runs it for a person", async () => {
    let ran = 0;
    const { ports, rec } = testPorts();
    const registry = new Registry();
    const cap = registry.define(
      descriptor({
        name: "grant_role",
        audit_action: "crm.grant_role",
        agent_reachable: false,
        handler: async (input: unknown) => {
          ran += 1;
          return { firm: { id: "frm_01", name: (input as { name: string }).name } };
        },
      }),
    );
    const invoke = createInvoker(ports, { registry });
    await expect(invoke(cap, { name: "Northwind" }, agentContext(), meta)).rejects.toMatchObject({ status: 403 });
    expect(rec.rows[0]).toMatchObject({ result: "denied", denied_reason: "out_of_scope" });
    expect(ran).toBe(0);
    await invoke(cap, { name: "Northwind" }, testContext(), { ...meta, request_id: "req_person" });
    expect(ran).toBe(1);
  });
});

describe("an on-request cloud agent's admission (as-fsy.4)", () => {
  it("admits a capability inside the envelope, and its row names the mode and the envelope", async () => {
    const { invoke, create, rec, port } = setup();
    await invoke(create, { name: "Northwind" }, agentContext(), meta);
    expect(port.introspections).toEqual([{ envelope_id: ENVELOPE, correlation_id: meta.correlation_id }]);
    expect(rec.rows).toHaveLength(1);
    expect(rec.rows[0]).toMatchObject({
      result: "success",
      principal: { sub: AGENT, type: "agent" },
      acting_for: { sub: REQUESTER, type: "user" },
      extra: { authority_mode: "on_request", envelope_id: ENVELOPE },
    });
  });

  it("refuses a capability outside the envelope's set with 403, audited out_of_scope", async () => {
    const { invoke, create, rec } = setup([envelope({ capabilities: ["crm.list_notes"] })]);
    await expect(invoke(create, { name: "Northwind" }, agentContext(), meta)).rejects.toMatchObject({ status: 403 });
    expect(rec.rows[0]).toMatchObject({
      result: "denied",
      denied_reason: "out_of_scope",
      extra: { authority_mode: "on_request", envelope_id: ENVELOPE },
    });
  });

  it("answers 404 for a resource type outside the declared read set", async () => {
    const { invoke, notes, rec } = setup();
    await expect(invoke(notes, {}, agentContext(), meta)).rejects.toMatchObject({ status: 404 });
    expect(rec.rows[0]).toMatchObject({ result: "denied", denied_reason: "out_of_scope" });
  });

  it("answers 404 for a data class outside the declared read set", async () => {
    const { invoke, create } = setup([envelope({ read_set: { resource_types: ["crm.firm"], data_classes: ["public"] } })]);
    await expect(invoke(create, { name: "Northwind" }, agentContext(), meta)).rejects.toMatchObject({ status: 404 });
  });

  it("refuses an agent on a capability some descriptor names as on_confirm", async () => {
    const { invoke, create, registry, rec } = setup();
    registry.define(
      descriptor({
        name: "stage_firm",
        title: "Stage a firm",
        summary: "Stage a firm for confirmation.",
        audit_action: "crm.stage_firm",
        rest: { method: "POST", path: "/v1/staged-firms", success: 201 },
        confirmation: { confirmer_role: "crm.admin", four_eyes: false, on_confirm: "create_firm" },
      } as never),
    );
    await expect(invoke(create, { name: "Northwind" }, agentContext(), meta)).rejects.toMatchObject({ status: 403 });
    expect(rec.rows[0]).toMatchObject({ result: "denied", denied_reason: "out_of_scope" });
  });

  it.each([
    ["revoked", { active: false }],
    ["expired", { exp: Math.floor(NOW.getTime() / 1000) - 1 }],
    ["paused", { paused: true }],
    ["demoted", { requester_roles: [] }],
    ["for another agent", { agent_sub: "agt_01K9QTHER00000000000000000" }],
    ["for another requester", { requester_sub: "usr_bob" }],
  ])("refuses an envelope that is %s with 503, audited other", async (_label, change) => {
    const { invoke, create, rec } = setup([envelope(change)]);
    await expect(invoke(create, { name: "Northwind" }, agentContext(), meta)).rejects.toMatchObject({
      code: "service_unavailable",
    });
    expect(rec.rows[0]).toMatchObject({ result: "denied", denied_reason: "other" });
  });

  it("refuses an unknown envelope with 503", async () => {
    const { invoke, create } = setup([]);
    await expect(invoke(create, { name: "Northwind" }, agentContext(), meta)).rejects.toMatchObject({ status: 503 });
  });

  it("fails closed with 503, audited other, when the kernel is unreachable", async () => {
    const { invoke, create, rec, port } = setup();
    port.unreachable = true;
    await expect(invoke(create, { name: "Northwind" }, agentContext(), meta)).rejects.toMatchObject({ status: 503 });
    expect(rec.rows[0]).toMatchObject({ result: "denied", denied_reason: "other" });
    expect(rec.logs).toContainEqual(
      expect.objectContaining({ event: "agent_admission_unavailable", fields: expect.objectContaining({ reason: "kernel_unreachable" }) }),
    );
  });

  it("refuses an agent principal that carries no envelope", async () => {
    const { invoke, create, port } = setup();
    const ctx = testContext({ principal: { sub: AGENT, type: "agent" }, acting_for: { sub: REQUESTER, type: "user" } });
    await expect(invoke(create, { name: "Northwind" }, ctx, meta)).rejects.toMatchObject({ status: 503 });
    expect(port.introspections).toHaveLength(0);
  });

  it("refuses an agent when the invoker has no registry to read on_confirm from", async () => {
    const { ports, create } = setup();
    await expect(createInvoker(ports)(create, { name: "Northwind" }, agentContext(), meta)).rejects.toMatchObject({
      status: 503,
    });
  });

  it("holds a token derived from an agent's, whose sub is the app, to the same envelope", async () => {
    const { invoke, create, rec, port } = setup([envelope({ capabilities: ["crm.list_notes"] })]);
    const derived = testContext({
      principal: { sub: "svc_crm", type: "service" },
      acting_for: { sub: REQUESTER, type: "user" },
      envelope_id: ENVELOPE,
    });
    await expect(invoke(create, { name: "Northwind" }, derived, meta)).rejects.toMatchObject({ status: 403 });
    expect(port.introspections).toHaveLength(1);
    expect(rec.rows[0]).toMatchObject({ extra: { envelope_id: ENVELOPE } });
  });

  it("passes a user with no envelope untouched, without asking the kernel", async () => {
    const { invoke, create, rec, port } = setup();
    await invoke(create, { name: "Northwind" }, testContext(), meta);
    expect(port.introspections).toHaveLength(0);
    expect(rec.rows[0]?.extra).toBeUndefined();
  });

  it("checks a nested ctx.invoke against the same envelope, introspecting again", async () => {
    const { registry, ports, port, rec } = setup([envelope({ capabilities: ["crm.list_notes"] })]);
    const inner = registry.define(
      descriptor({
        name: "rename_firm",
        title: "Rename a firm",
        summary: "Rename a firm.",
        audit_action: "crm.rename_firm",
        rest: { method: "POST", path: "/v1/firm-renames", success: 201 },
      }),
    );
    const outer = registry.define(
      descriptor({
        name: "tidy_firms",
        title: "Tidy firms",
        summary: "Tidy every firm.",
        audit_action: "crm.tidy_firms",
        rest: { method: "POST", path: "/v1/firm-tidies", success: 201 },
        handler: async (_input: unknown, ctx: { invoke: (cap: unknown, input: unknown) => Promise<unknown> }) => {
          await ctx.invoke(inner, { name: "Northwind" });
          return { firm: { id: "frm_01", name: "x" } };
        },
      } as never),
    );
    port.update(ENVELOPE, { capabilities: ["crm.tidy_firms"] });
    const invoke = createInvoker(ports, { registry });
    await expect(invoke(outer, { name: "Northwind" }, agentContext(), meta)).rejects.toMatchObject({ status: 403 });
    expect(port.introspections).toHaveLength(2);
    expect(rec.rows.find((row) => row.action === "crm.rename_firm")).toMatchObject({
      result: "denied",
      denied_reason: "out_of_scope",
      extra: { envelope_id: ENVELOPE },
    });

    port.update(ENVELOPE, { capabilities: ["crm.tidy_firms", "crm.rename_firm"] });
    await invoke(outer, { name: "Northwind" }, agentContext(), { ...meta, request_id: "req_02" });
    expect(port.introspections).toHaveLength(4);
  });

  it("keeps the envelope in what an enqueued job captures (IDN-07)", () => {
    const captured = enqueuedIdentity({ ...agentContext(), correlation_id: "cor_01" });
    expect(captured).toEqual({
      principal_sub: AGENT,
      acting_for_sub: REQUESTER,
      correlation_id: "cor_01",
      scopes: ["crm:firm.create", "crm:read"],
      envelope_id: ENVELOPE,
    });
  });
});

/**
 * as-fsy.9, the rest of `WF-26` for on-request mode: a read reaches only what
 * the requester can see inside the declared read set (`AUTHZ-15a`), and a
 * repeated business operation with a new payload is a conflict, never a
 * second act.
 */
describe("an on-request cloud agent's reads and repeats (as-fsy.9)", () => {
  const ROOM_ID = "0199a5c8-1c2f-7a3b-9d4e-5f6071829300";
  const noopSession: VisibilitySession = { begin: async () => {} };

  /** A read gated on the relations that can see one deal room, inside the envelope and its read set. */
  function roomSetup(related: (subjectSub: string) => boolean) {
    const asked: string[] = [];
    const relations: RelationStore = {
      isRelated: async (args) => {
        asked.push(args.subjectSub);
        return related(args.subjectSub);
      },
    };
    const port = createMemoryEnvelopePort(
      [envelope({ capabilities: ["crm.get_deal_room"], read_set: { resource_types: ["crm.deal_room"], data_classes: ["internal"] } })],
      { now: () => NOW },
    );
    const authority: AgentAuthorityPorts = {
      envelope: port,
      token: createMemoryAgentTokenPort({ now: () => NOW }),
      ledger: { reserve: async () => ({ ok: true, reservation_id: "rsv_unused" }), settle: async () => undefined, release: async () => undefined },
      inbox: { post: async () => ({ inbox_item_id: "inb_unused" }) },
    };
    const { ports, rec } = testPorts({ agent_authority: authority, relations, visibilitySession: noopSession } as Partial<CapabilityRuntimePorts>);
    const registry = new Registry();
    const room = registry.define(
      descriptor({
        name: "get_deal_room",
        title: "Get a deal room",
        summary: "Read one deal room.",
        audit_action: "crm.get_deal_room",
        required_scope: "crm:read",
        side_effects: ["read"],
        resource_type: "crm.deal_room",
        visibility: { resource: "deal_room", relation: ["owner", "member"], id: "deal_room_id" },
        resource_id_path: "deal_room_id",
        rest: { method: "GET", path: "/v1/deal-rooms/{deal_room_id}" },
        idempotency: undefined,
        concurrency: undefined,
        reversal: undefined,
        input: z.strictObject({ deal_room_id: z.uuid() }),
        output: z.object({ id: z.string() }),
        handler: async (input: unknown) => ({ id: (input as { deal_room_id: string }).deal_room_id }),
      } as never),
    );
    return { invoke: createInvoker(ports, { registry }), room, rec, asked };
  }

  it("reads a record the requester can see, asking visibility for the requester and never the agent", async () => {
    const { invoke, room, rec, asked } = roomSetup((sub) => sub === REQUESTER);
    expect(await invoke(room, { deal_room_id: ROOM_ID }, agentContext(), meta)).toEqual({ id: ROOM_ID });
    expect(asked).toEqual([REQUESTER]);
    expect(rec.rows[0]).toMatchObject({ result: "success", extra: { authority_mode: "on_request", envelope_id: ENVELOPE } });
  });

  it("answers 404 for a record inside the read set the requester cannot see, and runs no handler", async () => {
    // Related to the agent alone: the agent's own relations widen nothing.
    const { invoke, room, rec, asked } = roomSetup((sub) => sub === AGENT);
    await expect(invoke(room, { deal_room_id: ROOM_ID }, agentContext(), meta)).rejects.toMatchObject({ code: "not_found", status: 404 });
    expect(asked).toEqual([REQUESTER]);
    expect(rec.rows[0]).toMatchObject({ result: "denied", denied_reason: "out_of_scope" });
  });

  it("refuses a repeated business operation with a new payload as a conflict, and acts once", async () => {
    const { ports, rec, registry } = setup();
    let runs = 0;
    const create = registry.define(
      descriptor({
        name: "open_firm",
        audit_action: "crm.open_firm",
        rest: { method: "POST", path: "/v1/firm-openings", success: 201 },
        handler: async (input: unknown) => {
          runs += 1;
          return { firm: { id: "frm_01", name: (input as { name: string }).name } };
        },
      }),
    );
    const invoke = createInvoker(ports, { registry });
    const port = ports.agent_authority?.envelope as ReturnType<typeof createMemoryEnvelopePort>;
    port.update(ENVELOPE, { capabilities: ["crm.open_firm"] });
    // The agent runtime's business operation id is the act's `CAP-23` key.
    const act = { ...meta, idempotency_key: "tsk_01:r1:c0" };

    await invoke(create, { name: "Northwind" }, agentContext(), act);
    await expect(invoke(create, { name: "Southwind" }, agentContext(), { ...act, request_id: "req_02" })).rejects.toMatchObject({
      code: "conflict",
      status: 409,
    });
    // The same payload under the same operation replays the stored answer, with no second run.
    expect(await invoke(create, { name: "Northwind" }, agentContext(), { ...act, request_id: "req_03" })).toEqual({
      firm: { id: "frm_01", name: "Northwind" },
    });
    expect(runs).toBe(1);
    expect(rec.rows.map((row) => [row.result, row.extra])).toEqual([
      ["success", { authority_mode: "on_request", envelope_id: ENVELOPE, authority_id: "arq_01K9REQ000000000000000000" }],
      ["error", { authority_mode: "on_request", envelope_id: ENVELOPE, authority_id: "arq_01K9REQ000000000000000000" }],
      ["success", { authority_mode: "on_request", envelope_id: ENVELOPE, authority_id: "arq_01K9REQ000000000000000000" }],
    ]);
  });
});

describe("the verifier for a cloud agent's token (as-fsy.3, as-fsy.4)", () => {
  it("admits principal_type agent with an envelope_id, and copies it onto the context", async () => {
    const tokens = await createTestTokens();
    const token = await tokens.mint({
      sub: AGENT,
      principal_type: "agent",
      act: { sub: REQUESTER, principal_type: "user" },
      envelope_id: ENVELOPE,
    });
    const ctx = await tokens.verifier(silentLogger).verify(token, "fresh");
    expect(ctx.principal).toEqual({ sub: AGENT, type: "agent" });
    expect(ctx.acting_for).toEqual({ sub: REQUESTER, type: "user" });
    expect(ctx.envelope_id).toBe(ENVELOPE);
  });

  it("refuses an agent token with no envelope_id, or a malformed one", async () => {
    const tokens = await createTestTokens();
    const verifier = tokens.verifier(silentLogger);
    await expect(verifier.verify(await tokens.mint({ sub: AGENT, principal_type: "agent" }), "fresh")).rejects.toMatchObject({
      code: "invalid_token",
    });
    await expect(
      verifier.verify(await tokens.mint({ sub: AGENT, principal_type: "agent", envelope_id: "../env" }), "fresh"),
    ).rejects.toMatchObject({ code: "invalid_token" });
  });

  it("carries envelope_id on a service token derived from an agent's, and refuses it on a user token", async () => {
    const tokens = await createTestTokens();
    const verifier = tokens.verifier(silentLogger);
    const derived = await tokens.mint({
      sub: "svc_crm",
      principal_type: "service",
      act: { sub: REQUESTER, principal_type: "user" },
      envelope_id: ENVELOPE,
    });
    expect((await verifier.verify(derived, "fresh")).envelope_id).toBe(ENVELOPE);
    await expect(
      verifier.verify(await tokens.mint({ sub: REQUESTER, principal_type: "user", envelope_id: ENVELOPE }), "fresh"),
    ).rejects.toMatchObject({ code: "invalid_token" });
  });

  it("refuses an agent token carrying email, and one past the non-user lifetime", async () => {
    const tokens = await createTestTokens();
    const verifier = tokens.verifier(silentLogger);
    const base = { sub: AGENT, principal_type: "agent", envelope_id: ENVELOPE };
    await expect(verifier.verify(await tokens.mint({ ...base, email: "a@b.test" }), "fresh")).rejects.toMatchObject({
      code: "invalid_token",
    });
    const now = Math.floor(Date.now() / 1000);
    await expect(verifier.verify(await tokens.mint({ ...base, iat: now, exp: now + 600 }), "fresh")).rejects.toMatchObject({
      code: "invalid_token",
    });
  });
});

describe("the kernel clients for the envelope and the per-act token", () => {
  const answer = (status: number, body: unknown): typeof fetch =>
    (async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })) as typeof fetch;

  it("reads an introspection under the app's service token, and posts a revoke", async () => {
    const seen: { url: string; auth: string | null; body: string }[] = [];
    const fetchStub = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seen.push({ url: String(input), auth: headers.get("authorization"), body: String(init?.body) });
      return new Response(JSON.stringify(envelope()), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const port = createKernelEnvelopePort({
      kernel: "https://kernel.test",
      serviceToken: async () => "svc-token",
      logger: silentLogger,
      fetch: fetchStub,
    });
    await expect(port.introspect({ envelope_id: ENVELOPE, correlation_id: "cor_01" })).resolves.toEqual(envelope());
    await port.revoke({ envelope_id: ENVELOPE, reason: "take_over", correlation_id: "cor_01" });
    expect(seen.map((call) => call.url)).toEqual([
      `https://kernel.test/v1/agent-envelopes/${ENVELOPE}/introspect`,
      `https://kernel.test/v1/agent-envelopes/${ENVELOPE}/revoke`,
    ]);
    expect(seen[0]?.auth).toBe("Bearer svc-token");
    expect(JSON.parse(seen[1]?.body ?? "{}")).toEqual({ reason: "take_over" });
  });

  it("throws KernelUnreachable on a 5xx or no answer, and a plain error on a refusal or a malformed answer", async () => {
    const port = (fetchStub: typeof fetch) =>
      createKernelEnvelopePort({
        kernel: "https://kernel.test",
        serviceToken: async () => "svc-token",
        logger: silentLogger,
        fetch: fetchStub,
        timeoutMs: 1000,
      });
    const args = { envelope_id: ENVELOPE, correlation_id: "cor_01" };
    await expect(port(answer(503, {})).introspect(args)).rejects.toBeInstanceOf(KernelUnreachable);
    await expect(
      port((async () => {
        throw new TypeError("connection refused");
      }) as typeof fetch).introspect(args),
    ).rejects.toBeInstanceOf(KernelUnreachable);
    const refused = port(answer(403, {})).introspect(args);
    await expect(refused).rejects.toThrow("status 403");
    await expect(refused).rejects.not.toBeInstanceOf(KernelUnreachable);
    await expect(port(answer(200, { active: true })).introspect(args)).rejects.toThrow("malformed");
  });

  it("exchanges as the cloud agent with the request record, and names a refusal by its code", async () => {
    const forms: URLSearchParams[] = [];
    const fetchStub = (async (_input: string | URL | Request, init?: RequestInit) => {
      forms.push(new URLSearchParams(String(init?.body)));
      return new Response(JSON.stringify({ access_token: "minted", expires_in: 300, token_type: "Bearer" }), { status: 200 });
    }) as typeof fetch;
    const port = createKernelAgentTokenPort({
      tokenEndpoint: "https://kernel.test/token",
      clientSecret: async () => "agent-secret",
      logger: silentLogger,
      fetch: fetchStub,
      now: () => NOW,
    });
    const args = {
      request_id: "arq_01K9REQ000000000000000000",
      envelope_id: ENVELOPE,
      agent_sub: AGENT,
      audience: "https://crm.test",
      correlation_id: "cor_01",
    };
    await expect(port.exchange(args)).resolves.toEqual({
      access_token: "minted",
      exp: Math.floor(NOW.getTime() / 1000) + 300,
    });
    expect(Object.fromEntries(forms[0] ?? [])).toMatchObject({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      client_id: AGENT,
      client_secret: "agent-secret",
      request_id: args.request_id,
      envelope_id: ENVELOPE,
      resource: "https://crm.test",
    });

    const refusing = createKernelAgentTokenPort({
      tokenEndpoint: "https://kernel.test/token",
      clientSecret: async () => "agent-secret",
      logger: silentLogger,
      fetch: answer(400, { error: "invalid_grant", error_description: "The request record has ended." }),
    });
    await expect(refusing.exchange(args)).rejects.toEqual(new AgentTokenRefused(400, "invalid_grant"));
    const down = createKernelAgentTokenPort({
      tokenEndpoint: "https://kernel.test/token",
      clientSecret: async () => "agent-secret",
      logger: silentLogger,
      fetch: answer(502, {}),
      timeoutMs: 1000,
    });
    await expect(down.exchange(args)).rejects.toBeInstanceOf(KernelUnreachable);
  });
});

const GRANTOR = "usr_grantor";
const MANDATE = "mdt_01K9MANDATE00000000000000";
const REPLACEMENT = "mdt_01K9REPLACE00000000000000";
const BOUNDS = { max_names: 1 };

/** A mandatable `create_firm`: within while the name's word count is at most the entry's `max_names`. */
function mandatable(overrides: Partial<Capability<z.ZodType, z.ZodType>> = {}): Capability<z.ZodType, z.ZodType> {
  const policy: MandatePolicy<{ name: string }> = {
    bounds: { type: "object", properties: { max_names: { type: "integer" } } },
    evaluate: (input, entry) =>
      input.name.split(" ").length <= Number(entry.bounds["max_names"])
        ? { within: true, reserve: { amounts: [{ currency: "USD", amount_micro: 500 }], count: 1, exposure_micro: 500 } }
        : { within: false, reason: "more names than the entry allows" },
    compare: (old, next) => {
      const [a, b] = [Number(old["max_names"]), Number(next["max_names"])];
      return b < a ? "narrower" : b === a ? "equal" : "wider";
    },
  };
  return descriptor({ mandate_policy: policy as MandatePolicy, ...overrides });
}

function mandatedEnvelope(overrides: Partial<EnvelopeIntrospection> = {}): EnvelopeIntrospection {
  return envelope({
    mode: "mandated",
    request_id: MANDATE,
    requester_sub: GRANTOR,
    authority_id: MANDATE,
    accountable_sub: GRANTOR,
    accountable_roles: ["crm.manager"],
    requester_roles: ["crm.manager"],
    required_roles: ["crm.manager"],
    capabilities: ["crm.create_firm", "crm.list_notes"],
    entries: [{ capability: "crm.create_firm", bounds: BOUNDS, targets: [], slots: [], mitigation: [] }],
    mandate: { id: MANDATE, state: "active", not_before: Math.floor(NOW.getTime() / 1000) - 60, not_after: 4_102_444_800 },
    ...overrides,
  });
}

/** A mandated agent's world: the envelope port, an in-memory full ledger with the mandate and budgets, and effects. */
function mandatedSetup(options: { envelope?: EnvelopeIntrospection; cap?: Capability<z.ZodType, z.ZodType>; effects?: ReturnType<typeof createMemoryEffects> } = {}) {
  const port = createMemoryEnvelopePort([options.envelope ?? mandatedEnvelope()], { now: () => NOW });
  const ledger = createMemoryAgentLedger({ now: () => NOW });
  for (const id of [MANDATE, REPLACEMENT]) {
    ledger.setMandate({
      id,
      chain_id: MANDATE,
      grantor_sub: GRANTOR,
      agent_ids: [AGENT],
      state: "active",
      not_before: new Date(NOW.getTime() - 60_000),
      chain_not_before: new Date(NOW.getTime() - 60_000),
      not_after: new Date(NOW.getTime() + 86_400_000),
      caps: [{ window: "mandate_life", count: 10 }],
    });
  }
  for (const [kind, subject] of [["grantor", GRANTOR], ["organisation", "default"]] as const) {
    ledger.setAgentBudget({ kind, subject, window_kind: "utc_day", currency: "USD", limit_micro: 1_000_000, limit_count: null });
    ledger.setAgentBudget({ kind, subject, window_kind: "utc_day", currency: "XXX", limit_micro: null, limit_count: 100 });
  }
  const effects = options.effects ?? createMemoryEffects();
  const authority: AgentAuthorityPorts = {
    envelope: port,
    token: createMemoryAgentTokenPort({ now: () => NOW }),
    ledger,
    inbox: { post: async () => ({ inbox_item_id: "inb_unused" }) },
  };
  const { ports, rec } = testPorts({ agent_authority: authority, effects } as Partial<CapabilityRuntimePorts>);
  const registry = new Registry();
  const seen: { within?: boolean; mandate_id?: string }[] = [];
  const create = registry.define(
    options.cap ??
      mandatable({
        handler: async (input: unknown, ctx: InvocationContext) => {
          seen.push({ ...ctx.mandate });
          await ctx.dispatch({ provider: "mailer", target: "frm_01", idempotency_key: `welcome:${ctx.idempotency_key ?? ""}` });
          return { firm: { id: "frm_01", name: (input as { name: string }).name } };
        },
      }),
  );
  const invoke = createInvoker(ports, { registry });
  const context = agentContext({ acting_for: { sub: GRANTOR, type: "user" } });
  return { port, ledger, effects, ports, rec, registry, create, invoke, context, seen };
}

describe("the kernel client for the mitigation drain (CAP-31c)", () => {
  const recording = (answers: { status: number; body: unknown }[]) => {
    const seen: { url: string; method: string; auth: string | null; body: string | undefined }[] = [];
    const fetchStub = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({
        url: String(input),
        method: init?.method ?? "GET",
        auth: new Headers(init?.headers).get("authorization"),
        body: init?.body === undefined ? undefined : String(init.body),
      });
      const next = answers.shift() ?? { status: 500, body: {} };
      return new Response(JSON.stringify(next.body), { status: next.status, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const port = createKernelMitigationPort({ kernel: "https://kernel.test", serviceToken: async () => "svc-token", logger: silentLogger, fetch: fetchStub, timeoutMs: 1000 });
    return { port, seen };
  };
  const open = { reservation_id: "rsv_01", agent_id: AGENT, capabilities: ["crm.release_slot"], target: { resource_type: "crm.slot", id: "slot_1" } };

  it("reads list_mandates in the drain's states and opens a mitigation envelope, under the app's service token", async () => {
    const { port, seen } = recording([
      { status: 200, body: { items: [{ id: "mdt_01", grantor_sub: GRANTOR, state: "revoked", open_mitigations: [open], grant: {} }, { id: "mdt_02", grantor_sub: GRANTOR, state: "active" }], page: 1, page_size: 50, total_items: 2 } },
      { status: 201, body: { envelope_id: "env_mit", mode: "mandated", authority_id: "mdt_01", capabilities: ["crm.release_slot"], read_set: { resource_types: [], data_classes: [] }, expires_at: "2026-11-03T10:00:00.000Z" } },
    ]);
    await expect(port.listMandates({ states: ["expired", "revoked"], page: 1, page_size: 50, correlation_id: "cor_01" })).resolves.toEqual({
      items: [
        { id: "mdt_01", grantor_sub: GRANTOR, state: "revoked", open_mitigations: [open] },
        { id: "mdt_02", grantor_sub: GRANTOR, state: "active" },
      ],
      total_items: 2,
    });
    await expect(port.openMitigationEnvelope({ reservation_id: "rsv_01", correlation_id: "cor_01" })).resolves.toEqual({
      envelope_id: "env_mit",
      expires_at: "2026-11-03T10:00:00.000Z",
    });
    expect(seen.map((call) => [call.method, call.url])).toEqual([
      ["GET", "https://kernel.test/v1/mandates?state=expired%2Crevoked&page=1&page_size=50"],
      ["POST", "https://kernel.test/v1/agent-envelopes/mitigation"],
    ]);
    expect(seen.every((call) => call.auth === "Bearer svc-token")).toBe(true);
    expect(JSON.parse(seen[1]?.body ?? "{}")).toEqual({ reservation_id: "rsv_01" });
  });

  it("throws Conflict on a closed mitigation, NotFound on one the kernel refuses this app, KernelUnreachable on a 5xx, and a plain error on another refusal or a malformed answer", async () => {
    const args = { reservation_id: "rsv_01", correlation_id: "cor_01" };
    await expect(recording([{ status: 409, body: {} }]).port.openMitigationEnvelope(args)).rejects.toBeInstanceOf(Conflict);
    await expect(recording([{ status: 503, body: {} }]).port.openMitigationEnvelope(args)).rejects.toBeInstanceOf(KernelUnreachable);
    // A 404 is permanent: the drain hands it off instead of retrying every run.
    await expect(recording([{ status: 404, body: {} }]).port.openMitigationEnvelope(args)).rejects.toBeInstanceOf(NotFound);
    const refused = recording([{ status: 403, body: {} }]).port.openMitigationEnvelope(args);
    await expect(refused).rejects.toThrow("status 403");
    await expect(refused).rejects.not.toBeInstanceOf(KernelUnreachable);
    const list = { states: ["revoked" as const], page: 1, page_size: 50, correlation_id: "cor_01" };
    await expect(recording([{ status: 200, body: { items: [{ id: "mdt_01" }] } }]).port.listMandates(list)).rejects.toThrow("malformed");
    await expect(recording([{ status: 502, body: {} }]).port.listMandates(list)).rejects.toBeInstanceOf(KernelUnreachable);
  });

  it.each([
    ["a mitigation envelope's scope, so the live check reads it as one", { mitigation: { reservation_id: "rsv_01", capabilities: ["crm.release_slot"], target: { resource_type: "crm.slot", id: "slot_1" } } }],
    ["the agent's sponsor and maintainer (IDN-13)", { sponsor_sub: "usr_sponsor", maintainer_sub: "usr_maintainer" }],
  ] as [string, Partial<EnvelopeIntrospection>][])("keeps %s through introspection", async (_label, fields) => {
    const port = createKernelEnvelopePort({
      kernel: "https://kernel.test",
      serviceToken: async () => "svc-token",
      logger: silentLogger,
      fetch: (async () => new Response(JSON.stringify(envelope(fields)), { status: 200 })) as typeof fetch,
    });
    const read = await port.introspect({ envelope_id: ENVELOPE, correlation_id: "cor_01" });
    for (const [field, value] of Object.entries(fields)) expect(read[field as keyof EnvelopeIntrospection]).toEqual(value);
  });
});

describe("a mandated cloud agent's acts (as-8wp.5, AUTHZ-15b)", () => {
  it("runs an act inside its entry's bounds without confirmation, reserving it as an act under its business operation", async () => {
    const { invoke, create, context, ledger, effects, rec, seen } = mandatedSetup();
    const act = { ...meta, idempotency_key: "bop:tsk_01:4:0" };
    const told: boolean[] = [];
    await invoke(create, { name: "Northwind" }, context, { ...act, onMandatedAct: ({ within }) => void told.push(within) });
    expect(told).toEqual([true]);
    const [reservation] = ledger.reservations();
    expect(seen).toEqual([{ mandate_id: MANDATE, within: true, not_after: new Date(4_102_444_800_000), reservation_id: reservation?.reservation_id }]);
    expect(effects.sent).toHaveLength(1);
    expect(reservation).toMatchObject({ kind: "act", operation_id: "bop:tsk_01:4:0", count: 1, state: "settled", mandate_chain_id: MANDATE });
    // `AUD-06f`: acting for the grantor, the row names the mode and the mandate.
    expect(rec.rows[0]).toMatchObject({
      result: "success",
      acting_for: { sub: GRANTOR, type: "user" },
      extra: { authority_mode: "mandated", envelope_id: ENVELOPE, authority_id: MANDATE },
    });
    // The same operation with another payload is the ledger's 409, never a second act.
    await expect(invoke(create, { name: "Southwind" }, context, { ...act, request_id: "req_02" })).rejects.toMatchObject({ status: 409 });
    expect(ledger.reservations()).toHaveLength(1);
  });

  it("refuses a mitigation act on a record when its mitigation names no target, which would reach every record (CAP-31c)", async () => {
    const untargeted = mandatedEnvelope({ mitigation: { reservation_id: "rsv_01", capabilities: ["crm.create_firm"] } });
    const onRecord = mandatedSetup({ envelope: untargeted, cap: descriptor({ resource_id_path: "name" }) });
    await expect(onRecord.invoke(onRecord.create, { name: "Northwind" }, onRecord.context, meta)).rejects.toMatchObject({ status: 403 });
    expect(onRecord.rec.rows[0]).toMatchObject({ result: "denied", denied_reason: "out_of_scope" });
  });

  it("runs a mitigation act whose grantor has since lost a required role, so the cleanup is never held for good (CAP-31c)", async () => {
    const demoted = mandatedEnvelope({
      accountable_roles: [],
      requester_roles: [],
      mandate: { id: MANDATE, state: "expired", not_before: 0, not_after: 4_102_444_800 },
      mitigation: { reservation_id: "rsv_01", capabilities: ["crm.create_firm"] },
    });
    const { invoke, create, context, rec } = mandatedSetup({ envelope: demoted });
    await invoke(create, { name: "Northwind" }, context, meta);
    expect(rec.rows[0]).toMatchObject({ result: "success" });
  });

  it("settles an act whose unobserved effect no held-effect store kept, rather than hold its reservation forever (DATA-14)", async () => {
    const effects = createMemoryEffects({
      send: async (effect) => {
        throw new Indeterminate({ provider: effect.provider, idempotency_key: effect.idempotency_key });
      },
    });
    const { invoke, create, context, ledger, rec } = mandatedSetup({ effects });
    await invoke(create, { name: "Northwind" }, context, { ...meta, idempotency_key: "bop:tsk_01:4:0" }).catch(() => undefined);
    expect(effects.sent).toHaveLength(1);
    expect(ledger.reservations()).toMatchObject([{ kind: "act", state: "settled", indeterminate: false }]);
    expect(rec.logs.some((line) => line.event === "effect_outcome_record_failed" && line.fields["outcome"] === "indeterminate")).toBe(true);
  });

  it("reports a replayed in-bounds act within its bounds, as its first run was, not staged (CAP-31)", async () => {
    const { invoke, create, context, ledger } = mandatedSetup();
    const act = { ...meta, idempotency_key: "bop:tsk_01:4:0" };
    const told: boolean[] = [];
    await invoke(create, { name: "Northwind" }, context, { ...act, onMandatedAct: ({ within }) => void told.push(within) });
    await invoke(create, { name: "Northwind" }, context, { ...act, request_id: "req_replay", onMandatedAct: ({ within }) => void told.push(within) });
    expect(told).toEqual([true, true]);
    expect(ledger.reservations()).toHaveLength(1);
  });

  it("refuses an act outside its entry's bounds 403 out_of_scope when the capability declares no confirmation, and never runs it", async () => {
    const { invoke, create, context, ledger, effects, rec, seen } = mandatedSetup();
    await expect(invoke(create, { name: "North Wind Trading" }, context, { ...meta, idempotency_key: "bop:tsk_01:4:0" })).rejects.toMatchObject({
      status: 403,
    });
    expect(seen).toEqual([]);
    expect(effects.sent).toHaveLength(0);
    expect(ledger.reservations()).toHaveLength(0);
    expect(rec.rows[0]).toMatchObject({ result: "denied", denied_reason: "out_of_scope" });
  });

  it("stages an act outside its entry's bounds for the grantor when the capability declares confirmation", async () => {
    const seen: unknown[] = [];
    const cap = mandatable({
      confirmation: { confirmer_role: "crm.manager", four_eyes: true, on_confirm: "settle_firm" },
      handler: async (input: unknown, ctx: InvocationContext) => {
        seen.push({ ...ctx.mandate });
        return { firm: { id: "frm_01", name: (input as { name: string }).name } };
      },
    });
    const { invoke, create, context, ledger } = mandatedSetup({ cap });
    const told: boolean[] = [];
    await invoke(create, { name: "North Wind Trading" }, context, { ...meta, idempotency_key: "bop:tsk_01:4:0", onMandatedAct: ({ within }) => void told.push(within) });
    expect(told).toEqual([false]);
    expect(seen).toEqual([{ mandate_id: MANDATE, within: false, not_after: new Date(4_102_444_800_000) }]);
    expect(ledger.reservations()).toHaveLength(0);
  });

  it("refuses a capability with no mandate_policy, or one no entry covers, 403", async () => {
    const plain = mandatedSetup({ cap: descriptor() });
    await expect(plain.invoke(plain.create, { name: "Northwind" }, plain.context, meta)).rejects.toMatchObject({ status: 403 });
    const uncovered = mandatedSetup({ envelope: mandatedEnvelope({ entries: [] }) });
    await expect(uncovered.invoke(uncovered.create, { name: "Northwind" }, uncovered.context, meta)).rejects.toMatchObject({ status: 403 });
  });

  it.each([
    ["before its mandate begins", { mandate: { id: MANDATE, state: "active" as const, not_before: Math.floor(NOW.getTime() / 1000) + 3600, not_after: 4_102_444_800 } }],
    ["whose mandate was revoked", { mandate: { id: MANDATE, state: "revoked" as const, not_before: 0, not_after: 4_102_444_800 } }],
    ["whose mandate expired", { mandate: { id: MANDATE, state: "expired" as const, not_before: 0, not_after: 4_102_444_800 } }],
    ["whose grantor was demoted below required_roles", { accountable_roles: [] }],
    ["acting for another than its grantor", { accountable_sub: "usr_bob" }],
  ])("refuses an act %s with 503, audited other", async (_label, change) => {
    const { invoke, create, context, rec } = mandatedSetup({ envelope: mandatedEnvelope(change) });
    await expect(invoke(create, { name: "Northwind" }, context, { ...meta, idempotency_key: "bop:tsk_01:4:0" })).rejects.toMatchObject({
      code: "service_unavailable",
    });
    expect(rec.rows[0]).toMatchObject({ result: "denied", denied_reason: "other" });
  });

  it("refuses an act one second past its mandate's not_after with 503, its state still active before the tick runs (IDN-15)", async () => {
    const lapsed = { id: MANDATE, state: "active" as const, not_before: 0, not_after: Math.floor(NOW.getTime() / 1000) - 1 };
    const { invoke, create, context, rec, ledger, effects } = mandatedSetup({ envelope: mandatedEnvelope({ mandate: lapsed }) });
    await expect(invoke(create, { name: "Northwind" }, context, { ...meta, idempotency_key: "bop:tsk_01:4:0" })).rejects.toMatchObject({
      code: "service_unavailable",
    });
    expect(rec.rows[0]).toMatchObject({ result: "denied", denied_reason: "other" });
    expect(ledger.reservations()).toEqual([]);
    expect(effects.sent).toEqual([]);
  });

  it("runs a mitigation envelope's act past its mandate's not_after, which ends no mitigation (CAP-31c)", async () => {
    const lapsed = mandatedEnvelope({
      mandate: { id: MANDATE, state: "active", not_before: 0, not_after: Math.floor(NOW.getTime() / 1000) - 1 },
      mitigation: { reservation_id: "rsv_01", capabilities: ["crm.create_firm"] },
    });
    const { invoke, create, context, rec } = mandatedSetup({ envelope: lapsed });
    await invoke(create, { name: "Northwind" }, context, meta);
    expect(rec.rows[0]).toMatchObject({ result: "success" });
  });

  it("refuses a mitigation refund with no mandate entry of its own, or no mandate to book under, so no money moves uncapped (CAP-18c, CAP-31c)", async () => {
    const registry = new Registry();
    const cap = registry.define(refundContribution());
    const refund = "crm.refund_contribution";
    const entry = { capability: refund, bounds: {}, targets: [], slots: [], mitigation: [] };
    const ended = mandatedEnvelope({
      capabilities: [refund],
      read_set: { resource_types: ["funding.purchase_request"], data_classes: ["internal"] },
      mandate: { id: MANDATE, state: "expired", not_before: 0, not_after: 4_102_444_800 },
      mitigation: { reservation_id: "rsv_01", capabilities: [refund], target: { resource_type: "funding.purchase_request", id: "pr_1" } },
      entries: [entry],
    });
    const { mandate: _unbound, ...noMandate } = ended;
    const admit = async (state: EnvelopeIntrospection) => {
      const authority: AgentAuthorityPorts = {
        envelope: { introspect: async () => ({ ...state }), revoke: async () => undefined },
        token: createMemoryAgentTokenPort({ now: () => NOW }),
        ledger: { reserve: async () => ({ ok: true, reservation_id: "rsv_unused" }), settle: async () => undefined, release: async () => undefined },
        inbox: { post: async () => ({ inbox_item_id: "inb_unused" }) },
      };
      const { ports } = testPorts({ agent_authority: authority } as Partial<CapabilityRuntimePorts>);
      const ctx = agentContext({ acting_for: { sub: GRANTOR, type: "user" } });
      return (await admitAgent({ ports, cap, ctx, correlation_id: meta.correlation_id, registry, resource_id: "pr_1" })).kind;
    };
    await expect(admit(ended)).resolves.toBe("admitted");
    await expect(admit({ ...ended, entries: [] })).resolves.toBe("denied");
    await expect(admit(noMandate)).resolves.toBe("denied");
  });

  it("refuses the memory ledger's reserve under a mandate one second past not_after, its state still active (IDN-15)", async () => {
    const ledger = createMemoryAgentLedger({ now: () => NOW });
    ledger.setMandate({
      id: MANDATE,
      chain_id: MANDATE,
      grantor_sub: GRANTOR,
      agent_ids: [AGENT],
      state: "active",
      not_before: new Date(NOW.getTime() - 60_000),
      chain_not_before: new Date(NOW.getTime() - 60_000),
      not_after: new Date(NOW.getTime() - 1000),
      caps: [{ window: "mandate_life", count: 10 }],
    });
    await expect(
      ledger.reserve({
        kind: "act",
        operation_id: "bop:tsk_01:4:0",
        agent_sub: AGENT,
        envelope_id: ENVELOPE,
        app: "crm",
        capability: "crm.create_firm",
        correlation_id: "cor_01",
        mandate_id: MANDATE,
        payload_hash: "c".repeat(64),
        amounts: [],
        count: 1,
        exposure_micro: 0,
        effect_deadline: new Date(NOW.getTime() + 60_000),
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("keeps a running envelope under a narrower replacement, booking under the replacement", async () => {
    const replaced = mandatedEnvelope({
      mandate: {
        id: MANDATE,
        state: "replaced",
        not_before: 0,
        not_after: 4_102_444_800,
        replacement: { id: REPLACEMENT, state: "active", entries: [{ capability: "crm.create_firm", bounds: { max_names: 1 }, targets: [], slots: [], mitigation: [] }] },
      },
    });
    const { invoke, create, context, ledger, port, seen } = mandatedSetup({ envelope: replaced });
    await invoke(create, { name: "Northwind" }, context, { ...meta, idempotency_key: "bop:tsk_01:4:0" });
    expect(seen).toEqual([{ mandate_id: REPLACEMENT, within: true, not_after: new Date(4_102_444_800_000), reservation_id: ledger.reservations()[0]?.reservation_id }]);
    expect(ledger.reservations()[0]).toMatchObject({ kind: "act", mandate_chain_id: MANDATE });
    expect(port.revocations).toEqual([]);
  });

  it("ends a running envelope replaced_wider when a replacement's entry is wider, and refuses the act with 503", async () => {
    const replaced = mandatedEnvelope({
      mandate: {
        id: MANDATE,
        state: "replaced",
        not_before: 0,
        not_after: 4_102_444_800,
        replacement: { id: REPLACEMENT, state: "active", entries: [{ capability: "crm.create_firm", bounds: { max_names: 3 }, targets: [], slots: [], mitigation: [] }] },
      },
    });
    const { invoke, create, context, port, seen } = mandatedSetup({ envelope: replaced });
    await expect(invoke(create, { name: "Northwind" }, context, { ...meta, idempotency_key: "bop:tsk_01:4:0" })).rejects.toMatchObject({
      code: "service_unavailable",
    });
    expect(seen).toEqual([]);
    expect(port.revocations).toMatchObject([{ envelope_id: ENVELOPE, reason: "replaced_wider" }]);
  });

  it("refuses an act the ledger cannot book 429, so the task hands off", async () => {
    const { invoke, create, context, ledger, effects } = mandatedSetup();
    ledger.setAgentBudget({ kind: "grantor", subject: GRANTOR, window_kind: "utc_day", currency: "XXX", limit_micro: null, limit_count: 0 });
    await expect(invoke(create, { name: "Northwind" }, context, { ...meta, idempotency_key: "bop:tsk_01:4:0" })).rejects.toMatchObject({ status: 429 });
    expect(effects.sent).toHaveLength(0);
  });
});

const SPONSOR = "usr_sponsor";

function ownAccountEnvelope(overrides: Partial<EnvelopeIntrospection> = {}): EnvelopeIntrospection {
  return envelope({
    mode: "own_account",
    request_id: AGENT,
    requester_sub: SPONSOR,
    authority_id: AGENT,
    accountable_sub: SPONSOR,
    accountable_roles: [],
    requester_roles: [],
    required_roles: [],
    capabilities: ["crm.prune_note", "crm.post_note", "crm.create_firm"],
    read_set: { resource_types: ["crm.note", "crm.firm"], data_classes: ["internal"] },
    ...overrides,
  });
}

describe("an own-account cloud agent's acts (as-8wp.5, AUTHZ-15c)", () => {
  function ownSetup() {
    const port = createMemoryEnvelopePort([ownAccountEnvelope()], { now: () => NOW });
    const effects = createMemoryEffects();
    const authority: AgentAuthorityPorts = {
      envelope: port,
      token: createMemoryAgentTokenPort({ now: () => NOW }),
      ledger: { reserve: async () => ({ ok: true, reservation_id: "rsv_unused" }), settle: async () => undefined, release: async () => undefined },
      inbox: { post: async () => ({ inbox_item_id: "inb_unused" }) },
    };
    const { ports, rec } = testPorts({ agent_authority: authority, effects } as Partial<CapabilityRuntimePorts>);
    const registry = new Registry();
    const runs: string[] = [];
    // The records are in memory: the owner check on the returned record is the gate (`AUTHZ-10`).
    ports.visibilitySession = { begin: async () => undefined };
    const owned = {
      visibility: { owner: "owner_sub" },
      resource_type: "crm.note",
      idempotency: undefined,
      output: z.object({ id: z.string(), owner_sub: z.string() }),
    } as const;
    const prune = registry.define(
      descriptor({
        ...owned,
        name: "prune_note",
        title: "Prune a note",
        summary: "Prune a note the caller owns.",
        audit_action: "crm.prune_note",
        rest: { method: "POST", path: "/v1/notes/prune", success: 200 },
        handler: async (_input: unknown, ctx: InvocationContext) => {
          runs.push(`prune for ${ctx.acting_for.sub}`);
          return { id: "nte_01", owner_sub: AGENT };
        },
      } as never),
    );
    const post = registry.define(
      descriptor({
        ...owned,
        name: "post_note",
        title: "Post a note",
        summary: "Send a note the caller owns.",
        audit_action: "crm.post_note",
        rest: { method: "POST", path: "/v1/notes/post", success: 200 },
        handler: async (_input: unknown, ctx: InvocationContext) => {
          runs.push("post");
          await ctx.dispatch({ provider: "mailer", target: "nte_01", idempotency_key: "note:nte_01" });
          return { id: "nte_01", owner_sub: AGENT };
        },
      } as never),
    );
    const create = registry.define(descriptor());
    const invoke = createInvoker(ports, { registry });
    // No `act`: the agent acts for itself (`AUD-06f`).
    const context = agentContext({ acting_for: { sub: AGENT, type: "agent" } });
    return { port, effects, rec, prune, post, create, invoke, context, runs };
  }

  it("runs an act on a record whose owner relation names the agent, acting for the agent itself", async () => {
    const { invoke, prune, context, rec, runs } = ownSetup();
    await invoke(prune, { name: "nte_01" }, context, meta);
    expect(runs).toEqual([`prune for ${AGENT}`]);
    expect(rec.rows[0]).toMatchObject({
      result: "success",
      acting_for: { sub: AGENT, type: "agent" },
      extra: { authority_mode: "own_account", envelope_id: ENVELOPE, authority_id: AGENT },
    });
  });

  it("refuses an act that stages an effect 403 out_of_scope, rolls it back and sends nothing", async () => {
    const { invoke, post, context, rec, effects } = ownSetup();
    const refused = invoke(post, { name: "nte_01" }, context, meta);
    await expect(refused).rejects.toBeInstanceOf(OwnAccountOutwardRefused);
    await expect(refused).rejects.toMatchObject({ status: 403 });
    expect(effects.sent).toHaveLength(0);
    expect(effects.staged).toHaveLength(0);
    expect(rec.rows.at(-1)).toMatchObject({ result: "denied", denied_reason: "out_of_scope" });
  });

  it("answers indeterminate, not 403, when an outcome nobody observed came before the outward refusal (ERR-03a, AUD-17)", async () => {
    const { ports, rec } = testPorts({
      agent_authority: {
        envelope: createMemoryEnvelopePort([ownAccountEnvelope()], { now: () => NOW }),
        token: createMemoryAgentTokenPort({ now: () => NOW }),
        ledger: { reserve: async () => ({ ok: true, reservation_id: "rsv_unused" }), settle: async () => undefined, release: async () => undefined },
        inbox: { post: async () => ({ inbox_item_id: "inb_unused" }) },
      },
      effects: createMemoryEffects(),
    } as Partial<CapabilityRuntimePorts>);
    ports.visibilitySession = { begin: async () => undefined };
    const STRIPE = { provider: "stripe", idempotency_key: "note:nte_01:1" };
    const registry = new Registry();
    const post = registry.define(
      descriptor({
        visibility: { owner: "owner_sub" },
        resource_type: "crm.note",
        idempotency: undefined,
        output: z.object({ id: z.string(), owner_sub: z.string() }),
        name: "post_note",
        title: "Post a note",
        summary: "Send a note the caller owns.",
        audit_action: "crm.post_note",
        rest: { method: "POST", path: "/v1/notes/post", success: 200 },
        handler: async (_input: unknown, ctx: InvocationContext) => {
          (ctx as unknown as { markIndeterminate: (ref: typeof STRIPE) => void }).markIndeterminate(STRIPE);
          // The handler catches the refusal; the pipeline still refuses the act.
          await ctx.dispatch({ provider: "mailer", target: "nte_01", idempotency_key: "note:nte_01" }).catch(() => undefined);
          return { id: "nte_01", owner_sub: AGENT };
        },
      } as never),
    );
    const refused = createInvoker(ports, { registry })(post, { name: "nte_01" }, agentContext({ acting_for: { sub: AGENT, type: "agent" } }), meta);
    await expect(refused).rejects.toBeInstanceOf(Indeterminate);
    await expect(refused).rejects.toMatchObject({ code: "indeterminate", status: 504 });
    expect(rec.rows).toHaveLength(1);
    expect(rec.rows[0]).toMatchObject({ result: "indeterminate", error_code: "indeterminate", external: STRIPE });
    expect(rec.units.at(-1)?.ended).toBe("rollback");
  });

  it("refuses a capability with no owner relation 403, and one acting for a person 503", async () => {
    const { invoke, create, context } = ownSetup();
    await expect(invoke(create, { name: "Northwind" }, context, meta)).rejects.toMatchObject({ status: 403 });
    const own = ownSetup();
    await expect(own.invoke(own.prune, { name: "nte_01" }, agentContext({ acting_for: { sub: SPONSOR, type: "user" } }), meta)).rejects.toMatchObject({
      code: "service_unavailable",
    });
  });
});

describe("the per-act exchange by mode (IDN-14c, IDN-14d)", () => {
  it("presents the mandate when mandated and the envelope alone in own account", async () => {
    const forms: URLSearchParams[] = [];
    const port = createKernelAgentTokenPort({
      tokenEndpoint: "https://kernel.test/token",
      clientSecret: async () => "agent-secret",
      logger: silentLogger,
      fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
        forms.push(new URLSearchParams(String(init?.body)));
        return new Response(JSON.stringify({ access_token: "minted", expires_in: 300 }), { status: 200 });
      }) as typeof fetch,
      now: () => NOW,
    });
    const base = { envelope_id: ENVELOPE, agent_sub: AGENT, audience: "https://crm.test", correlation_id: "cor_01" };
    await port.exchange({ ...base, mandate_id: MANDATE });
    await port.exchange(base);
    expect(forms[0]?.get("mandate_id")).toBe(MANDATE);
    expect(forms[0]?.has("request_id")).toBe(false);
    expect(forms[1]?.has("mandate_id")).toBe(false);
    expect(forms[1]?.has("request_id")).toBe(false);
  });
});

describe("an on-request definition's outward capabilities (SEC-21f)", () => {
  const outward = (name: string, confirmation?: Capability<z.ZodType, z.ZodType>["confirmation"]) =>
    descriptor({ name, audit_action: `crm.${name}`, rest: { method: "POST", path: `/v1/${name}` }, side_effects: ["write", "external"], ...(confirmation === undefined ? {} : { confirmation }) });
  const registry = () => {
    const r = new Registry();
    r.define(outward("send_offer"));
    r.define(outward("send_quote", { confirmer_role: "crm.manager", four_eyes: false, on_confirm: "settle_quote" }));
    // Outward, unconfirmed, and offered to no agent: the confirm path itself.
    r.define(outward("settle_quote"));
    r.define(descriptor({ name: "list_firms", audit_action: "crm.list_firms", rest: { method: "GET", path: "/v1/list_firms" }, side_effects: ["read"] }));
    return r;
  };
  const definition = (offered: string[], modes: ("on_request" | "mandated")[] = ["on_request"]) => ({
    name: "closer",
    app: "crm",
    offered_capabilities: offered,
    authority_modes: modes,
  });

  it("refuses an on-request definition offering an outward capability with no confirmation, judging only what it offers", () => {
    expect(onRequestOutwardIssues(definition(["crm.send_offer", "crm.send_quote", "crm.list_firms"]), registry())).toEqual([
      expect.stringContaining("crm.send_offer"),
    ]);
    expect(() => assertAgentDefinitionStages(definition(["crm.send_offer"]), registry())).toThrow(/crm\.send_offer.*SEC-21f/);
    // `settle_quote` is outward and unconfirmed, but no definition offers it.
    expect(onRequestOutwardIssues(definition(["crm.send_quote", "crm.list_firms"]), registry())).toEqual([]);
    // A definition that never runs on request stages nothing on that account.
    expect(onRequestOutwardIssues(definition(["crm.send_offer"], ["mandated"]), registry())).toEqual([]);
  });
});
