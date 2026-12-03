/**
 * Journey J1's world: the kernel (`kernel.ts`), the fixture's `funding` app
 * on the real capability pipeline with its agent authority wired (envelope
 * admission, the dispatch check, `kernel.inbox` effects, held effects), the
 * seed, and what each person does: the purchaser submits, the grant manager
 * confirms on the kernel's page after a step-up, a kernel admin demotes the
 * finance officer. The native and the external-agent variants run the same
 * world on the same day script.
 */
import { expect } from "vitest";
import { createInvoker, createMemoryHeldEffectStore, withInboxEffects } from "@yourfriendaaron/capability";
import type { AuditEnvelope, AuthzContext, InboxItemPost, InboxPort, Invoke, Logger, Registry } from "@yourfriendaaron/capability";
import { buildAuthzContext, createMemoryEffects, memoryRuntimePorts } from "../../../capability/src/testing.js";
import type { MemoryRuntime } from "../../../capability/src/testing.js";
import { AGENT_RUNTIME_LOG_EVENTS, recordChangeTrigger, recordTrigger } from "../../src/index.js";
import type { AgentTaskSpec, TriggerRoute } from "../../src/index.js";
import { createMemoryTriggerStore } from "../../src/testing.js";
import type { MemoryTriggerStore } from "../../src/testing.js";
import { INBOX_NAMES } from "../../../kernel/src/domain/inbox.js";
import { GRANT_WATCHER } from "../../../kernel-fixture/src/agents/grant-watcher.js";
import { createFundingGrantRegistry, fundingRelations, holdInboxPost, purchaseRequestChanges } from "../../../kernel-fixture/src/capabilities/funding-grant/funding-grant.js";
import { FUNDING_NAMES } from "../../../kernel-fixture/src/capabilities/funding-grant/names.js";
import { J1_GRANT, J1_PEOPLE, seedFundingGrant } from "../../../kernel-fixture/src/capabilities/funding-grant/seed.js";
import { createFundingGrantStore } from "../../../kernel-fixture/src/capabilities/funding-grant/store.js";
import type { FundingGrantStore, PurchaseRequestRow } from "../../../kernel-fixture/src/capabilities/funding-grant/store.js";
import { ISSUER, startJourneyKernel } from "./kernel.js";
import type { JourneyKernel } from "./kernel.js";

export interface JourneyWorld {
  readonly kernel: JourneyKernel;
  readonly store: FundingGrantStore;
  readonly registry: Registry;
  readonly invoke: Invoke;
  readonly app: MemoryRuntime;
  readonly logger: Logger;
  /** Every post the app's `kernel.inbox` effects made, repeats included. */
  readonly inboxPosts: InboxItemPost[];
  readonly triggers: MemoryTriggerStore;
  /** The officer's watch of grant X, as one agent task. */
  readonly spec: AgentTaskSpec;
  readonly route: TriggerRoute;
  submitPurchaseRequest(reference: string, amount_minor: number): Promise<PurchaseRequestRow>;
  /** The record-change read: one trigger per purchase request written since the last read, per watching agent. */
  recordTriggers(): Promise<number>;
  /** The grant manager confirms the hold on a purchase request: the inbox page, Confirm, a fresh step-up. */
  confirmHold(purchaseRequestId: string): Promise<void>;
  /** A kernel admin takes the finance officer's role on the app. */
  demoteFinanceOfficer(): void;
  /** The app's audit rows, shipped to the kernel through its envelope check, beside the kernel's own. */
  kernelAudit(): AuditEnvelope[];
  records(): JourneyRecords;
  close(): Promise<void>;
}

/** What the journey ends in, by business reference: what two runs are compared on. */
export interface JourneyRecords {
  readonly purchase_requests: readonly { reference: string; amount_minor: number }[];
  readonly holds: readonly { purchase_request: string; status: string; settled_by?: string }[];
  readonly inbox: readonly { kind: string; about: string; status: string; recipient: string }[];
}

function person(subject: string, scopes: readonly string[]): AuthzContext {
  return buildAuthzContext({
    principal: { sub: subject, type: "user" },
    acting_for: { sub: subject, type: "user" },
    roles: [],
    scopes: [...scopes],
    claims: "fresh",
    token: { jti: `tok_person_${subject}`, iss: ISSUER, aud: FUNDING_NAMES.app, exp: 4102444800 },
  });
}

export async function createJourneyWorld(options: { now: () => Date }): Promise<JourneyWorld> {
  const { now } = options;
  const start = now();
  const store = createFundingGrantStore();
  const grant = seedFundingGrant(store, start);
  const counters = new Map<string, number>();
  const registry = createFundingGrantRegistry({
    store,
    now,
    newId: (prefix) => {
      const next = (counters.get(prefix) ?? 0) + 1;
      counters.set(prefix, next);
      return `${prefix}_${String(next)}`;
    },
  });

  // The kernel delivers an outcome to the app's `on_confirm` under its own service subject and that one scope.
  let invoke: Invoke = () => Promise.reject(new Error("the app is not composed yet"));
  let deliveries = 0;
  const kernel = await startJourneyKernel({
    now,
    delivery: {
      async deliver({ on_confirm, outcome, correlation_id }) {
        const cap = registry.get(on_confirm);
        if (cap === undefined) throw new Error(`no on_confirm capability ${on_confirm}`);
        const service = buildAuthzContext({
          principal: { sub: INBOX_NAMES.kernel_service_sub, type: "service" },
          acting_for: { sub: INBOX_NAMES.kernel_service_sub, type: "service" },
          roles: [],
          scopes: [FUNDING_NAMES.scope_settle],
          claims: "fresh",
          token: { jti: `tok_kernel_${String(++deliveries)}`, iss: ISSUER, aud: FUNDING_NAMES.app, exp: 4102444800 },
        });
        await invoke(cap, outcome, service, { correlation_id, request_id: `req_on_confirm_${String(deliveries)}`, surface: "rest" });
      },
    },
  });

  const { ports, memory } = memoryRuntimePorts({ app: FUNDING_NAMES.app, now, events: AGENT_RUNTIME_LOG_EVENTS });
  const effects = createMemoryEffects();
  const inboxPosts: InboxItemPost[] = [];
  const inbox: InboxPort = {
    post: (item) => {
      inboxPosts.push(item);
      return kernel.inboxPort.post(item);
    },
  };
  ports.relations = fundingRelations(store);
  // No database session to set: the records are in memory, and the relation check above is the gate (`DATA-21`).
  ports.visibilitySession = { begin: async () => undefined };
  ports.effects = withInboxEffects(
    {
      stage: (args) => effects.stage(args),
      record: (args) => effects.record(args),
      sendOther: (effect) => Promise.reject(new Error(`the funding app sends no ${effect.provider} effect`)),
    },
    { inbox, load: async ({ target, correlation_id }) => holdInboxPost(store, target, correlation_id) },
  );
  ports.agent_authority = {
    envelope: kernel.envelope,
    ledger: kernel.ledger,
    inbox,
    token: kernel.token,
    held_effects: createMemoryHeldEffectStore(),
  };
  invoke = createInvoker(ports, { registry });

  // The officer's ask, recorded by the app beside the kernel's request record.
  const watcher = kernel.watcher;
  store.watches.push({
    funding_grant_id: grant.id,
    agent_sub: watcher.agent_sub,
    request_id: watcher.request_id,
    envelope_id: watcher.envelope_id,
    requester_sub: J1_PEOPLE.finance_officer,
    asked_at: start,
  });
  const spec: AgentTaskSpec = {
    task_id: `tsk_${watcher.request_id}`,
    app: FUNDING_NAMES.app,
    agent: { sub: watcher.agent_sub, name: GRANT_WATCHER.name, version: GRANT_WATCHER.version, definition_hash: watcher.definition_hash },
    mode: "on_request",
    envelope_id: watcher.envelope_id,
    request_id: watcher.request_id,
    requester_sub: J1_PEOPLE.finance_officer,
    correlation_id: `cor_${watcher.request_id}`,
    plan: `Watch ${J1_GRANT.reference} until it closes and hold any purchase request it cannot cover.`,
    limits: { max_rounds: GRANT_WATCHER.limits.max_rounds, wall_clock_seconds: GRANT_WATCHER.limits.wall_clock_seconds },
    model_backoff: { initial_seconds: 30, max_seconds: 600, max_attempts: 4 },
    execution_profile: GRANT_WATCHER.execution_profile,
  };
  const route: TriggerRoute = async (trigger) => {
    if (trigger.source.kind !== "record_change") return null;
    const request = store.purchaseRequests.get(trigger.source.id);
    const watch = store.watches.find((one) => one.agent_sub === trigger.agent_sub && one.funding_grant_id === request?.funding_grant_id);
    return watch === undefined ? null : spec;
  };

  const triggers = createMemoryTriggerStore();
  let cursor = 0;
  let submitted = 0;

  return {
    kernel,
    store,
    registry,
    get invoke() {
      return invoke;
    },
    app: memory,
    logger: ports.logger,
    inboxPosts,
    triggers,
    spec,
    route,
    async submitPurchaseRequest(reference, amount_minor) {
      submitted += 1;
      const cap = registry.get(FUNDING_NAMES.submit_purchase_request)!;
      const scopes = await kernel.grants.listScopesForSubject(J1_PEOPLE.purchaser, FUNDING_NAMES.app);
      const out = (await invoke(cap, { funding_grant_id: grant.id, reference, amount_minor }, person(J1_PEOPLE.purchaser, scopes), {
        correlation_id: `cor_submit_${String(submitted)}`,
        request_id: `req_submit_${String(submitted)}`,
        surface: "rest",
        idempotency_key: `submit:${reference}`,
      })) as { id: string };
      return store.purchaseRequests.get(out.id)!;
    },
    async recordTriggers() {
      let recorded = 0;
      for (const change of purchaseRequestChanges(store, cursor)) {
        cursor = change.seq;
        for (const watch of store.watches.filter((one) => one.funding_grant_id === change.funding_grant_id)) {
          const trigger = recordChangeTrigger({
            agent_sub: watch.agent_sub,
            change: { app: FUNDING_NAMES.app, resource_type: FUNDING_NAMES.resource_purchase_request, id: change.id, version: String(change.version) },
            correlation_id: `cor_change_${String(change.seq)}`,
          });
          if ((await recordTrigger(triggers, trigger, { logger: ports.logger, now })).created) recorded += 1;
        }
      }
      return recorded;
    },
    async confirmHold(purchaseRequestId) {
      const hold = store.holdFor(purchaseRequestId);
      const item = hold === undefined ? undefined : [...kernel.inbox.items.values()].find((one) => one.kind === "staged_act" && one.refId === hold.id);
      if (item === undefined) throw new Error(`no staged hold on ${purchaseRequestId} waits in an inbox`);
      await confirmWithStepUp(kernel, item.id, J1_PEOPLE.grant_manager, "grant_manager");
    },
    demoteFinanceOfficer() {
      kernel.grants.take(J1_PEOPLE.finance_officer, FUNDING_NAMES.role_finance_officer);
    },
    kernelAudit() {
      // The outbox drain ships each committed row to the kernel, which checks it at its door (`AUD-10`).
      const shipped = memory.rows.filter((row) => !kernel.audit.includes(row));
      for (const row of shipped) kernel.appendAudit(row);
      return [...kernel.audit];
    },
    records() {
      const referenceOf = (purchaseRequestId: string) => store.purchaseRequests.get(purchaseRequestId)?.reference ?? purchaseRequestId;
      const aboutOf = (refId: string): string => {
        const hold = store.holds.get(refId);
        if (hold !== undefined) return referenceOf(hold.purchase_request_id);
        return refId === spec.task_id ? "agent_task" : refId;
      };
      // Each in the order it was written.
      return {
        purchase_requests: [...store.purchaseRequests.values()].map((row) => ({ reference: row.reference, amount_minor: row.amount_minor })),
        holds: [...store.holds.values()].map((hold) => ({
          purchase_request: referenceOf(hold.purchase_request_id),
          status: hold.status,
          ...(hold.settled_by === undefined ? {} : { settled_by: hold.settled_by }),
        })),
        inbox: [...kernel.inbox.items.values()].map((item) => ({
          kind: item.kind,
          about: aboutOf(item.refId),
          status: item.status,
          recipient: item.recipientSub,
        })),
      };
    },
    close: () => kernel.close(),
  };
}

/**
 * The confirmer on the kernel's page: open the item, press Confirm, sign in
 * afresh at the stand-in provider as `identity` (`max_age=0`, the asked
 * `acr`), and return to the kernel's callback, which spends the challenge
 * and delivers the outcome.
 */
async function confirmWithStepUp(kernel: JourneyKernel, itemId: string, subject: string, identity: string): Promise<void> {
  const cookie = kernel.sessionCookie(subject);
  const page = await kernel.page.request(`/inbox/${itemId}`, { headers: { cookie } });
  expect(page.status).toBe(200);
  const html = await page.text();
  const challenge = /name="challenge" value="([^"]+)"/.exec(html)?.[1];
  const payloadHash = /name="payload_hash" value="([^"]+)"/.exec(html)?.[1];
  if (challenge === undefined || payloadHash === undefined) throw new Error("the inbox page offers no decision");
  const started = await kernel.page.request(`/inbox/${itemId}/confirm`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin", cookie },
    body: new URLSearchParams({ challenge, payload_hash: payloadHash }).toString(),
  });
  expect(started.status).toBe(302);
  const authorize = new URL(started.headers.get("location") ?? "");
  expect(authorize.searchParams.get("max_age")).toBe("0");
  const flow = /^([^=]+=[^;]+)/.exec(started.headers.get("set-cookie") ?? "")?.[1] ?? "";
  const chooser = await (await fetch(authorize, { redirect: "manual" })).text();
  const fields = new URLSearchParams();
  for (const match of chooser.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) {
    fields.set(match[1]!, match[2]!.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'"));
  }
  fields.set("identity", identity);
  const chosen = await fetch(kernel.provider.endpoints.authorization, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: fields.toString(),
    redirect: "manual",
  });
  const back = new URL(chosen.headers.get("location") ?? "");
  const answer = await kernel.page.request(`${back.pathname}${back.search}`, { headers: { cookie: `${flow}; ${cookie}` } });
  expect(answer.status).toBe(200);
  expect(await answer.text()).toContain("The change goes ahead in Funding.");
}
