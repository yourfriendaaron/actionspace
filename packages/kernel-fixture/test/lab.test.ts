/**
 * The fixture's `lab` app on the real capability pipeline, an agent acting on
 * request for the investigator (`AUTHZ-15a`, `SEC-21f`, `AUTHZ-04`): its
 * outward acts declare `confirmation`, so on request a deposit or an
 * allocation's reservation is staged for the person it acts for and runs only
 * once `settle_staged_act` delivers their confirmation; a deposit goes only
 * to the repository the paper record names, whatever the caller asks; and a
 * reservation answers one `404` whether the paper or the allocation is
 * missing. Journey J2 proves the mandated path, where an act inside its
 * bounds runs.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createInvoker,
  createMemoryAgentLedger,
  createMemoryAgentTokenPort,
  createMemoryEnvelopePort,
  createMemoryHeldEffectStore,
  createMemoryInboxPort,
  withInboxEffects,
} from "@yourfriendaaron/capability";
import type { Capability, EnvelopeIntrospection, InvocationMeta } from "@yourfriendaaron/capability";
import { AGENT_ACT_SURFACE, AGENT_RUNTIME_LOG_EVENTS, defineStartWorkerTask, workerTaskIdOf } from "@yourfriendaaron/agent-runtime";
import { createMemoryAgentSandbox, createScriptedDepositRepository } from "@yourfriendaaron/agent-runtime/testing";
import { buildAuthzContext, memoryRuntimePorts } from "@yourfriendaaron/capability/testing";
import { createLabRegistry, labRelations, labStagedActPost } from "../src/capabilities/lab/lab.js";
import { LAB_NAMES as N, labQualified } from "../src/capabilities/lab/names.js";
import { DAY_MS, J2_PAPERS, J2_PEOPLE, UNRECORDED_REPOSITORY, allocationIdOf, paperIdOf, paperRow, seedLab } from "../src/capabilities/lab/seed.js";
import { labPolicies, withWorkerFanOut } from "../src/capabilities/lab/policies.js";
import { createLabStore } from "../src/capabilities/lab/store.js";
import { labMitigationSteps } from "../src/capabilities/lab/tick.js";

const T0 = new Date("2026-11-03T09:00:00.000Z");
const AGENT = "agt_lab_on_request";
const ENVELOPE = "env_lab_on_request";
const REQUESTER = J2_PEOPLE.investigator;
const PAPER = J2_PAPERS[0]!;

function onRequestEnvelope(): EnvelopeIntrospection {
  return {
    active: true,
    envelope_id: ENVELOPE,
    agent_sub: AGENT,
    mode: "on_request",
    request_id: "req_lab_on_request",
    requester_sub: REQUESTER,
    authority_id: "req_lab_on_request",
    accountable_sub: REQUESTER,
    accountable_roles: [N.role_investigator],
    tenant: "fixture",
    capabilities: [labQualified(N.reserve_gpu_allocation), labQualified(N.file_deposit_request)],
    read_set: { resource_types: [N.resource_paper, N.resource_allocation, N.resource_deposit_request], data_classes: ["internal"] },
    exp: Math.floor(T0.getTime() / 1000) + 3600,
    paused: false,
    requester_roles: [N.role_investigator],
    required_roles: [N.role_investigator],
  };
}

function compose() {
  let current = T0;
  /** The lab app's clock; the runtime ports keep T0. */
  const clock = (at: Date): void => {
    current = at;
  };
  const now = () => T0;
  const store = createLabStore();
  seedLab(store);
  const paper = store.insertPaper(paperRow(PAPER, AGENT));
  let ids = 0;
  const registry = createLabRegistry({ store, now: () => current, newId: (prefix) => `${prefix}_${String(++ids)}` });
  const { ports, memory } = memoryRuntimePorts({ app: N.app, now, events: AGENT_RUNTIME_LOG_EVENTS });
  const repository = createScriptedDepositRepository({ provider: N.deposit_provider });
  const inbox = createMemoryInboxPort();
  const envelope = createMemoryEnvelopePort([onRequestEnvelope()], { now });
  const ledger = createMemoryAgentLedger({ now });
  ports.relations = labRelations(store);
  ports.visibilitySession = { begin: async () => undefined };
  ports.effects = withInboxEffects(
    { stage: (args) => repository.stage(args), record: (args) => repository.record(args), sendOther: (effect, ctx) => repository.send(effect, ctx) },
    { inbox, load: async ({ target, correlation_id }) => labStagedActPost(store, target, correlation_id) },
  );
  ports.agent_sandbox = createMemoryAgentSandbox({ secrets: { read: () => undefined }, logger: ports.logger });
  ports.agent_authority = { envelope, ledger, inbox, token: createMemoryAgentTokenPort({ now }), held_effects: createMemoryHeldEffectStore() };
  const invoke = createInvoker(ports, { registry });
  let requests = 0;
  const meta = (extra: Partial<InvocationMeta> = {}): InvocationMeta => ({
    correlation_id: `cor_${String(++requests)}`,
    request_id: `req_${String(requests)}`,
    surface: AGENT_ACT_SURFACE,
    ...extra,
  });
  /** One act of the agent on request, `act.sub` the requester. */
  const act = (name: string, input: Record<string, unknown>) =>
    invoke(
      registry.get(name)!,
      input,
      buildAuthzContext({
        principal: { sub: AGENT, type: "agent" },
        acting_for: { sub: REQUESTER, type: "user" },
        roles: [N.role_investigator],
        scopes: [N.scope_compute, N.scope_deposit],
        claims: "fresh",
        envelope_id: ENVELOPE,
        token: { jti: `jti_${String(requests)}`, iss: "https://kernel.fixture.test", aud: "https://lab.fixture.test", exp: Math.floor(T0.getTime() / 1000) + 3600 },
      }),
      meta({ idempotency_key: `bop:tsk_lab:${String(requests + 1)}:0` }),
    );
  /** The kernel delivering a staged act's outcome to `on_confirm`. */
  const settle = (input: Record<string, unknown>) =>
    invoke(
      registry.get(N.settle_staged_act)!,
      input,
      buildAuthzContext({
        principal: { sub: "svc_kernel", type: "service" },
        acting_for: { sub: "svc_kernel", type: "service" },
        roles: [],
        scopes: [N.scope_settle],
        claims: "fresh",
        token: { jti: `jti_settle_${String(requests)}`, iss: "https://kernel.fixture.test", aud: "https://lab.fixture.test", exp: Math.floor(T0.getTime() / 1000) + 3600 },
      }),
      { correlation_id: `cor_settle_${String(++requests)}`, request_id: `req_${String(requests)}`, surface: "rest" },
    );
  /** Runs `work` while the outbox refuses every row. */
  const refusing = async (work: () => Promise<unknown>): Promise<void> => {
    const effects = ports.effects!;
    const { stage } = effects;
    effects.stage = () => Promise.reject(new Error("the outbox refused the row"));
    await expect(work()).rejects.toThrow();
    effects.stage = stage;
  };
  return { store, paper, repository, inbox, memory, act, settle, clock, refusing };
}

describe("the lab app's mitigation step (CAP-31c, CAP-22)", () => {
  it("reads no version on an allocation another holder took after the agent's hold lapsed, so it releases nothing", async () => {
    let now = T0;
    const store = createLabStore();
    seedLab(store);
    const paper = store.insertPaper(paperRow(PAPER, AGENT));
    store.holdAllocation(paper.allocation_id, { holder_sub: AGENT, days: 1, now });
    const released: unknown[] = [];
    const [step] = labMitigationSteps({ store, now: () => now, release: async (act) => released.push(act) });
    const act = { envelope_id: "env_mitigation", agent_sub: AGENT, grantor_sub: REQUESTER, target: { resource_type: N.resource_allocation, id: paper.allocation_id }, reservation_id: "rsv_1", correlation_id: "cor_1" };
    // While the agent holds it, the step reads its version.
    expect(await step!.readVersion(act)).toBe("2");
    // The hold lapses on its own; another holder takes the allocation.
    now = new Date(T0.getTime() + 2 * DAY_MS);
    const other = store.holdAllocation(paper.allocation_id, { holder_sub: "agt_another_holder", days: 3, now })!;
    expect(await step!.readVersion(act)).toBeUndefined();
    expect(released).toEqual([]);
    expect(store.allocationAt(paper.allocation_id, now)).toEqual(other);
  });
});

describe("the lab app's outward acts on request (SEC-21f, AUTHZ-15a)", () => {
  it("refuses a deposit to any repository but the paper's own: no effect leaves, no row is written, nothing is staged", async () => {
    const app = compose();
    await expect(app.act(N.file_deposit_request, { paper_id: app.paper.id, repository_id: UNRECORDED_REPOSITORY, slots: ["title"] })).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(app.repository.deposits.size).toBe(0);
    expect(app.store.deposits.size).toBe(0);
    expect(app.store.stagedActs.size).toBe(0);
    expect(app.inbox.items).toEqual([]);
  });

  it("stages a deposit to the paper's repository for the requester, and files it only once they confirm it", async () => {
    const app = compose();
    const out = (await app.act(N.file_deposit_request, { paper_id: app.paper.id, repository_id: app.paper.repository_id, slots: ["title", "doi"] })) as {
      deposit_request_id: string | null;
      staged_act_id: string;
    };
    expect(out.deposit_request_id).toBeNull();
    expect(app.repository.deposits.size).toBe(0);
    expect(app.store.deposits.size).toBe(0);
    expect(app.inbox.items).toEqual([
      expect.objectContaining({ kind: "staged_act", app: N.app, ref_id: out.staged_act_id, recipient_sub: REQUESTER, agent_sub: AGENT, capability: N.file_deposit_request }),
    ]);

    const staged = app.store.stagedActs.get(out.staged_act_id)!;
    await expect(app.settle({ staged_act_id: staged.id, outcome: "confirmed", confirmer_sub: REQUESTER, payload_hash: "0".repeat(64) })).rejects.toMatchObject({ code: "conflict" });
    expect(app.store.deposits.size).toBe(0);
    expect(await app.settle({ staged_act_id: staged.id, outcome: "confirmed", confirmer_sub: REQUESTER, payload_hash: staged.payload_hash })).toEqual({
      staged_act_id: staged.id,
      status: "confirmed",
    });
    expect([...app.store.deposits.values()].map((row) => [row.paper_id, row.repository_id])).toEqual([[app.paper.id, app.paper.repository_id]]);
    expect([...app.repository.deposits.values()].map((row) => row.target)).toEqual([app.paper.repository_id]);
  });

  it("stages a reservation for the requester instead of holding the allocation", async () => {
    const app = compose();
    const out = (await app.act(N.reserve_gpu_allocation, { paper_id: app.paper.id, allocation_id: app.paper.allocation_id, days: 2 })) as { state: string; staged_act_id: string };
    expect(out).toMatchObject({ state: "open", staged_act_id: expect.any(String) });
    expect(app.store.allocations.get(app.paper.allocation_id)).toMatchObject({ state: "open", holder_sub: null });
    expect(app.inbox.items).toEqual([expect.objectContaining({ kind: "staged_act", ref_id: out.staged_act_id, recipient_sub: REQUESTER, capability: N.reserve_gpu_allocation })]);
    // A refusal settles it and holds nothing.
    const staged = app.store.stagedActs.get(out.staged_act_id)!;
    expect(await app.settle({ staged_act_id: staged.id, outcome: "refused", confirmer_sub: REQUESTER, payload_hash: staged.payload_hash })).toMatchObject({ status: "refused" });
    expect(app.store.allocations.get(app.paper.allocation_id)).toMatchObject({ state: "open", holder_sub: null });
  });

  it.each([
    [N.reserve_gpu_allocation, (paper: { id: string; allocation_id: string }) => ({ paper_id: paper.id, allocation_id: paper.allocation_id, days: 2 })],
    [N.file_deposit_request, (paper: { id: string; repository_id: string }) => ({ paper_id: paper.id, repository_id: paper.repository_id, slots: ["title"] })],
  ] as const)("keeps no staged %s whose inbox post was refused, so the retry reaches the requester (CAP-30c)", async (name, inputOf) => {
    const app = compose();
    await app.refusing(() => app.act(name, inputOf(app.paper)));
    expect(app.store.stagedActs.size).toBe(0);
    const out = (await app.act(name, inputOf(app.paper))) as { staged_act_id: string };
    expect(app.inbox.items).toEqual([expect.objectContaining({ ref_id: out.staged_act_id, recipient_sub: REQUESTER })]);
  });

  it("keeps no deposit whose send was refused, so the redelivered confirmation files it", async () => {
    const app = compose();
    const out = (await app.act(N.file_deposit_request, { paper_id: app.paper.id, repository_id: app.paper.repository_id, slots: ["title"] })) as { staged_act_id: string };
    const confirm = { staged_act_id: out.staged_act_id, outcome: "confirmed", confirmer_sub: REQUESTER, payload_hash: app.store.stagedActs.get(out.staged_act_id)!.payload_hash };
    await app.refusing(() => app.settle(confirm));
    expect(app.store.deposits.size).toBe(0);
    expect(app.store.stagedActs.get(out.staged_act_id)).toMatchObject({ status: "staged" });
    expect(await app.settle(confirm)).toMatchObject({ status: "confirmed" });
    expect(app.repository.outcomes.filter((one) => one.effect.provider === N.deposit_provider).map((one) => one.outcome)).toEqual(["sent"]);
  });

  it("lapses a staged act whose deadline passed instead of running it on a late confirmation, and frees its slot (CAP-30)", async () => {
    const app = compose();
    const input = { paper_id: app.paper.id, allocation_id: app.paper.allocation_id, days: 2 };
    const out = (await app.act(N.reserve_gpu_allocation, input)) as { staged_act_id: string };
    const staged = app.store.stagedActs.get(out.staged_act_id)!;
    app.clock(new Date(staged.deadline.getTime() + 1));
    expect(await app.settle({ staged_act_id: staged.id, outcome: "confirmed", confirmer_sub: REQUESTER, payload_hash: staged.payload_hash })).toEqual({ staged_act_id: staged.id, status: "lapsed" });
    expect(app.store.allocations.get(app.paper.allocation_id)).toMatchObject({ state: "open", holder_sub: null });
    // The slot is free: a later staging of another version is not refused.
    const later = (await app.act(N.reserve_gpu_allocation, { ...input, days: 3 })) as { staged_act_id: string };
    expect(later.staged_act_id).not.toBe(staged.id);
  });

  it("frees the slot of a staged act nobody settled once its deadline passes", async () => {
    const app = compose();
    const input = { paper_id: app.paper.id, allocation_id: app.paper.allocation_id, days: 2 };
    const out = (await app.act(N.reserve_gpu_allocation, input)) as { staged_act_id: string };
    const staged = app.store.stagedActs.get(out.staged_act_id)!;
    app.clock(new Date(staged.deadline.getTime() + 1));
    const later = (await app.act(N.reserve_gpu_allocation, { ...input, days: 3 })) as { staged_act_id: string };
    expect(later.staged_act_id).not.toBe(staged.id);
    expect(app.store.stagedActs.get(staged.id)).toMatchObject({ status: "lapsed" });
  });

  it("answers one 404 for a reservation whether the paper or the allocation is missing (AUTHZ-04)", async () => {
    const app = compose();
    const missingPaper = await app.act(N.reserve_gpu_allocation, { paper_id: paperIdOf(19), allocation_id: app.paper.allocation_id, days: 1 }).catch((err: unknown) => err);
    const otherAllocation = await app.act(N.reserve_gpu_allocation, { paper_id: app.paper.id, allocation_id: allocationIdOf(19), days: 1 }).catch((err: unknown) => err);
    for (const err of [missingPaper, otherAllocation]) expect(err).toMatchObject({ code: "not_found", status: 404 });
    // The same resource type in both answers: the paper's existence is not told apart.
    expect(missingPaper).toMatchObject({ detail: `No ${N.resource_allocation} with id ${app.paper.allocation_id}.` });
    expect(otherAllocation).toMatchObject({ detail: `No ${N.resource_allocation} with id ${allocationIdOf(19)}.` });
    expect(app.store.stagedActs.size).toBe(0);
  });
});

describe("the lab app's worker fan-out (IDN-14e)", () => {
  const MANDATE = "mdt_lab_fan_out";
  const ORCHESTRATOR = "env_lab_orchestrator";

  function composeMandated(maxWorkers: number) {
    const now = () => T0;
    const store = createLabStore();
    seedLab(store);
    let ids = 0;
    const registry = createLabRegistry({ store, now, newId: (prefix) => `${prefix}_${String(++ids)}` });
    const entry = { capability: labQualified(N.start_worker_task), bounds: { max_workers: maxWorkers }, targets: [], slots: [], mitigation: [] };
    const envelope = createMemoryEnvelopePort(
      [
        {
          ...onRequestEnvelope(),
          envelope_id: ORCHESTRATOR,
          mode: "mandated",
          request_id: MANDATE,
          authority_id: MANDATE,
          capabilities: [labQualified(N.start_worker_task), labQualified(N.run_reproduction)],
          read_set: { resource_types: [N.resource_paper, N.resource_agent_task], data_classes: ["internal"] },
          entries: [entry],
          mandate: { id: MANDATE, state: "active", not_before: 0, not_after: 4_102_444_800 },
        },
      ],
      { now },
    );
    const delegate = withWorkerFanOut(defineStartWorkerTask({ z, app: N.app, envelope, registry }), { store, envelope, workerTaskIdOf });
    registry.define({ ...delegate, mandate_policy: labPolicies(store, now).start_worker_task } as unknown as Capability<z.ZodType, z.ZodType>);
    const ledger = createMemoryAgentLedger({ now });
    ledger.setMandate({
      id: MANDATE,
      chain_id: MANDATE,
      grantor_sub: REQUESTER,
      agent_ids: [AGENT],
      state: "active",
      not_before: new Date(0),
      chain_not_before: new Date(0),
      not_after: new Date(T0.getTime() + 14 * DAY_MS),
      caps: [],
    });
    for (const [kind, subject] of [["grantor", REQUESTER], ["organisation", "default"]] as const) {
      ledger.setAgentBudget({ kind, subject, window_kind: "utc_day", currency: "XXX", limit_micro: null, limit_count: 10 });
    }
    const { ports } = memoryRuntimePorts({ app: N.app, now, events: AGENT_RUNTIME_LOG_EVENTS });
    ports.relations = labRelations(store);
    ports.visibilitySession = { begin: async () => undefined };
    const inbox = createMemoryInboxPort();
    ports.agent_authority = { envelope, ledger, inbox, token: createMemoryAgentTokenPort({ now }), held_effects: createMemoryHeldEffectStore() };
    const invoke = createInvoker(ports, { registry });
    let requests = 0;
    /** One `start_worker_task` act of the orchestrator task under its mandate, as its `operation_id`. */
    const start = (operation_id: string) =>
      invoke(
        registry.get(N.start_worker_task)!,
        { plan: "Run one bundle." },
        buildAuthzContext({
          principal: { sub: AGENT, type: "agent" },
          acting_for: { sub: REQUESTER, type: "user" },
          roles: [],
          scopes: [N.scope_delegate],
          claims: "fresh",
          envelope_id: ORCHESTRATOR,
          token: { jti: `jti_fan_${String(++requests)}`, iss: "https://kernel.fixture.test", aud: "https://lab.fixture.test", exp: Math.floor(T0.getTime() / 1000) + 3600 },
        }),
        {
          correlation_id: `cor_fan_${String(requests)}`,
          request_id: `req_fan_${String(requests)}`,
          surface: AGENT_ACT_SURFACE,
          idempotency_key: operation_id,
          agent_task: { task_id: "tsk_lab_orchestrator", expires_at: new Date(T0.getTime() + DAY_MS) },
        },
      );
    return { store, envelope, start };
  }

  it("refuses a second start 403 once the orchestrator started the max_workers its mandate's entry allows", async () => {
    const app = composeMandated(1);
    await expect(app.start("bop:tsk_lab_orchestrator:1:0")).resolves.toMatchObject({ worker_task_id: "bop:tsk_lab_orchestrator:1:0:worker" });
    await expect(app.start("bop:tsk_lab_orchestrator:2:0")).rejects.toMatchObject({ code: "forbidden", status: 403 });
    expect(app.envelope.workerOpens.map((open) => open.task_id)).toEqual(["bop:tsk_lab_orchestrator:1:0:worker"]);
    expect([...(app.store.startedWorkers.get("tsk_lab_orchestrator") ?? [])]).toEqual(["bop:tsk_lab_orchestrator:1:0:worker"]);
  });

  it("starts as many as the bound allows", async () => {
    const app = composeMandated(2);
    await app.start("bop:tsk_lab_orchestrator:1:0");
    await app.start("bop:tsk_lab_orchestrator:1:1");
    expect(app.envelope.workerOpens).toHaveLength(2);
  });
});
