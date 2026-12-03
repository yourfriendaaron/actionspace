/**
 * Governing the cloud agents (as-cxl.8, `IDN-13`, `AUTHZ-01`, `AUD-06`),
 * offline over in-memory stores and the real pipeline:
 *
 * - `list_cloud_agents` answers every cloud agent with its sponsor,
 *   maintainer, lifecycle, pause and reason, pinned version and spend today,
 *   for a kernel administrator alone;
 * - `pause_all_cloud_agents` pauses every active agent in one call, so each
 *   envelope's introspection answers paused and its next act stops; an agent
 *   already paused keeps its reason, a draft is left as it is, and each agent
 *   paused has its own audit row beside the call's;
 * - resume stays per agent, and is audited.
 *
 * The SQL store's list and pause are pinned in `live/cloud-agents.test.ts`;
 * the registry page in `admin-surfaces.test.ts` and the journeys suite's
 * `registry-pause-all`.
 */

import { beforeEach, describe, expect, it } from "vitest";
import { Registry, createInvoker } from "@yourfriendaaron/capability";
import type { AuthzContext, AuthzFields, EnvelopeIntrospection, InvocationMeta, RegisteredCapability } from "@yourfriendaaron/capability";
import { buildAuthzContext, memoryRuntimePorts } from "@yourfriendaaron/capability/testing";
import { AGENT_CAPABILITY_NAMES, declareAgentCapabilities } from "../src/capabilities/agents/agents.js";
import type { AgentSpendRow } from "../src/domain/agent-ledger.js";
import { UNFREEZABLE_CAPABILITIES } from "../src/domain/freeze.js";
import { KERNEL_AGENT_SPONSOR_SCOPES, KERNEL_MACHINE_FORBIDDEN_SCOPES, KERNEL_SCOPES } from "../src/identity/scopes.js";
import { createClientSecretMac } from "../src/protocol/client-secret-mac.js";
import {
  ADMIN,
  AGENT_GRANT,
  DEFINITION,
  MAINTAINER,
  NOTES_SERVICE,
  REQUESTER,
  SPONSOR,
  memoryAgentCapabilityStores,
  memoryAgentStore,
  memoryGrants,
} from "./agent-fixture.js";
import type { MemoryAgentStore } from "./agent-fixture.js";
import { ISSUER, configureFixtureIdentity } from "./identity-fixture.js";

configureFixtureIdentity();

const MAC = createClientSecretMac({ current: Buffer.alloc(32, 7) });
const NOW = new Date("2026-05-08T18:54:00Z");
const STAMP = "a1b2c3d.000000000000.000000000000";
const meta: InvocationMeta = { correlation_id: "cor_01", request_id: "req_01", surface: "rest" };

let agents: MemoryAgentStore;
let stores: ReturnType<typeof memoryAgentCapabilityStores>;
let spendWindows: { from: Date; to: Date }[];
let registry: Registry;
let rows: ReturnType<typeof memoryRuntimePorts>["memory"]["rows"];
let invokeKernel: ReturnType<typeof createInvoker>;

function context(fields: Partial<AuthzFields> & Pick<AuthzFields, "principal">): AuthzContext {
  return buildAuthzContext({
    acting_for: { sub: fields.principal.sub, type: fields.principal.type },
    roles: [],
    scopes: [],
    claims: "fresh",
    token: { jti: "tok_fixture", iss: ISSUER, aud: ISSUER, exp: 4102444800 },
    ...fields,
  }) as unknown as AuthzContext;
}

const person = (sub: string, scopes: string[]) => context({ principal: { sub, type: "user" }, scopes });
/** A kernel admin's session: `kernel.admin` carries every kernel scope. */
const admin = () =>
  person(ADMIN, [KERNEL_SCOPES.AGENT_REGISTRY_READ, KERNEL_SCOPES.CLOUD_AGENT_MANAGE, KERNEL_SCOPES.CLOUD_AGENT_SPONSOR, KERNEL_SCOPES.PRINCIPAL_WRITE]);
const service = (sub: string, scopes: string[]) => context({ principal: { sub, type: "service" }, scopes });

function capability(name: string): RegisteredCapability {
  const found = registry.all().find((cap) => cap.name === name);
  if (found === undefined) throw new Error(`no capability ${name}`);
  return found;
}

const call = (name: string, input: unknown, ctx: AuthzContext, surface: InvocationMeta["surface"] = "rest") =>
  invokeKernel(capability(name), input, ctx, { ...meta, surface }) as Promise<Record<string, unknown>>;

/** The agent's spend today, as the agent ledger's read answers it. */
const SPEND: AgentSpendRow[] = [];

async function agentOf(definition: typeof DEFINITION, name: string, maintainer?: string): Promise<string> {
  const registered = await call("register_agent_definition", { definition, grant: AGENT_GRANT }, service(NOTES_SERVICE, [KERNEL_SCOPES.AGENT_DEFINITION_REGISTER]));
  const created = await call(
    "create_cloud_agent",
    { definition_hash: registered["hash"], name, sponsor_sub: SPONSOR, ...(maintainer === undefined ? {} : { maintainer_sub: maintainer }) },
    admin(),
  );
  return String((created["agent"] as { id: string }).id);
}

/** Three active agents (one already paused by its sponsor), a draft, and an envelope for each active one. */
async function fleet(): Promise<{ active: string[]; pausedBefore: string; draft: string; envelopes: Map<string, string> }> {
  const first = await agentOf(DEFINITION, "note tidier", MAINTAINER);
  const second = await agentOf({ ...DEFINITION, version: "2.0.0" }, "note tidier two");
  const third = await agentOf(DEFINITION, "note tidier three");
  const draft = await agentOf(DEFINITION, "note tidier draft");
  for (const id of [first, second, third]) await call("activate_cloud_agent", { id }, admin());
  await call("pause_cloud_agent", { id: third }, person(SPONSOR, [KERNEL_SCOPES.CLOUD_AGENT_SPONSOR]));
  const envelopes = new Map<string, string>();
  for (const id of [first, second, third]) {
    const requested = await call(
      "create_agent_request",
      {
        agent_id: id,
        capabilities: ["notes.write_note"],
        read_set: { resource_types: ["notes.note"], data_classes: ["internal"] },
        ends_at: new Date(NOW.getTime() + 7 * 24 * 3600 * 1000).toISOString(),
      },
      person(REQUESTER, [KERNEL_SCOPES.AGENT_REQUEST_CREATE]),
    );
    envelopes.set(id, String(requested["envelope_id"]));
  }
  SPEND.splice(0, SPEND.length, { agent_id: first, totals: [{ currency: "USD", settled_micro: 42_000 }], tasks: [] });
  return { active: [first, second], pausedBefore: third, draft, envelopes };
}

const introspect = (envelopeId: string) =>
  call("introspect_agent_envelope", { envelope_id: envelopeId }, service(NOTES_SERVICE, [KERNEL_SCOPES.AGENT_ENVELOPE_INTROSPECT])) as Promise<
    EnvelopeIntrospection & Record<string, unknown>
  >;

beforeEach(() => {
  configureFixtureIdentity();
  agents = memoryAgentStore();
  const grants = memoryGrants([SPONSOR, MAINTAINER, REQUESTER, ADMIN]);
  grants.give(REQUESTER, "notes", "notes.user");
  spendWindows = [];
  stores = memoryAgentCapabilityStores({
    agents,
    grants,
    bindings: { [NOTES_SERVICE]: "notes" },
    labels: { [SPONSOR]: "Sasha Sponsor" },
    spend: async (window) => {
      spendWindows.push(window);
      return SPEND;
    },
  });
  registry = new Registry();
  declareAgentCapabilities({ mac: MAC, stores: () => stores, now: () => NOW, buildStamp: () => STAMP }, registry);
  const runtime = memoryRuntimePorts({ app: "kernel", now: () => NOW });
  runtime.ports.limiter = { take: async () => ({ allowed: true }) };
  rows = runtime.memory.rows;
  invokeKernel = createInvoker(runtime.ports, { registry });
});

describe("list_cloud_agents (IDN-13)", () => {
  it("answers every cloud agent with its people, lifecycle, pause and reason, version and spend today", async () => {
    const { active, pausedBefore, draft } = await fleet();
    const [first, second] = active as [string, string];
    const hash = (id: string) => agents.agents.get(id)?.definitionHash;
    const answer = await call(AGENT_CAPABILITY_NAMES.list_agents, {}, admin());
    // The people the rows name, labelled for the page (DSN-07); one the kernel holds no name for reads null.
    expect(answer["people"]).toEqual(
      [
        { sub: SPONSOR, label: "Sasha Sponsor" },
        { sub: MAINTAINER, label: null },
      ].sort((a, b) => (a.sub < b.sub ? -1 : 1)),
    );
    const listed = answer["agents"];
    expect(listed).toEqual(
      [
        {
          agent_id: first,
          name: "note tidier",
          app: "notes",
          sponsor_sub: SPONSOR,
          maintainer_sub: MAINTAINER,
          lifecycle: "active",
          paused: false,
          version: "1.0.0",
          definition_hash: hash(first),
          spend_today: [{ currency: "USD", settled_micro: 42_000 }],
        },
        { agent_id: second, name: "note tidier two", app: "notes", sponsor_sub: SPONSOR, lifecycle: "active", paused: false, version: "2.0.0", definition_hash: hash(second), spend_today: [] },
        {
          agent_id: pausedBefore,
          name: "note tidier three",
          app: "notes",
          sponsor_sub: SPONSOR,
          lifecycle: "active",
          paused: true,
          pause_reason: "paused",
          version: "1.0.0",
          definition_hash: hash(pausedBefore),
          spend_today: [],
        },
        { agent_id: draft, name: "note tidier draft", app: "notes", sponsor_sub: SPONSOR, lifecycle: "draft", paused: false, version: "1.0.0", definition_hash: hash(draft), spend_today: [] },
      ].sort((a, b) => (a.agent_id < b.agent_id ? -1 : 1)),
    );
    // Spend today is the ledger's read over the current UTC day.
    expect(spendWindows).toEqual([{ from: new Date("2026-05-08T00:00:00Z"), to: new Date("2026-05-09T00:00:00Z") }]);
  });

  it("is a kernel admin's alone: a sponsor, an app's service — holding the read itself — and a cloud agent are refused", async () => {
    await fleet();
    const list = capability(AGENT_CAPABILITY_NAMES.list_agents);
    expect(list.required_scope).toBe(KERNEL_SCOPES.AGENT_REGISTRY_READ);
    expect(list.agent_reachable).toBe(false);
    expect(KERNEL_AGENT_SPONSOR_SCOPES).not.toContain(KERNEL_SCOPES.AGENT_REGISTRY_READ);
    expect(KERNEL_MACHINE_FORBIDDEN_SCOPES).toContain(KERNEL_SCOPES.AGENT_REGISTRY_READ);
    await expect(call(AGENT_CAPABILITY_NAMES.list_agents, {}, person(SPONSOR, [...KERNEL_AGENT_SPONSOR_SCOPES]))).rejects.toMatchObject({ status: 403 });
    await expect(call(AGENT_CAPABILITY_NAMES.list_agents, {}, service(NOTES_SERVICE, [KERNEL_SCOPES.AGENT_DEFINITION_REGISTER]))).rejects.toMatchObject({
      status: 403,
    });
    // A service principal granted the read itself is refused too, before the spend read runs.
    await expect(call(AGENT_CAPABILITY_NAMES.list_agents, {}, service(NOTES_SERVICE, [KERNEL_SCOPES.AGENT_REGISTRY_READ]))).rejects.toMatchObject({
      status: 403,
    });
    const agent = context({ principal: { sub: "agt_01K9AGENT0000000000000000", type: "agent" }, scopes: [KERNEL_SCOPES.AGENT_REGISTRY_READ], envelope_id: "env_01" });
    await expect(call(AGENT_CAPABILITY_NAMES.list_agents, {}, agent)).rejects.toMatchObject({ status: 403 });
    expect(spendWindows).toEqual([]);
  });
});

describe("pause_all_cloud_agents (IDN-13, AUD-06)", () => {
  it("pauses every active agent so each envelope answers paused, keeps an earlier pause, leaves a draft, and audits each agent", async () => {
    const { active, pausedBefore, draft, envelopes } = await fleet();
    const pausedAt = agents.agents.get(pausedBefore)?.pausedAt;
    for (const id of active) expect(await introspect(envelopes.get(id)!)).toMatchObject({ active: true, paused: false });

    // Pressed on the registry page: the `ui` surface.
    expect(await call(AGENT_CAPABILITY_NAMES.pause_all, { reason: "  Spend spike under review  " }, admin(), "ui")).toEqual({ paused: 2 });

    // The next act stops: every active agent's envelope answers paused, with no token revoked.
    for (const id of [...active, pausedBefore]) expect(await introspect(envelopes.get(id)!)).toMatchObject({ active: true, paused: true });
    for (const id of active) expect(agents.agents.get(id)).toMatchObject({ pausedAt: NOW, pauseReason: "paused" });
    // An agent already paused keeps its own pause; a draft has no next act and is left as it is.
    expect(agents.agents.get(pausedBefore)).toMatchObject({ pausedAt, pauseReason: "paused" });
    expect(agents.agents.get(draft)).toMatchObject({ lifecycle: "draft", pausedAt: undefined });

    // One row per agent paused, naming it and the administrator's reason, beside the call's own.
    expect(stores.audited.map((row) => [row.action, row.resource, row.reason, row.principal, row.surface, row.build_stamp, row.request.correlation_id])).toEqual(
      [...active].sort().map((id) => [
        "kernel.pause_cloud_agent",
        { type: "kernel.cloud_agent", id },
        "Spend spike under review",
        { sub: ADMIN, type: "user", jti: "tok_fixture" },
        "ui",
        STAMP,
        "cor_01",
      ]),
    );
    const own = rows.filter((row) => row.action === "kernel.pause_all_cloud_agents");
    expect(own.map((row) => [row.result, row.principal.sub, row.extra?.["kernel.agents_paused"]])).toEqual([["success", ADMIN, 2]]);

    // A second press pauses nothing more and writes no agent row.
    expect(await call(AGENT_CAPABILITY_NAMES.pause_all, { reason: "Again" }, admin())).toEqual({ paused: 0 });
    expect(stores.audited).toHaveLength(2);
  });

  it("resumes one agent at a time: the others stay paused, and each resume is audited", async () => {
    const { active, envelopes } = await fleet();
    const [first, second] = active as [string, string];
    await call(AGENT_CAPABILITY_NAMES.pause_all, { reason: "Incident" }, admin());
    expect(await call(AGENT_CAPABILITY_NAMES.resume_agent, { id: first }, admin())).toMatchObject({ outcome: "resumed" });
    expect(await introspect(envelopes.get(first)!)).toMatchObject({ paused: false });
    expect(await introspect(envelopes.get(second)!)).toMatchObject({ paused: true });
    expect(rows.filter((row) => row.action === "kernel.resume_cloud_agent").map((row) => [row.result, row.resource.id])).toEqual([["success", first]]);
  });

  it("is a kernel admin's alone, refuses a secret-shaped reason, and stays out of the kill switch's reach", async () => {
    const { active } = await fleet();
    const pauseAll = capability(AGENT_CAPABILITY_NAMES.pause_all);
    expect(pauseAll.required_scope).toBe(KERNEL_SCOPES.CLOUD_AGENT_MANAGE);
    expect(pauseAll.agent_reachable).toBe(false);
    expect(UNFREEZABLE_CAPABILITIES).toContain(AGENT_CAPABILITY_NAMES.pause_all);
    await expect(call(AGENT_CAPABILITY_NAMES.pause_all, { reason: "Incident" }, person(SPONSOR, [...KERNEL_AGENT_SPONSOR_SCOPES]))).rejects.toMatchObject({
      status: 403,
    });
    await expect(call(AGENT_CAPABILITY_NAMES.pause_all, { reason: "   " }, admin())).rejects.toMatchObject({ status: 422 });
    await expect(call(AGENT_CAPABILITY_NAMES.pause_all, { reason: "-----BEGIN PRIVATE KEY-----" }, admin())).rejects.toMatchObject({ status: 422 });
    for (const id of active) expect(agents.agents.get(id)?.pausedAt).toBeUndefined();
    expect(stores.audited).toEqual([]);
  });
});

describe("envelope introspection names the agent's people (IDN-13)", () => {
  it("carries the sponsor, and the maintainer when the agent has one, as the registry holds them now", async () => {
    const { active, envelopes } = await fleet();
    const [first, second] = active as [string, string];
    expect(await introspect(envelopes.get(first)!)).toMatchObject({ sponsor_sub: SPONSOR, maintainer_sub: MAINTAINER });
    const withoutMaintainer = await introspect(envelopes.get(second)!);
    expect(withoutMaintainer).toMatchObject({ sponsor_sub: SPONSOR });
    expect(withoutMaintainer).not.toHaveProperty("maintainer_sub");
    // Between a sponsor's departure and a nominee's acceptance there is no sponsor to name.
    await call("remove_agent_sponsor", { id: first }, admin());
    const departed = await introspect(envelopes.get(first)!);
    expect(departed).not.toHaveProperty("sponsor_sub");
    expect(departed).toMatchObject({ maintainer_sub: MAINTAINER, paused: true });
  });
});
