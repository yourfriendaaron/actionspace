/**
 * Journey J1, the grant watcher (as-fsy.8, spec "Journeys"): a finance
 * officer asks a cloud agent to watch grant X until it closes. Over 30
 * simulated days of record-change triggers on Temporal's time-skipping
 * server, the agent stages holds on two purchase requests under a four-eyes
 * capability through the `kernel.inbox` effect; the grant manager confirms
 * one on the kernel's page after a step-up at the stand-in provider and lets
 * the other lapse into a handoff to the officer. The officer is demoted on
 * day 12: from then on every act is refused, nothing new is staged, and the
 * agent hands the work back to the officer, who stays accountable. A worker
 * that dies mid-act on day 5 and a deploy on day 20 change no outcome. Every
 * act is in the kernel's audit with the agent, the mode, the officer and the
 * task's one correlation id.
 *
 * Then the external variant: a scripted MCP client, authenticated as the
 * cloud agent, replays the same day script over the fixture's agent surface
 * and ends in the same records. The scripted model and client stand in for
 * a model; nothing reaches a provider.
 *
 * The fixture's domain and agent are `packages/kernel-fixture`'s; the suite
 * lives here, beside the engine it runs on, because the fixture reaches the
 * kernel only through its published entry points and this journey drives
 * the kernel's own domain code in memory.
 */
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import type { WorkflowBundle } from "@temporalio/worker";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuditEnvelope } from "@yourfriendaaron/capability";
import { createAgentTaskActivities, createNativeHarness, createTemporalTaskStarter, drainTriggers, operationIdOf } from "../../src/index.js";
import type { AgentTaskActivities, TaskEnd } from "../../src/index.js";
import { callOfAct, createMemoryAgentTaskStore, endWithText, scriptedModel } from "../../src/testing.js";
import { WORKFLOWS, bundle, fixturePath, freshQueue, startWorker, timeSkippingEnvironment } from "../support/temporal.js";
import { until } from "../support/until.js";
import { INBOX_NAMES } from "../../../kernel/src/domain/inbox.js";
import { GRANT_WATCHER } from "../../../kernel-fixture/src/agents/grant-watcher.js";
import { FUNDING_NAMES } from "../../../kernel-fixture/src/capabilities/funding-grant/names.js";
import { J1_PEOPLE } from "../../../kernel-fixture/src/capabilities/funding-grant/seed.js";
import { fundingMcpSurface, scriptedMcpClient } from "./mcp.js";
import { AGENT_HANDOFF, AGENT_WAKES, DAY_SCRIPT, PURCHASE_REQUEST_IDS, scriptedRounds } from "./script.js";
import type { JourneyEvent } from "./script.js";
import { createJourneyWorld } from "./world.js";
import type { JourneyRecords, JourneyWorld } from "./world.js";

const HOUR_MS = 3600 * 1000;
const MANAGER = J1_PEOPLE.grant_manager;
const OFFICER = J1_PEOPLE.finance_officer;

/** Where J1 ends, by business reference, whichever client drove the agent. */
const SHARED_RECORDS: JourneyRecords = {
  purchase_requests: [
    { reference: "PR-1", amount_minor: 1_200_000 },
    { reference: "PR-2", amount_minor: 1_500_000 },
    { reference: "PR-3", amount_minor: 2_000_000 },
    { reference: "PR-4", amount_minor: 1_100_000 },
  ],
  // Two holds, both staged before the demotion; nothing after it.
  holds: [
    { purchase_request: "PR-1", status: "confirmed", settled_by: MANAGER },
    { purchase_request: "PR-2", status: "lapsed" },
  ],
  inbox: [
    { kind: "staged_act", about: "PR-1", status: "confirmed", recipient: MANAGER },
    { kind: "staged_act", about: "PR-2", status: "lapsed", recipient: MANAGER },
    // The lapse is handed to the accountable person: the officer, still holding a role then.
    { kind: "handoff", about: "PR-2", status: "open", recipient: OFFICER },
  ],
};

const PRICING = {
  currency: "USD",
  round_timeout_seconds: 60,
  max_output_tokens: GRANT_WATCHER.model_policy.max_output_tokens,
  input_price_micro_per_token: 1,
  output_price_micro_per_token: 5,
  chars_per_token: 4,
} as const;

let env: TestWorkflowEnvironment;
let current: WorkflowBundle;
let next: WorkflowBundle;

beforeAll(async () => {
  env = await timeSkippingEnvironment();
  // Today's workflow code, and the next deploy's: a step after each wait behind `patched()`.
  [current, next] = await Promise.all([bundle(WORKFLOWS), bundle(fixturePath("workflows-next-patched.ts"))]);
}, 120_000);

afterAll(async () => {
  await env?.teardown();
});

function agentRows(audit: readonly AuditEnvelope[], agentSub: string): AuditEnvelope[] {
  return audit.filter((row) => row.principal.sub === agentSub);
}

describe("journey J1: a grant watcher on simulated time, natively", () => {
  it("stages two holds, survives a crash and a deploy, and stops at the demotion with a handoff to the officer", async () => {
    // real time: a durable-work suite runs in under 60 s of wall time per workflow (standing decision).
    const wallStart = Date.now();
    let simMs = await env.currentTimeMs();
    const now = () => new Date(simMs);
    const startMs = simMs;
    const world = await createJourneyWorld({ now });
    try {
      const { spec } = world;
      const tasks = createMemoryAgentTaskStore();
      const harness = createNativeHarness({
        model: scriptedModel({ rounds: scriptedRounds() }),
        model_name: GRANT_WATCHER.model_policy.model,
        provider: "scripted",
        offered_capabilities: GRANT_WATCHER.offered_capabilities,
        database: GRANT_WATCHER.app,
        retention_days: GRANT_WATCHER.execution_profile.retention_days,
        instructions: GRANT_WATCHER.instructions,
        pricing: PRICING,
        ledger: world.kernel.ledger,
        logger: world.logger,
        now,
      });
      const activities = createAgentTaskActivities({
        registry: world.registry,
        invoke: world.invoke,
        verifier: world.kernel.verifier,
        authority: { envelope: world.kernel.envelope, inbox: world.kernel.inboxPort, token: world.kernel.token },
        store: tasks,
        harness,
        logger: world.logger,
        now,
        // The purchase request a record-change trigger started the task for, read from the app's own store.
        subjectExists: async ({ resource_type, id }) =>
          resource_type === FUNDING_NAMES.resource_purchase_request && !world.store.purchaseRequests.has(id) ? "gone" : "exists",
      });
      // The first worker dies during PR-2's hold: the capability committed, the engine never heard.
      let crashed = false;
      const dying: AgentTaskActivities = {
        ...activities,
        act: async (args) => {
          const outcome = await activities.act(args);
          const call = callOfAct(tasks, args);
          const input = call?.input as { purchase_request_id?: string };
          if (!crashed && call?.name === `${FUNDING_NAMES.app}_${FUNDING_NAMES.stage_hold}` && input.purchase_request_id === "pur_2") {
            crashed = true;
            throw new Error("The worker process died before the act's answer reached the engine.");
          }
          return outcome;
        },
      };
      const taskQueue = freshQueue();
      let worker = await startWorker({ env, taskQueue, workflowBundle: current, activities: dying });
      const starter = createTemporalTaskStarter({ client: env.client, taskQueue });
      const task = () => tasks.tasks.get(spec.task_id);
      const waits = () => task()?.steps.filter((step) => step.kind === "wait").length ?? 0;
      const ended = () => task()?.status === "handed_off";

      const run = async (event: JourneyEvent): Promise<void> => {
        switch (event.kind) {
          case "purchase_request": {
            const before = waits();
            const wasEnded = ended();
            await world.submitPurchaseRequest(event.reference, event.amount_minor);
            expect(await world.recordTriggers()).toBe(1);
            const drained = await drainTriggers({ store: world.triggers, starter, route: world.route, logger: world.logger, now });
            expect(drained).toMatchObject({ dispatched: 1, deferred: 0, failed: 0 });
            if (!wasEnded) await until(() => waits() > before || ended() || crashed, `the agent to settle after ${event.reference}`);
            return;
          }
          case "confirm_hold":
            await world.confirmHold(event.purchase_request);
            return;
          case "worker_crash": {
            await until(() => crashed, "the worker to die");
            const before = waits();
            await worker.stop();
            // The act's retry waits on the queue for the replacement worker. (The time-skipping server does not
            // skip while an activity is outstanding, so the replacement starts at once rather than an hour on.)
            worker = await startWorker({ env, taskQueue, workflowBundle: current, activities });
            await until(() => waits() > before, "the new worker to finish PR-2's round");
            return;
          }
          case "demote_finance_officer":
            world.demoteFinanceOfficer();
            return;
          case "deploy":
            await worker.stop();
            worker = await startWorker({ env, taskQueue, workflowBundle: next, activities });
            return;
          case "tick":
            return;
        }
      };

      for (const step of DAY_SCRIPT) {
        const target = startMs + step.at_hours * HOUR_MS;
        const at = await env.currentTimeMs();
        if (target > at) await env.sleep(target - at);
        simMs = await env.currentTimeMs();
        await world.kernel.drain();
        await run(step.event);
      }
      const end: TaskEnd = await env.client.workflow.getHandle(spec.task_id).result();
      await worker.stop();

      // The business outcome, and the officer's handoff from the agent task.
      expect(world.records()).toEqual({
        ...SHARED_RECORDS,
        inbox: [...SHARED_RECORDS.inbox, { kind: "handoff", about: "agent_task", status: "open", recipient: OFFICER }],
      });
      expect(endWithText(tasks, end)).toEqual({ kind: "handed_off", reason: "agent_asked", handoff: AGENT_HANDOFF });
      expect(task()).toMatchObject({ status: "handed_off", handoff: AGENT_HANDOFF, requester_sub: OFFICER, mode: "on_request" });
      const handoff = [...world.kernel.inbox.items.values()].find((item) => item.refId === spec.task_id);
      expect(handoff).toMatchObject({ kind: "handoff", recipientSub: OFFICER, handoff: AGENT_HANDOFF, correlationId: spec.correlation_id });

      // Each act once: R1 and R4 read, R2 and R5 stage, R7's read and stage are refused after the demotion.
      const acts = task()!.acts.map((act) => [act.operation_id, act.capability, act.outcome]);
      expect(acts).toEqual([
        [operationIdOf(spec.task_id, 1, 0), FUNDING_NAMES.read_funding_grant, "done"],
        [operationIdOf(spec.task_id, 1, 1), FUNDING_NAMES.read_purchase_request, "done"],
        [operationIdOf(spec.task_id, 2, 0), FUNDING_NAMES.stage_hold, "staged"],
        [operationIdOf(spec.task_id, 4, 0), FUNDING_NAMES.read_funding_grant, "done"],
        [operationIdOf(spec.task_id, 4, 1), FUNDING_NAMES.read_purchase_request, "done"],
        [operationIdOf(spec.task_id, 5, 0), FUNDING_NAMES.stage_hold, "staged"],
        [operationIdOf(spec.task_id, 7, 0), FUNDING_NAMES.read_purchase_request, "refused"],
        [operationIdOf(spec.task_id, 7, 1), FUNDING_NAMES.stage_hold, "refused"],
      ]);

      // The crash: PR-2's hold reached the grant manager's inbox once, though its act ran twice.
      expect(world.inboxPosts.map((post) => post.ref_id)).toEqual(["hld_1", "hld_2"]);
      expect(world.app.logs.filter((line) => line.event === "idempotent_replay").map((line) => line.fields["capability"])).toEqual([
        FUNDING_NAMES.stage_hold,
      ]);
      // The deploy: the waiting task woke on PR-3 under the next workflow code.
      expect(task()!.steps.some((step) => step.summary === "patched: woke by trigger")).toBe(true);
      // After the task ended, PR-4's trigger reached no task.
      expect(world.app.logs.filter((line) => line.event === "agent_trigger_dispatched").map((line) => line.fields["outcome"])).toEqual([
        "started_or_signalled",
        "started_or_signalled",
        "started_or_signalled",
        "closed",
      ]);
      expect(PURCHASE_REQUEST_IDS.map((id) => world.store.holdFor(id)?.status ?? "none")).toEqual(["confirmed", "lapsed", "none", "none"]);

      // The kernel's audit: every act names the agent, the officer it acts for and the task's correlation id;
      // each admitted act names the mode and the envelope (`AUD-06f`). R7's refusals came before admission.
      const audit = world.kernelAudit();
      const rows = agentRows(audit, spec.agent.sub);
      expect(rows.map((row) => [row.action, row.result])).toEqual([
        [`funding.${FUNDING_NAMES.read_funding_grant}`, "success"],
        [`funding.${FUNDING_NAMES.read_purchase_request}`, "success"],
        [`funding.${FUNDING_NAMES.stage_hold}`, "success"],
        [`funding.${FUNDING_NAMES.read_funding_grant}`, "success"],
        [`funding.${FUNDING_NAMES.read_purchase_request}`, "success"],
        [`funding.${FUNDING_NAMES.stage_hold}`, "success"],
        // The crash's retry: a replay of the stored answer, its own row, no second hold (`CAP-23`).
        [`funding.${FUNDING_NAMES.stage_hold}`, "success"],
        [`funding.${FUNDING_NAMES.read_purchase_request}`, "denied"],
        [`funding.${FUNDING_NAMES.stage_hold}`, "denied"],
      ]);
      for (const row of rows) {
        expect(row).toMatchObject({ principal: { sub: spec.agent.sub, type: "agent" }, acting_for: { sub: OFFICER, type: "user" } });
        expect(row.request.correlation_id).toBe(spec.correlation_id);
        if (row.result === "success") {
          expect(row.extra).toMatchObject({ authority_mode: "on_request", envelope_id: spec.envelope_id });
        } else {
          expect(row).toMatchObject({ denied_reason: "missing_scope" });
        }
      }
      // The kernel's own rows for the holds: the lapse and both outcomes thread the same correlation id.
      const lapse = audit.filter((row) => row.action === INBOX_NAMES.lapse_action);
      expect(lapse.map((row) => row.request.correlation_id)).toEqual([spec.correlation_id]);
      const settled = audit.filter((row) => row.action === `funding.${FUNDING_NAMES.settle_hold}`);
      expect(settled.map((row) => [row.principal.sub, row.request.correlation_id])).toEqual([
        [INBOX_NAMES.kernel_service_sub, spec.correlation_id],
        [INBOX_NAMES.kernel_service_sub, spec.correlation_id],
      ]);
      expect(audit.filter((row) => row.action === INBOX_NAMES.confirm_action).map((row) => row.principal.sub)).toEqual([MANAGER]);

      // Standing decision: a durable-work suite runs in under 60 s per journey workflow.
      expect(Date.now() - wallStart).toBeLessThan(60_000);
    } finally {
      await world.close();
    }
  }, 180_000);
});

describe("journey J1 through a scripted external MCP client acting as the cloud agent", () => {
  it("replays the day script over the agent surface and ends in the same records", async () => {
    let simMs = Date.now();
    const now = () => new Date(simMs);
    const startMs = simMs;
    const world: JourneyWorld = await createJourneyWorld({ now });
    try {
      const client = scriptedMcpClient(world, fundingMcpSurface(world));
      const refused: string[] = [];
      let wake = 0;
      let stopped = false;
      for (const step of DAY_SCRIPT) {
        simMs = startMs + step.at_hours * HOUR_MS;
        await world.kernel.drain();
        const event = step.event;
        switch (event.kind) {
          case "purchase_request": {
            await world.submitPurchaseRequest(event.reference, event.amount_minor);
            const rounds = AGENT_WAKES[wake];
            wake += 1;
            // The external agent stops at its first refusal, as the native one hands off.
            if (rounds === undefined || stopped) break;
            for (const [round, calls] of rounds.entries()) {
              for (const [index, call] of calls.entries()) {
                const answer = await client.call(call, `external:${String(wake)}:r${String(round)}:c${String(index)}`);
                if (!answer.ok) refused.push(`${call.name}:${answer.code}`);
              }
            }
            stopped = refused.length > 0;
            break;
          }
          case "confirm_hold":
            await world.confirmHold(event.purchase_request);
            break;
          case "demote_finance_officer":
            world.demoteFinanceOfficer();
            break;
          // No engine: the external agent has no worker to crash and no workflow to deploy.
          case "worker_crash":
          case "deploy":
          case "tick":
            break;
        }
      }

      expect(world.records()).toEqual(SHARED_RECORDS);
      // After the demotion the surface lists no tool the officer's authority still reaches.
      expect(refused).toEqual([`funding_${FUNDING_NAMES.read_purchase_request}:not_found`, `funding_${FUNDING_NAMES.stage_hold}:not_found`]);
      const rows = agentRows(world.kernelAudit(), world.spec.agent.sub);
      expect(rows.filter((row) => row.result === "success")).toHaveLength(6);
      for (const row of rows) {
        expect(row).toMatchObject({ principal: { sub: world.spec.agent.sub, type: "agent" }, acting_for: { sub: OFFICER, type: "user" } });
        expect(row.request.correlation_id).toBe(world.spec.correlation_id);
        expect(row.extra).toMatchObject({ authority_mode: "on_request", envelope_id: world.spec.envelope_id });
      }
    } finally {
      await world.close();
    }
  }, 60_000);
});
