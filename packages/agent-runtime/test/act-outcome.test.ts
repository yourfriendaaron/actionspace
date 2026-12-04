/**
 * How the act activity labels a mandated act (as-8wp.5, `AUTHZ-15b`): on a
 * capability that declares confirmation, one the pipeline found inside its
 * entry's bounds ran and is recorded `done`; one outside them was staged for
 * the grantor and is recorded `staged`. No Temporal: the activity alone, over
 * an invoker that answers as the pipeline's step 5a does.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Conflict, DomainError, PayeeRefused, Registry, SpendCapReached } from "@yourfriendaaron/capability";
import { buildAuthzContext } from "@yourfriendaaron/capability/testing";
import type { Invoke, Logger } from "@yourfriendaaron/capability";
import { AGENT_ACT_SURFACE, createAgentTaskActivities } from "../src/index.js";
import { createMemoryAgentTaskStore } from "../src/testing.js";
import type { AgentTaskSpec, Harness } from "../src/index.js";

const SPEC: AgentTaskSpec = {
  task_id: "tsk_outcome",
  app: "crm",
  agent: { sub: "agt_outcome", name: "keeper", version: "1.0.0", definition_hash: "0".repeat(64) },
  mode: "mandated",
  envelope_id: "env_outcome",
  request_id: "mdt_outcome",
  requester_sub: "usr_grantor",
  authority_id: "mdt_outcome",
  accountable_sub: "usr_grantor",
  correlation_id: "cor_outcome",
  plan: "Hold what the mandate allows.",
  limits: { max_rounds: 5, wall_clock_seconds: 600 },
  model_backoff: { initial_seconds: 30, max_seconds: 600, max_attempts: 2 },
  execution_profile: { native_tools: [], network: [], credential_destinations: [], storage: [], retention_days: 0 },
};

function activitiesFor(within: boolean | undefined, invokeRefusal?: Error) {
  const registry = new Registry();
  registry.registerAgentDefinitions([{ name: "test-agent", read_set: { resource_types: [] } }]);
  registry.define({
    name: "hold_firm",
    title: "Hold a firm",
    summary: "Holds a firm, staged for a confirmer outside a mandate's bounds.",
    required_scope: "crm:firm.hold",
    side_effects: ["write"],
    audit_action: "crm.hold_firm",
    data_class: "internal",
    resource_type: "crm.firm",
    surfaces: [AGENT_ACT_SURFACE, "rest"],
    rest: { method: "POST", path: "/v1/firms/hold", success: 200 },
    idempotency: "key",
    confirmation: { confirmer_role: "crm.manager", four_eyes: true, on_confirm: "settle_firm" },
    concurrency: { none: true, reason: "a hold is keyed on its operation" },
    reversal: { none: true, reason: "a confirmer settles it" },
    failure_states: [],
    input: z.strictObject({ name: z.string().max(64) }),
    output: z.object({ held: z.boolean() }),
    handler: async () => ({ held: true }),
  });
  // Step 5a's answer: the act's standing against its entry, told before the handler runs.
  const invoke = (async (_cap, _input, _ctx, meta) => {
    if (invokeRefusal !== undefined) throw invokeRefusal;
    if (within !== undefined) meta.onMandatedAct?.({ within });
    return { held: true };
  }) as Invoke;
  const store = createMemoryAgentTaskStore();
  const unused = async (): Promise<never> => {
    throw new Error("not used by this suite");
  };
  const activities = createAgentTaskActivities({
    registry,
    invoke,
    verifier: {
      verify: async () =>
        buildAuthzContext({
          principal: { sub: SPEC.agent.sub, type: "agent" },
          acting_for: { sub: "usr_grantor", type: "user" },
          roles: [],
          scopes: ["crm:firm.hold"],
          claims: "fresh",
          envelope_id: SPEC.envelope_id,
          token: { jti: "tok_outcome", iss: "https://kernel.test", aud: "crm", exp: 4102444800 },
        }),
    },
    authority: {
      envelope: { introspect: unused, revoke: unused },
      inbox: { post: unused },
      token: { exchange: async () => ({ access_token: "tok", exp: 4102444800 }) },
    },
    store,
    harness: { provider: "none", round: unused } as unknown as Harness,
    logger: { internal: () => undefined } as unknown as Logger,
  });
  return { activities, store };
}

/** One act on a recorded mandated task, over an invoker that answers `within` or throws `refusal`. */
async function actOnce(within: boolean | undefined, refusal?: Error) {
  const { activities, store } = activitiesFor(within, refusal);
  await store.create({ task_id: SPEC.task_id, agent_sub: SPEC.agent.sub, definition_hash: SPEC.agent.definition_hash, mode: "mandated", envelope_id: SPEC.envelope_id, requester_sub: "usr_grantor", trigger_id: "trg", plan: SPEC.plan, execution_profile: SPEC.execution_profile });
  const answer = await activities.act({ spec: SPEC, round: 1, index: 0, step: 3, call: { name: "crm_hold_firm", input: { name: "Northwind" } }, offered: ["crm_hold_firm"] });
  return { answer, acts: store.tasks.get(SPEC.task_id)?.acts };
}

describe("a mandated act's recorded outcome (AUTHZ-15b)", () => {
  it.each([
    ["inside its bounds runs", true, "done"],
    ["outside its bounds is staged for the grantor", false, "staged"],
  ] as const)("an act %s", async (_label, within, outcome) => {
    const { answer, acts } = await actOnce(within);
    expect(answer).toMatchObject({ kind: "result", result: { outcome, operation_id: "bop:tsk_outcome:3:0" } });
    expect(acts).toMatchObject([{ operation_id: "bop:tsk_outcome:3:0", outcome }]);
  });
});

describe("an act refused with a conflict (API-13, ERR-13)", () => {
  it("is thrown for a retry while its key is in flight, and recorded as nothing", async () => {
    const inFlight = new Conflict("idempotency_in_flight", "A request with this idempotency key is still running.");
    await expect(actOnce(undefined, inFlight)).rejects.toBe(inFlight);
  });

  it("is recorded refused for a business conflict, even one whose code starts the same", async () => {
    // Catches a match on the detail's prefix, which retries a settled refusal until the task's limit.
    const { answer } = await actOnce(undefined, new Conflict("idempotency_in_flight_report", "The report is closed."));
    expect(answer).toMatchObject({ kind: "result", result: { outcome: "refused", error_code: "conflict" } });
  });
});

describe("a no_consent refusal's handoff (CNT-04, point 21)", () => {
  const noConsent = (extensions: Record<string, string>) =>
    new DomainError({
      code: "crm.no_consent",
      detail: "No consent on that channel.",
      status: 403,
      extensions: { reason: "no_consent", ...extensions },
    });

  const refuseWith = async (err: Error): Promise<Record<string, unknown>> => (await actOnce(undefined, err)).answer as Record<string, unknown>;

  it("hands the task off naming the contact id and kind when the problem carries the core's own shapes", async () => {
    expect(await refuseWith(noConsent({ contact_id: "ct_01", kind: "repairs.visit_booked" }))).toMatchObject({
      kind: "consent_refused",
      refusal: { contact_id: "ct_01", kind: "repairs.visit_booked" },
    });
  });

  it("falls to the generic refusal when the extension's contact id or kind is over-long or odd-shaped", async () => {
    for (const extensions of [
      { contact_id: `ct_${"x".repeat(200)}`, kind: "repairs.visit_booked" },
      { contact_id: "ct bad id", kind: "repairs.visit_booked" },
      { contact_id: "ct_01", kind: `repairs.${"x".repeat(100)}` },
    ]) {
      const answer = await refuseWith(noConsent(extensions));
      // A refusal the core does not recognise reaches the model as any other domain error would, never as a handoff.
      expect(answer["kind"]).not.toBe("consent_refused");
      expect(answer["refusal"]).toBeUndefined();
    }
  });
});

describe("an act refused before its handler ran is recorded refused, and the task hands off at once", () => {
  it.each([
    ["a payout the payee check refused (SEC-34a, CAP-30g)", new PayeeRefused("payee_snapshot_mismatch"), "payee_refused", "conflict"],
    [
      "an act the ledger refused for a cap or bound, so the task hands off act_over_cap (CAP-18, CAP-34c)",
      new SpendCapReached("The mandate's, grantor's or organisation's budget is reached.", 60),
      "cap_refused",
      "spend_cap_reached",
    ],
  ] as const)("%s", async (_label, refusal, kind, error_code) => {
    const { answer, acts } = await actOnce(undefined, refusal);
    expect(answer).toMatchObject({ kind, result: { outcome: "refused", error_code } });
    expect(acts).toMatchObject([{ outcome: "refused" }]);
  });

  it("answers budget_refused for a model round the ledger refused inside the act (CAP-18)", async () => {
    expect((await actOnce(undefined, new SpendCapReached("The cloud agent's model budget is reached.", 60, true))).answer).toEqual({ kind: "budget_refused" });
  });
});
