/**
 * Journey J2's world: the kernel (`lab-kernel.ts`), the fixture's `lab` app
 * on the real capability pipeline with its agent authority wired (envelope
 * admission and the mandated-act path, the agent ledger, leases, held
 * effects, the dispatch check), the agent sandbox stand-in, the deposit
 * repository stand-in, the app's tick (`drain_mitigations`), and the seed.
 * Each agent task runs its own scripted model behind the native harness, so
 * the fleet's tasks share one worker and one task store.
 */
import { z } from "zod";
import { createInvoker, createMemoryHeldEffectStore, withInboxEffects } from "@yourfriendaaron/capability";
import type { AuditEnvelope, AuthzContext, Capability, Invoke, Logger, MemoryHeldEffectStore, Registry } from "@yourfriendaaron/capability";
import { buildAuthzContext, createMemoryAgentLeaseStore, memoryRuntimePorts } from "../../../capability/src/testing.js";
import type { MemoryAgentLeaseStore, MemoryRuntime } from "../../../capability/src/testing.js";
import { AGENT_ACT_SURFACE, AGENT_RUNTIME_LOG_EVENTS, createAgentTaskActivities, createNativeHarness, defineStartWorkerTask, recordChangeTrigger, recordTrigger, workerTaskIdOf } from "../../src/index.js";
import type { AgentTaskActivities, AgentTaskSpec, NativeModel, NativeModelRequest, TaskEnd, TriggerRef, TriggerRoute } from "../../src/index.js";
import { createMemoryAgentSandbox, createMemoryAgentTaskStore, createMemoryTriggerStore, createScriptedDepositRepository } from "../../src/testing.js";
import type { MemoryAgentSandbox, MemoryAgentTaskStore, MemoryTriggerStore, ScriptedDepositRepository, ScriptedLine } from "../../src/testing.js";
import { scriptedModel } from "../../src/testing.js";
import { LAB_REPRODUCER } from "../../../kernel-fixture/src/agents/lab-reproducer.js";
import { createLabRegistry, labRelations, labStagedActPost } from "../../../kernel-fixture/src/capabilities/lab/lab.js";
import { LAB_NAMES as N } from "../../../kernel-fixture/src/capabilities/lab/names.js";
import { labPolicies, withWorkerFanOut } from "../../../kernel-fixture/src/capabilities/lab/policies.js";
import { DAY_MS, J2_MANDATE, J2_PEOPLE, J2_REPOSITORIES, paperRow, seedLab } from "../../../kernel-fixture/src/capabilities/lab/seed.js";
import type { J2Paper } from "../../../kernel-fixture/src/capabilities/lab/seed.js";
import { createLabStore, paperChanges } from "../../../kernel-fixture/src/capabilities/lab/store.js";
import type { LabStore, PaperRow } from "../../../kernel-fixture/src/capabilities/lab/store.js";
import { defineDrainMitigations, labMitigationSteps } from "../../../kernel-fixture/src/capabilities/lab/tick.js";
import type { MandateRow } from "../../../kernel/src/domain/mandates.js";
import { LAB_ISSUER, LAB_TENANT, fleetGrant, startLabKernel } from "./lab-kernel.js";
import type { LabKernel } from "./lab-kernel.js";

export const LAB_PRICING = {
  currency: "USD",
  round_timeout_seconds: 60,
  max_output_tokens: LAB_REPRODUCER.model_policy.max_output_tokens,
  input_price_micro_per_token: 1,
  output_price_micro_per_token: 5,
  chars_per_token: 4,
} as const;

/** Ample for the journey: the shared compute budget is the mandate's count cap, not these. */
const BUDGET = { micro: 1_000_000_000_000, count: 1_000_000 } as const;

/** What a task's model is: its scripted lines, or a model of its own (a gate between rounds, say). */
export type TaskModel = readonly ScriptedLine[] | NativeModel;

export interface LabWorld {
  readonly kernel: LabKernel;
  readonly store: LabStore;
  readonly registry: Registry;
  readonly invoke: Invoke;
  readonly app: MemoryRuntime;
  readonly logger: Logger;
  readonly repository: ScriptedDepositRepository;
  readonly sandbox: MemoryAgentSandbox;
  readonly held: MemoryHeldEffectStore;
  readonly leases: MemoryAgentLeaseStore;
  readonly triggers: MemoryTriggerStore;
  readonly tasks: MemoryAgentTaskStore;
  readonly mandate: MandateRow;
  readonly start: Date;
  /** Every model request each task made, by task id. */
  readonly modelRequests: Map<string, NativeModelRequest[]>;
  /** How each task ended, with the spec it ran under (a worker's names its orchestrator), by task id. */
  readonly ends: Map<string, { spec: AgentTaskSpec; end: TaskEnd }>;
  /** The fleet agent assigned to the paper at `index` (1-based). */
  agentFor(index: number): string;
  /** The investigator writes the paper, assigned to its agent. */
  publishPaper(paper: J2Paper): PaperRow;
  /** The record-change read: one trigger per paper written since the last read, for the agent the paper names. */
  recordTriggers(): Promise<number>;
  /** The app's routing: a paper's change starts its agent's mandated task, its envelope opened for the task. */
  readonly route: TriggerRoute;
  /** An own-account task of the agent, its envelope opened. */
  ownAccountSpec(agentSub: string): Promise<AgentTaskSpec>;
  /** The first trigger of a task started by hand: a mention, as the runner's are. */
  startTrigger(spec: AgentTaskSpec): TriggerRef;
  /** One run of the app's tick: `drain_mitigations` under the lab service principal. */
  tick(): Promise<{ open: number; ran: number; handed_off: number; closed: number; retry: number }>;
  /** Activities that route each task to its own scripted model; `modelFor` is asked once per task. */
  activities(modelFor: (spec: AgentTaskSpec) => TaskModel): AgentTaskActivities;
  /** The app's audit rows, shipped to the kernel through its envelope check, beside the kernel's own. */
  kernelAudit(): AuditEnvelope[];
  close(): Promise<void>;
}

export async function createLabWorld(options: { now: () => Date; /** Appended to each mandated task id, so several worlds share one engine. */ taskSuffix?: string; /** The mandate's window in days; J2's own when absent. */ mandateDays?: number }): Promise<LabWorld> {
  const { now } = options;
  const start = now();
  const kernel = await startLabKernel({ now, fleet_size: 20 });
  const store = createLabStore();
  seedLab(store);
  const counters = new Map<string, number>();
  const newId = (prefix: string) => {
    const next = (counters.get(prefix) ?? 0) + 1;
    counters.set(prefix, next);
    return `${prefix}_${String(next)}`;
  };

  // --- The grantor's and organisation's budgets a mandated reservation books (`CAP-18b`); unset would refuse.
  for (const [kind, subject] of [["grantor", J2_PEOPLE.investigator], ["organisation", LAB_TENANT]] as const) {
    kernel.ledger.setAgentBudget({ kind, subject, window_kind: "utc_day", currency: "USD", limit_micro: BUDGET.micro, limit_count: null });
    kernel.ledger.setAgentBudget({ kind, subject, window_kind: "utc_day", currency: "XXX", limit_micro: null, limit_count: BUDGET.count });
  }

  // --- The investigator signs the fleet's mandate on the kernel's page, behind a step-up.
  const mandate = await kernel.signMandate(
    await fleetGrant({
      definition_hash: kernel.fleet.definition_hash,
      agent_ids: kernel.fleet.agent_ids,
      repositories: J2_REPOSITORIES,
      not_before: start,
      not_after: new Date(start.getTime() + (options.mandateDays ?? J2_MANDATE.days) * DAY_MS),
      runs: J2_MANDATE.runs,
    }),
  );

  // --- The app on the real pipeline.
  const { ports, memory } = memoryRuntimePorts({ app: N.app, now, events: AGENT_RUNTIME_LOG_EVENTS });
  const repository = createScriptedDepositRepository({ provider: N.deposit_provider });
  const sandbox = createMemoryAgentSandbox({ secrets: { read: () => undefined }, logger: ports.logger });
  const held = createMemoryHeldEffectStore();
  const leases = createMemoryAgentLeaseStore();
  ports.relations = labRelations(store);
  // No database session to set: the records are in memory, and the relation check above is the gate (`DATA-21`).
  ports.visibilitySession = { begin: async () => undefined };
  // A staged act reaches its confirmer through the kernel's inbox; every other effect is the repository's (`CAP-30c`).
  ports.effects = {
    ...withInboxEffects(
      { stage: (args) => repository.stage(args), record: (args) => repository.record(args), sendOther: (effect, ctx) => repository.send(effect, ctx) },
      { inbox: kernel.inboxPort, load: async ({ target, correlation_id }) => labStagedActPost(store, target, correlation_id) },
    ),
    reconcile: (key) => repository.reconcile(key),
  };
  ports.agent_sandbox = sandbox;
  ports.agent_authority = {
    envelope: kernel.envelope,
    ledger: kernel.ledger,
    inbox: kernel.inboxPort,
    token: kernel.token,
    held_effects: held,
    leases,
  };
  const registry = createLabRegistry({ store, now, newId });
  // `start_worker_task`, mandatable so a mandated orchestrator may delegate (`CAP-31`, `IDN-14e`).
  // Its fan-out held to the entry's `max_workers` (`IDN-14e`).
  const delegate = withWorkerFanOut(defineStartWorkerTask({ z, app: N.app, envelope: kernel.envelope, registry }), { store, envelope: kernel.envelope, workerTaskIdOf });
  registry.define({ ...delegate, mandate_policy: labPolicies(store, now).start_worker_task } as unknown as Capability<z.ZodType, z.ZodType>);
  let invoke: Invoke = () => Promise.reject(new Error("the app is not composed yet"));
  let releases = 0;
  registry.define(
    defineDrainMitigations({
      kernel: kernel.mitigation,
      envelope: kernel.envelope,
      inbox: kernel.inboxPort,
      app: N.app,
      logger: ports.logger,
      now,
      steps: labMitigationSteps({
        store,
        now,
        // The agent under the mitigation envelope, with the kernel's token for it: `act.sub` is the grantor.
        release: async (act) => {
          const token = await kernel.token.exchange({ mandate_id: mandate.id, envelope_id: act.envelope_id, agent_sub: act.agent_sub, audience: N.app, correlation_id: act.correlation_id });
          const ctx = await kernel.verifier.verify(token.access_token, "fresh");
          releases += 1;
          return invoke(registry.get(N.release_gpu_allocation)!, act.input, ctx, {
            correlation_id: act.correlation_id,
            request_id: `req_mitigation_${String(releases)}`,
            surface: AGENT_ACT_SURFACE,
          });
        },
      }),
    }) as unknown as Capability<z.ZodType, z.ZodType>,
  );
  invoke = createInvoker(ports, { registry });

  const triggers = createMemoryTriggerStore();
  const tasks = createMemoryAgentTaskStore();
  const modelRequests = new Map<string, NativeModelRequest[]>();
  const ends = new Map<string, { spec: AgentTaskSpec; end: TaskEnd }>();
  const agentFor = (index: number): string => {
    const id = kernel.fleet.agent_ids[index - 1];
    if (id === undefined) throw new Error(`no fleet agent ${String(index)}`);
    return id;
  };
  const baseSpec = (agentSub: string) => ({
    app: N.app,
    agent: { sub: agentSub, name: LAB_REPRODUCER.name, version: LAB_REPRODUCER.version, definition_hash: kernel.fleet.definition_hash },
    limits: { max_rounds: LAB_REPRODUCER.limits.max_rounds, wall_clock_seconds: LAB_REPRODUCER.limits.wall_clock_seconds },
    model_backoff: { initial_seconds: 30, max_seconds: 600, max_attempts: 4 },
    execution_profile: LAB_REPRODUCER.execution_profile,
  });

  const route: TriggerRoute = async (trigger) => {
    if (trigger.source.kind !== "record_change") return null;
    const paper = store.papers.get(trigger.source.id);
    // The paper names its agent; a trigger for any other agent starts nothing.
    if (paper === undefined || paper.assigned_agent_id !== trigger.agent_sub) return null;
    const task_id = `tsk_${paper.id}${options.taskSuffix ?? ""}`;
    const opened = await kernel.openMandated({ agent_id: paper.assigned_agent_id, task_id, mandate_id: mandate.id });
    const envelope = await kernel.envelope.introspect({ envelope_id: opened.id, correlation_id: `cor_${task_id}` });
    return {
      ...baseSpec(paper.assigned_agent_id),
      task_id,
      mode: "mandated",
      envelope_id: opened.id,
      request_id: mandate.id,
      requester_sub: mandate.grantorSub,
      authority_id: mandate.id,
      accountable_sub: mandate.grantorSub,
      accountable_roles: [...(envelope.accountable_roles ?? [])],
      ...(envelope.entries === undefined ? {} : { entries: envelope.entries }),
      correlation_id: `cor_${task_id}`,
      plan: `Reproduce ${paper.reference}: hold its allocation, run its code and file its deposit request with ${paper.repository_id}.`,
    };
  };

  let cursor = 0;
  let ownTasks = 0;
  const service = (): AuthzContext =>
    buildAuthzContext({
      principal: { sub: N.service_sub, type: "service" },
      acting_for: { sub: N.service_sub, type: "service" },
      roles: [],
      scopes: [N.scope_reconcile],
      claims: "fresh",
      token: { jti: `tok_tick_${String(now().getTime())}`, iss: LAB_ISSUER, aud: N.app, exp: 4102444800 },
    });
  let ticks = 0;

  return {
    kernel,
    store,
    registry,
    get invoke() {
      return invoke;
    },
    app: memory,
    logger: ports.logger,
    repository,
    sandbox,
    held,
    leases,
    triggers,
    tasks,
    mandate,
    start,
    modelRequests,
    ends,
    agentFor,
    publishPaper(paper) {
      return store.insertPaper(paperRow(paper, agentFor(paper.index)));
    },
    async recordTriggers() {
      let recorded = 0;
      for (const change of paperChanges(store, cursor)) {
        cursor = change.seq;
        const paper = store.papers.get(change.id)!;
        const trigger = recordChangeTrigger({
          agent_sub: paper.assigned_agent_id,
          change: { app: N.app, resource_type: N.resource_paper, id: change.id, version: String(change.version) },
          correlation_id: `cor_change_${String(change.seq)}`,
        });
        if ((await recordTrigger(triggers, trigger, { logger: ports.logger, now })).created) recorded += 1;
      }
      return recorded;
    },
    route,
    async ownAccountSpec(agentSub) {
      ownTasks += 1;
      const task_id = `tsk_own_${agentSub}_${String(ownTasks)}`;
      const opened = await kernel.openOwnAccount({ agent_id: agentSub, task_id });
      return {
        ...baseSpec(agentSub),
        task_id,
        mode: "own_account",
        envelope_id: opened.id,
        request_id: agentSub,
        requester_sub: J2_PEOPLE.sponsor,
        authority_id: agentSub,
        accountable_sub: J2_PEOPLE.sponsor,
        accountable_roles: [],
        correlation_id: `cor_${task_id}`,
        plan: "Prune my own run notes.",
      };
    },
    startTrigger(spec) {
      return { trigger_id: `trg_${spec.task_id}`, kind: "mention", dedupe_key: `mention:["msg_${spec.task_id}"]`, source: { kind: "mention", message_id: `msg_${spec.task_id}` } };
    },
    async tick() {
      ticks += 1;
      return (await invoke(registry.get(N.drain_mitigations)!, {}, service(), {
        correlation_id: `cor_tick_${String(ticks)}`,
        request_id: `req_tick_${String(ticks)}`,
        surface: "job",
      })) as { open: number; ran: number; handed_off: number; closed: number; retry: number };
    },
    activities(modelFor) {
      const byTask = new Map<string, AgentTaskActivities>();
      const forSpec = (spec: AgentTaskSpec): AgentTaskActivities => {
        const found = byTask.get(spec.task_id);
        if (found !== undefined) return found;
        const chosen = modelFor(spec);
        const inner: NativeModel = typeof chosen === "function" ? chosen : scriptedModel({ rounds: chosen, usage: { input_tokens: 120, output_tokens: 30 } });
        const requests: NativeModelRequest[] = [];
        modelRequests.set(spec.task_id, requests);
        const model: NativeModel = (request) => {
          requests.push(request);
          return inner(request);
        };
        const harness = createNativeHarness({
          model,
          model_name: LAB_REPRODUCER.model_policy.model,
          provider: "scripted",
          offered_capabilities: LAB_REPRODUCER.offered_capabilities,
          database: N.app,
          retention_days: LAB_REPRODUCER.execution_profile.retention_days,
          instructions: LAB_REPRODUCER.instructions,
          pricing: LAB_PRICING,
          ledger: kernel.ledger,
          logger: ports.logger,
          now,
        });
        const made = createAgentTaskActivities({
          registry,
          invoke,
          verifier: kernel.verifier,
          authority: { envelope: kernel.envelope, inbox: kernel.inboxPort, token: kernel.token, leases },
          store: tasks,
          harness,
          logger: ports.logger,
          now,
        });
        byTask.set(spec.task_id, made);
        return made;
      };
      const known = (task_id: string): AgentTaskActivities => {
        const found = byTask.get(task_id);
        if (found === undefined) throw new Error(`no activities for ${task_id} yet`);
        return found;
      };
      return {
        beginTask: (a) => forSpec(a.spec).beginTask(a),
        recordStep: (a) => known(a.task_id).recordStep(a),
        modelRound: (a) => forSpec(a.spec).modelRound(a),
        act: (a) => forSpec(a.spec).act(a),
        recordToolResult: (a) => forSpec(a.spec).recordToolResult(a),
        endTask: async (a) => {
          await forSpec(a.spec).endTask(a);
          ends.set(a.spec.task_id, { spec: a.spec, end: a.end });
        },
      };
    },
    kernelAudit() {
      // The outbox drain ships each committed row to the kernel, which checks it at its door (`AUD-10`).
      for (const row of memory.rows.filter((one) => !kernel.audit.includes(one))) kernel.appendAudit(row);
      return [...kernel.audit];
    },
    close: () => kernel.close(),
  };
}
