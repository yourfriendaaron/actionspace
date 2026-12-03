/**
 * Journey J8's world (purchase payment, `CAP-34`): the kernel
 * (`lab-kernel.ts`'s mandate kernel, serving the `funding` app and its
 * purchase payer), the fixture's `funding` app on the real capability
 * pipeline with its money (the memory money store, the scripted payment
 * provider, the money checks), its agent authority wired (envelope admission
 * and the mandated-act path, the agent ledger with the mandate's per-act and
 * cumulative caps, leases, held effects, the dispatch check and its payee
 * check), its tick's money outcome and mitigation drains, and J8's seed.
 * Each agent task runs its own scripted model behind
 * the native harness, so the purchases' tasks share one worker and one task
 * store.
 *
 * The finance officer signs the mandate on the kernel's page behind a
 * step-up at the stand-in provider. An over-cap act's confirmation reaches
 * the app as the kernel's inbox delivers it after a verified confirmation:
 * the item resolved, then the outcome to the capability's on-confirm under
 * the kernel's service token and `funding:settle` (`SEC-30d`); the page's
 * step-up itself is journey J1's.
 */
import { createInvoker, createMemoryHeldEffectStore, createMemoryMoneyStore, recordRefOf } from "@yourfriendaaron/capability";
import type { AuditEnvelope, AuthzContext, DomainHandles, Invoke, Logger, MemoryHeldEffectStore, MemoryMoneyStore, Registry } from "@yourfriendaaron/capability";
import { buildAuthzContext, createMemoryAgentLeaseStore, createMemoryEffects, createScriptedPaymentProvider, memoryRuntimePorts } from "../../../capability/src/testing.js";
import type { MemoryAgentLeaseStore, MemoryRuntime, ScriptedPaymentProvider } from "../../../capability/src/testing.js";
import { AGENT_ACT_SURFACE, AGENT_RUNTIME_LOG_EVENTS, createAgentTaskActivities, createNativeHarness, recordChangeTrigger, recordTrigger } from "../../src/index.js";
import type { AgentTaskActivities, AgentTaskSpec, NativeModel, NativeModelRequest, TaskEnd, TriggerRoute } from "../../src/index.js";
import { createMemoryAgentTaskStore, createMemoryTriggerStore, scriptedModel } from "../../src/testing.js";
import type { MemoryAgentTaskStore, MemoryTriggerStore } from "../../src/testing.js";
import { PURCHASE_PAYER, PURCHASE_PAYER_GRANT, PURCHASE_PAYER_MANDATE_BOUNDS } from "../../../kernel-fixture/src/agents/purchase-payer.js";
import { FUNDING_APP } from "../../../kernel-fixture/src/capabilities/funding-grant/app.js";
import { fundingRelations, purchaseRequestChanges } from "../../../kernel-fixture/src/capabilities/funding-grant/funding-grant.js";
import { deliveryChanges } from "../../../kernel-fixture/src/capabilities/funding-grant/money.js";
import { FUNDING_NAMES as N } from "../../../kernel-fixture/src/capabilities/funding-grant/names.js";
import { J8_DAY_MS, J8_GRANT, J8_MANDATE, J8_PEOPLE, j8MandateGrant, j8PurchaseId, j8PurchaseRow, seedJ8 } from "../../../kernel-fixture/src/capabilities/funding-grant/seed-j8.js";
import type { J8Purchase, J8Seed } from "../../../kernel-fixture/src/capabilities/funding-grant/seed-j8.js";
import { createFundingGrantStore } from "../../../kernel-fixture/src/capabilities/funding-grant/store.js";
import type { DeliveryRow, FundingGrantStore, PurchaseRequestRow } from "../../../kernel-fixture/src/capabilities/funding-grant/store.js";
import { composeFundingMoneyApp } from "../../../kernel-fixture/src/capabilities/funding-grant/wiring.js";
import type { MandateRow } from "../../../kernel/src/domain/mandates.js";
import { LAB_ISSUER, LAB_TENANT, startMandateKernel } from "./lab-kernel.js";
import type { LabKernel, MandateKernelSpec } from "./lab-kernel.js";

/** The funding app's own base URL (`JWT-18a`). */
export const FUNDING_BASE = "https://funding.fixture.test";

export const PURCHASE_PRICING = {
  currency: "USD",
  round_timeout_seconds: 60,
  max_output_tokens: PURCHASE_PAYER.model_policy.max_output_tokens,
  input_price_micro_per_token: 1,
  output_price_micro_per_token: 5,
  chars_per_token: 4,
} as const;

/** Ample for the journey: the mandate's caps bound the money, not these. */
const BUDGET = { micro: 1_000_000_000_000, count: 1_000_000 } as const;

/** The kernel J8 runs against: the finance officer grants the purchase payer its mandate. */
const PURCHASE_KERNEL: MandateKernelSpec = {
  app: FUNDING_APP,
  base: FUNDING_BASE,
  definition: PURCHASE_PAYER,
  grant: PURCHASE_PAYER_GRANT,
  mandate_bounds: PURCHASE_PAYER_MANDATE_BOUNDS,
  identities: { finance_officer: J8_PEOPLE.finance_officer },
  grantor: J8_PEOPLE.finance_officer,
  grantor_identity: "finance_officer",
  sponsor: J8_PEOPLE.sponsor,
  people: Object.values(J8_PEOPLE),
  roles: [
    [J8_PEOPLE.finance_officer, N.role_finance_officer],
    [J8_PEOPLE.grant_manager, N.role_grant_manager],
    [J8_PEOPLE.requester, N.role_requester],
  ],
  service_sub: N.service_sub,
  agent_label: "Purchase payer",
  journey: "Journey J8",
};

/** What a task's model is: its scripted lines, or a model of its own. */
export type PurchaseTaskModel = Parameters<typeof scriptedModel>[0]["rounds"] | NativeModel;

export interface PurchaseWorld {
  readonly kernel: LabKernel;
  readonly store: FundingGrantStore;
  readonly money: MemoryMoneyStore;
  readonly provider: ScriptedPaymentProvider;
  readonly registry: Registry;
  readonly invoke: Invoke;
  readonly app: MemoryRuntime;
  /** The app's units: what a test writes the money tables on, as the outcome drain would. */
  readonly handles: DomainHandles;
  readonly logger: Logger;
  readonly held: MemoryHeldEffectStore;
  readonly leases: MemoryAgentLeaseStore;
  readonly triggers: MemoryTriggerStore;
  readonly tasks: MemoryAgentTaskStore;
  readonly mandate: MandateRow;
  readonly seed: J8Seed;
  readonly start: Date;
  /** The purchase payer: the mandate's one agent. */
  readonly agent: string;
  /** Every model request each task made, by task id. */
  readonly modelRequests: Map<string, NativeModelRequest[]>;
  /** How each task ended, with the spec it ran under, by task id. */
  readonly ends: Map<string, { spec: AgentTaskSpec; end: TaskEnd }>;
  /** The requester submits the approved purchase request, with its match contribution. */
  submit(purchase: J8Purchase): PurchaseRequestRow;
  /** The grant manager records the purchase's delivery on the app's own route. */
  deliver(purchase: J8Purchase, args: { payee_id: string; supplier_note?: string }): Promise<DeliveryRow>;
  /**
   * One run of a drain on the app's tick, under the funding service principal
   * and `funding:effects.reconcile`: the money outcome drain reads each sent
   * movement's outcome (`CONN-22d`); the mitigation drain runs each ended
   * mandate's recorded refunds as the agent under the kernel's mitigation
   * envelope (`CAP-31c`, `CAP-34e`).
   */
  tick(drain: typeof N.drain_money_outcomes | typeof N.drain_mitigations): Promise<Record<string, number>>;
  /** The record-change read: one trigger per purchase request or delivery written since the last read. */
  recordTriggers(): Promise<number>;
  /** The app's routing: a purchase request's change, or its delivery's, reaches the purchase's one mandated task. */
  readonly route: TriggerRoute;
  /** The officer's confirmation of the money act staged for `operation_id`, as the kernel's inbox delivers it. */
  confirm(operation_id: string): Promise<void>;
  /** The task id the purchase's work runs under. */
  taskOf(purchase: J8Purchase): string;
  /** Activities that route each task to its own scripted model; `modelFor` is asked once per task. */
  activities(modelFor: (spec: AgentTaskSpec) => PurchaseTaskModel): AgentTaskActivities;
  /** The app's audit rows, shipped to the kernel through its envelope check, beside the kernel's own. */
  kernelAudit(): AuditEnvelope[];
  close(): Promise<void>;
}

function person(subject: string, scopes: readonly string[], at: Date): AuthzContext {
  return buildAuthzContext({
    principal: { sub: subject, type: "user" },
    acting_for: { sub: subject, type: "user" },
    roles: [],
    scopes: [...scopes],
    claims: "fresh",
    token: { jti: `tok_person_${subject}`, iss: LAB_ISSUER, aud: N.app, exp: Math.floor(at.getTime() / 1000) + 300 },
  });
}

export async function createPurchaseWorld(options: { now: () => Date; /** Appended to each task id, so several worlds share one engine. */ taskSuffix?: string }): Promise<PurchaseWorld> {
  const { now } = options;
  const start = now();
  const kernel = await startMandateKernel(PURCHASE_KERNEL, { now, fleet_size: 1 });
  const agent = kernel.fleet.agent_ids[0]!;
  const store = createFundingGrantStore();
  const counters = new Map<string, number>();
  const newId = (prefix: string) => {
    const next = (counters.get(prefix) ?? 0) + 1;
    counters.set(prefix, next);
    return `${prefix}_${String(next)}`;
  };

  // --- The grantor's and organisation's budgets a mandated reservation books (`CAP-18b`); unset would refuse.
  for (const [kind, subject] of [["grantor", J8_PEOPLE.finance_officer], ["organisation", LAB_TENANT]] as const) {
    for (const currency of ["USD", J8_GRANT.currency]) kernel.ledger.setAgentBudget({ kind, subject, window_kind: "utc_day", currency, limit_micro: BUDGET.micro, limit_count: null });
    kernel.ledger.setAgentBudget({ kind, subject, window_kind: "utc_day", currency: "XXX", limit_micro: null, limit_count: BUDGET.count });
  }

  // --- The app on the real pipeline, with its money.
  const { ports, memory } = memoryRuntimePorts({ app: N.app, now, events: AGENT_RUNTIME_LOG_EVENTS });
  ports.relations = fundingRelations(store);
  // No database session to set: the records are in memory, and the relation check above is the gate (`DATA-21`).
  ports.visibilitySession = { begin: async () => undefined };
  const money = createMemoryMoneyStore({ logger: ports.logger });
  const provider = createScriptedPaymentProvider({ now });
  let refunds = 0;
  const composed = composeFundingMoneyApp({
    store,
    money,
    provider,
    ports,
    inbox: kernel.inboxPort,
    app_effects: createMemoryEffects(),
    now,
    newId,
    mitigation: {
      kernel: kernel.mitigation,
      // The agent under the mitigation envelope, with the kernel's token for it: `act.sub` is the grantor.
      refund: async (act) => {
        const token = await kernel.token.exchange({ mandate_id: mandate.id, envelope_id: act.envelope_id, agent_sub: act.agent_sub, audience: N.app, correlation_id: act.correlation_id });
        const ctx = await kernel.verifier.verify(token.access_token, "fresh");
        refunds += 1;
        return invoke(registry.get(N.refund_match_contribution)!, act.input, ctx, {
          correlation_id: act.correlation_id,
          request_id: `req_mitigation_${String(refunds)}`,
          surface: AGENT_ACT_SURFACE,
          idempotency_key: `mitigation:${act.reservation_id}`,
        });
      },
    },
  });
  ports.effects = composed.effects;
  const held = createMemoryHeldEffectStore();
  const leases = createMemoryAgentLeaseStore();
  ports.agent_authority = { envelope: kernel.envelope, ledger: kernel.ledger, inbox: kernel.inboxPort, token: kernel.token, held_effects: held, leases };
  const registry = composed.registry;
  const invoke = createInvoker(ports, { registry, money: composed.checks });

  // --- The seed: the grant, its people and the officer's three supplier payees.
  const unit = await ports.handles.begin({ domain: "funding", read_only: false });
  const seed = await seedJ8({ store, money, tx: unit, start });
  await unit.commit();

  // --- The officer signs the purchase payer's mandate on the kernel's page, behind a step-up.
  const mandate = await kernel.signMandate(
    await j8MandateGrant({
      definition_name: PURCHASE_PAYER.name,
      definition_hash: kernel.fleet.definition_hash,
      agent_ids: kernel.fleet.agent_ids,
      payees: Object.values(seed.payees),
      not_before: start,
      not_after: new Date(start.getTime() + J8_MANDATE.days * J8_DAY_MS),
      read_set: PURCHASE_PAYER.read_set.resource_types,
      bounds_schemas: PURCHASE_PAYER_MANDATE_BOUNDS,
    }),
  );

  const triggers = createMemoryTriggerStore();
  const tasks = createMemoryAgentTaskStore();
  const modelRequests = new Map<string, NativeModelRequest[]>();
  const ends = new Map<string, { spec: AgentTaskSpec; end: TaskEnd }>();
  const taskOfRequest = (purchaseRequestId: string) => `tsk_${purchaseRequestId}${options.taskSuffix ?? ""}`;

  // One mandated envelope per purchase's task: a delivery's trigger reaches the task its request started.
  const specs = new Map<string, AgentTaskSpec>();
  const route: TriggerRoute = async (trigger) => {
    if (trigger.source.kind !== "record_change" || trigger.agent_sub !== agent) return null;
    const purchaseRequestId =
      trigger.source.resource_type === N.resource_purchase_request ? trigger.source.id : store.deliveries.get(trigger.source.id)?.purchase_request_id;
    const request = purchaseRequestId === undefined ? undefined : store.purchaseRequests.get(purchaseRequestId);
    if (request === undefined) return null;
    const task_id = taskOfRequest(request.id);
    const known = specs.get(task_id);
    if (known !== undefined) return known;
    const opened = await kernel.openMandated({ agent_id: agent, task_id, mandate_id: mandate.id });
    const envelope = await kernel.envelope.introspect({ envelope_id: opened.id, correlation_id: `cor_${task_id}` });
    const spec: AgentTaskSpec = {
      app: N.app,
      agent: { sub: agent, name: PURCHASE_PAYER.name, version: PURCHASE_PAYER.version, definition_hash: kernel.fleet.definition_hash },
      limits: { max_rounds: PURCHASE_PAYER.limits.max_rounds, wall_clock_seconds: PURCHASE_PAYER.limits.wall_clock_seconds },
      model_backoff: { initial_seconds: 30, max_seconds: 600, max_attempts: 4 },
      execution_profile: PURCHASE_PAYER.execution_profile,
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
      plan: `Collect ${request.reference}'s match contribution, then pay its supplier once it is delivered.`,
    };
    specs.set(task_id, spec);
    return spec;
  };

  let requestCursor = 0;
  let deliveryCursor = 0;
  let deliveries = 0;
  let ticks = 0;
  const kernelService = (): AuthzContext =>
    buildAuthzContext({
      principal: { sub: "svc_kernel", type: "service" },
      acting_for: { sub: "svc_kernel", type: "service" },
      roles: [],
      scopes: [N.scope_settle],
      claims: "fresh",
      token: { jti: `tok_kernel_${String(now().getTime())}`, iss: LAB_ISSUER, aud: N.app, exp: Math.floor(now().getTime() / 1000) + 300 },
    });

  return {
    kernel,
    store,
    money,
    provider,
    registry,
    invoke,
    app: memory,
    handles: ports.handles,
    logger: ports.logger,
    held,
    leases,
    triggers,
    tasks,
    mandate,
    seed,
    start,
    agent,
    modelRequests,
    ends,
    submit(purchase) {
      return store.insertPurchaseRequest(j8PurchaseRow(purchase, j8PurchaseId(purchase.key), now()));
    },
    async deliver(purchase, args) {
      deliveries += 1;
      const cap = registry.get(N.record_purchase_delivery)!;
      const recorded = (await invoke(
        cap,
        { funding_grant_id: J8_GRANT.id, purchase_request_id: j8PurchaseId(purchase.key), payee_id: args.payee_id, payable_minor: purchase.payable_minor, ...(args.supplier_note === undefined ? {} : { supplier_note: args.supplier_note }) },
        person(J8_PEOPLE.grant_manager, [N.scope_money_record], now()),
        { correlation_id: `cor_delivery_${String(deliveries)}`, request_id: `req_delivery_${String(deliveries)}`, surface: "rest" },
      )) as { id: string };
      return store.deliveries.get(recorded.id)!;
    },
    async tick(drain) {
      ticks += 1;
      return (await invoke(
        registry.get(drain)!,
        {},
        buildAuthzContext({
          principal: { sub: N.service_sub, type: "service" },
          acting_for: { sub: N.service_sub, type: "service" },
          roles: [],
          scopes: [N.scope_reconcile],
          claims: "fresh",
          token: { jti: `tok_tick_${String(ticks)}`, iss: LAB_ISSUER, aud: N.app, exp: Math.floor(now().getTime() / 1000) + 300 },
        }),
        { correlation_id: `cor_tick_${String(ticks)}`, request_id: `req_tick_${String(ticks)}`, surface: "job" },
      )) as Record<string, number>;
    },
    async recordTriggers() {
      let recorded = 0;
      const changes = [
        ...purchaseRequestChanges(store, requestCursor).map((change) => ({ resource_type: N.resource_purchase_request, id: change.id, version: change.version, seq: change.seq, kind: "request" as const })),
        ...deliveryChanges(store, deliveryCursor).map((change) => ({ resource_type: N.resource_purchase_delivery, id: change.id, version: change.version, seq: change.seq, kind: "delivery" as const })),
      ];
      for (const change of changes) {
        if (change.kind === "request") requestCursor = Math.max(requestCursor, change.seq);
        else deliveryCursor = Math.max(deliveryCursor, change.seq);
        const trigger = recordChangeTrigger({
          agent_sub: agent,
          change: { app: N.app, resource_type: change.resource_type, id: change.id, version: String(change.version) },
          correlation_id: `cor_change_${change.kind}_${String(change.seq)}`,
        });
        if ((await recordTrigger(triggers, trigger, { logger: ports.logger, now })).created) recorded += 1;
      }
      return recorded;
    },
    route,
    async confirm(operation_id) {
      const act = [...store.moneyActs.values()].find((one) => one.operation_id === operation_id && one.status === "staged");
      const item = act === undefined ? undefined : [...kernel.inbox.items.values()].find((one) => one.kind === "staged_act" && one.refId === act.id);
      if (act === undefined || item === undefined || item.onConfirm === undefined) throw new Error(`no money act staged for ${operation_id} waits in an inbox`);
      if (!(await kernel.inbox.resolve(item.id, "confirmed", item.recipientSub, now()))) throw new Error(`${item.id} was resolved already`);
      await invoke(
        registry.get(item.onConfirm)!,
        { staged_act_id: item.refId, outcome: "confirmed", confirmer_sub: item.recipientSub, payload_hash: item.payloadHash },
        kernelService(),
        { correlation_id: item.correlationId, request_id: `req_on_confirm_${item.id}`, surface: "rest" },
      );
    },
    taskOf: (purchase) => taskOfRequest(j8PurchaseId(purchase.key)),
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
          model_name: PURCHASE_PAYER.model_policy.model,
          provider: "scripted",
          offered_capabilities: PURCHASE_PAYER.offered_capabilities,
          database: N.app,
          retention_days: PURCHASE_PAYER.execution_profile.retention_days,
          instructions: PURCHASE_PAYER.instructions,
          pricing: PURCHASE_PRICING,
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

/** The payable record's `record_ref` the vendor holds for a purchase's collection or its delivery's payout. */
export const purchaseRef = (purchase: J8Purchase): string => recordRefOf({ type: N.resource_purchase_request, id: j8PurchaseId(purchase.key) });
export const deliveryRef = (delivery: Pick<DeliveryRow, "id">): string => recordRefOf({ type: N.resource_purchase_delivery, id: delivery.id });
