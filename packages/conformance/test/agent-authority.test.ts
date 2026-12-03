/**
 * The live authority check (`CAP-30`, `AUTHZ-15`): the real invoker,
 * wired to the check's kernel stand-in, answers every scenario as the
 * contract says; a runtime that caches the envelope, admits past it,
 * refuses everything or lets a kernel failure escape fails, naming the
 * scenario and its rule. An agent definition's read set is resource types
 * and data classes (`CAP-30e`): the fixture's grant watcher passes, and a
 * record list, an extra key or an unknown class fails.
 *
 * The runtime is imported by relative path because this pack must not depend
 * on `@yourfriendaaron/capability`; only the test reads it.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AGENT_AUTHORITY_SCENARIOS, checkAgentAuthority, checkAgentReadSet, checkNotAgentReachable } from "../src/index.js";
import type { AgentAuthorityObservation, AgentAuthorityProbe, AgentAuthoritySubject } from "../src/index.js";
import {
  Registry,
  createInvoker,
  createMemoryHeldEffectStore,
  createMemoryAgentLedger,
  statusFor,
} from "../../capability/src/index.js";
import type { EnvelopeIntrospection, ExternalEffect, InvocationContext, ModelRoundDeclaration } from "../../capability/src/index.js";
import { captureLogger, createMemoryEffects } from "../../capability/src/testing.js";
import { descriptor, meta, testContext, testPorts } from "../../capability/test/helpers.js";
import { GRANT_WATCHER } from "../../kernel-fixture/src/agents/grant-watcher.js";
import { LAB_REPRODUCER } from "../../kernel-fixture/src/agents/lab-reproducer.js";
import { createLabRegistry } from "../../kernel-fixture/src/capabilities/lab/lab.js";
import { createLabStore } from "../../kernel-fixture/src/capabilities/lab/store.js";
import { AGENT_RUNTIME_NAMES } from "../../agent-runtime/src/names.js";
import { createFundingGrantRegistry } from "../../kernel-fixture/src/capabilities/funding-grant/funding-grant.js";
import { createFundingGrantStore } from "../../kernel-fixture/src/capabilities/funding-grant/store.js";
import { expectCites } from "./corpus.js";

const NOW = new Date("2026-05-08T18:54:00.123Z");
const EFFECT: ExternalEffect = { provider: "mailer", target: "msg_01", idempotency_key: "firm_frm_01_welcome" };
const ROUND: ModelRoundDeclaration = {
  currency: "USD",
  round_timeout_seconds: 120,
  max_output_tokens: 1000,
  input_price_micro_per_token: 2,
  output_price_micro_per_token: 10,
  chars_per_token: 4,
};

const SUBJECT: AgentAuthoritySubject = {
  app: "crm",
  agent_sub: "agt_01K9WATCHER0000000000000",
  requester_sub: "usr_alice",
  envelope_id: "env_01K9ENVE0PE000000000000000",
  now: NOW,
  act: { name: "create_firm", resource_type: "crm.firm", data_class: "internal" },
  on_confirm: "settle_firm",
  round: "summarise_firm",
  owned: "post_firm_note",
};

/** The real pipeline, its ports the shipped in-memory ones, its kernel the check's. */
async function realRuntime(probe: AgentAuthorityProbe): Promise<AgentAuthorityObservation> {
  const unused = async (): Promise<never> => {
    throw new Error("not used by this check");
  };
  const failing = async (): Promise<never> => {
    throw new Error("The store is down.");
  };
  const held = createMemoryHeldEffectStore();
  const ledger = createMemoryAgentLedger({ now: () => NOW });
  ledger.setBudget(SUBJECT.agent_sub, "USD", 1_000_000);
  const effects = createMemoryEffects();
  const logger = captureLogger();
  const { ports, rec } = testPorts({
    effects,
    logger,
    agent_authority: {
      // The check plays the kernel; its read set names data classes as plain strings.
      envelope: { introspect: async (args) => (await probe.introspect(args)) as EnvelopeIntrospection, revoke: async () => undefined },
      ledger: probe.ledger_fails ? { reserve: (args) => ledger.reserve(args), settle: failing, release: failing } : ledger,
      inbox: { post: unused },
      token: { exchange: unused },
      held_effects: probe.held_store_fails ? { ...held, hold: failing } : held,
    },
  });

  let ran = 0;
  const registry = new Registry();
  const act = registry.define(
    descriptor({
      handler: async (_input: unknown, ctx: InvocationContext) => {
        ran += 1;
        await ctx.dispatch(EFFECT);
        return { firm: { id: "frm_01", name: "Northwind" } };
      },
      // The staged act whose confirmation `settle_firm` delivers.
      confirmation: { confirmer_role: "crm.manager", four_eyes: true, on_confirm: SUBJECT.on_confirm },
    } as never),
  );
  const settle = registry.define(
    descriptor({
      name: SUBJECT.on_confirm,
      title: "Settle a firm",
      summary: "Record a manager's decision on a staged firm.",
      audit_action: `crm.${SUBJECT.on_confirm}`,
      rest: { method: "POST", path: "/v1/firms/settle", success: 200 },
      handler: async () => {
        ran += 1;
        return { firm: { id: "frm_01", name: "Northwind" } };
      },
    }),
  );
  const roundDescriptor = descriptor({
    name: SUBJECT.round,
    title: "Summarise a firm",
    summary: "Summarise a firm with a model.",
    audit_action: `crm.${SUBJECT.round}`,
    rest: { method: "POST", path: "/v1/firms/summarise", success: 200 },
    side_effects: ["write", "external"],
    rate_limit: { per_principal: "30/minute" },
    spend_cap: { currency: "USD", per_principal_per_day: 5 },
    model_round: ROUND,
    handler: async (_input: unknown, ctx: InvocationContext) => {
      ran += 1;
      ctx.reportSpend({ currency: "USD", amount: "0.004" });
      return { firm: { id: "frm_01", name: "Northwind" } };
    },
  } as never);
  delete (roundDescriptor as { idempotency?: unknown }).idempotency;
  const round = registry.define(roundDescriptor);
  // A note the agent owns (`CAP-19` owner form), whose handler dispatches the effect.
  const owned = registry.define(
    descriptor({
      name: SUBJECT.owned,
      title: "Post a firm note",
      summary: "Send a note on a firm the caller owns.",
      audit_action: `crm.${SUBJECT.owned}`,
      rest: { method: "POST", path: "/v1/firms/notes", success: 200 },
      visibility: { owner: "owner_sub" },
      idempotency: undefined,
      output: z.object({ id: z.string(), owner_sub: z.string() }),
      handler: async (_input: unknown, ctx: InvocationContext) => {
        ran += 1;
        await ctx.dispatch(EFFECT);
        return { id: "nte_01", owner_sub: ctx.acting_for.sub };
      },
    } as never),
  );
  // The records are in memory: the owner check on the returned record is the gate (`AUTHZ-10`).
  ports.visibilitySession = { begin: async () => undefined };
  const caps = new Map([[act.name, act], [settle.name, settle], [round.name, round], [owned.name, owned]]);
  const cap = caps.get(probe.capability);
  if (cap === undefined) throw new Error(`No capability ${probe.capability}.`);

  const invoke = createInvoker(ports, { registry });
  const context = testContext({
    principal: { sub: SUBJECT.agent_sub, type: "agent" },
    // Own account: the token carries no `act`, so the agent acts for itself (`IDN-14d`).
    acting_for: probe.acting_for_self ? { sub: SUBJECT.agent_sub, type: "agent" } : { sub: SUBJECT.requester_sub, type: "user" },
    ...(probe.envelope_on_token ? { envelope_id: SUBJECT.envelope_id } : {}),
  });

  let observed: AgentAuthorityObservation = { status: 0, handler_ran: false, sent: 0, held: 0, logged: 0 };
  for (let i = 0; i < probe.invocations; i += 1) {
    const before = { ran, sent: effects.sent.length, held: effects.outcomes.filter((o) => o.outcome === "held").length, logged: logger.lines.length, rows: rec.rows.length };
    let status = 200;
    try {
      await invoke(cap, { name: "Northwind" }, context, { ...meta, correlation_id: `cor_${String(i)}` });
    } catch (error) {
      status = statusFor(error);
    }
    const refusal = rec.rows.slice(before.rows).find((row) => row.result === "denied");
    observed = {
      status,
      ...(refusal?.denied_reason === undefined ? {} : { denied_reason: refusal.denied_reason }),
      handler_ran: ran > before.ran,
      sent: effects.sent.length - before.sent,
      held: effects.outcomes.filter((o) => o.outcome === "held").length - before.held,
      logged: logger.lines.length - before.logged,
    };
  }
  return observed;
}

describe("checkAgentAuthority", () => {
  it("passes the real invoker in every scenario", async () => {
    const verdict = await checkAgentAuthority({ subject: SUBJECT, run: realRuntime });
    expect(verdict.findings).toEqual([]);
    expect(verdict.report).toContain(`holds in all ${String(AGENT_AUTHORITY_SCENARIOS.length)} scenarios`);
  });

  it("fails a runtime that reads the envelope once and caches it, citing CAP-30", async () => {
    const verdict = await checkAgentAuthority({
      subject: SUBJECT,
      run: (probe) => {
        let first: ReturnType<AgentAuthorityProbe["introspect"]> | undefined;
        return realRuntime({ ...probe, introspect: (args) => (first ??= probe.introspect(args)) });
      },
    });
    expect(verdict.findings.map((finding) => finding.scenario)).toEqual([
      "refuses the next invocation once the agent is paused",
      "holds the effect when the agent is paused after admission",
      "holds the effect when the requester is demoted after admission",
      "holds the effect when the envelope is revoked after admission",
      "holds the effect when the kernel fails after admission",
      "answers and logs when recording a hold fails",
      "holds the effect when the mandate is revoked after admission",
      "holds the effect when the grantor is demoted after admission",
    ]);
    for (const finding of verdict.findings) expectCites(finding.message, finding.scenario, ["CAP-30", "CAP-30b", "CAP-30d", "AUTHZ-15b"]);
  });

  it("fails a runtime that admits whatever the kernel answers, citing CAP-30a and AUTHZ-15", async () => {
    const admitsAll = async (): Promise<AgentAuthorityObservation> => ({ status: 200, handler_ran: true, sent: 1, held: 0, logged: 0 });
    const verdict = await checkAgentAuthority({ subject: SUBJECT, run: admitsAll });
    const named = verdict.findings.map((finding) => finding.scenario);
    expect(named).toContain("refuses an act outside the envelope's capabilities");
    expect(named).toContain("refuses a mandated act whose capability declares no mandate_policy");
    expect(named).toContain("refuses a mandated act whose mandate was revoked");
    expect(named).toContain("refuses an own-account act on a capability with no owner relation");
    expect(named).toContain("refuses an own-account act that stages an effect");
    expect(named).toContain("answers 404 for a resource type outside the read set");
    expect(named).not.toContain("admits an act inside the envelope");
    expect(verdict.report).toContain("status 200, not 403");
    expectCites(verdict.report, "admits everything", ["CAP-30a", "AUTHZ-15a", "AUTHZ-15b", "AUTHZ-15c", "CAP-31", "SEC-21f"]);
  });

  it("fails a runtime that refuses everything, at the baseline", async () => {
    const refusesAll = async (): Promise<AgentAuthorityObservation> => ({ status: 503, denied_reason: "other", handler_ran: false, sent: 0, held: 0, logged: 1 });
    const verdict = await checkAgentAuthority({ subject: SUBJECT, run: refusesAll });
    expect(verdict.findings[0]?.scenario).toBe("admits an act inside the envelope");
    expect(verdict.findings[0]?.message).toContain("a runtime that refuses it proves nothing");
  });

  it("fails a runtime that lets a kernel failure escape, citing CAP-30d", async () => {
    const escapes = async (probe: AgentAuthorityProbe): Promise<AgentAuthorityObservation> => {
      await probe.introspect({ envelope_id: SUBJECT.envelope_id });
      return { status: 200, handler_ran: true, sent: 1, held: 0, logged: 0 };
    };
    const verdict = await checkAgentAuthority({ subject: SUBJECT, run: escapes });
    const finding = verdict.findings.find((entry) => entry.scenario === "refuses when the kernel cannot be reached");
    expect(finding?.message).toContain("the run threw");
    expectCites(finding?.message ?? "", "escapes", ["CAP-30d"]);
  });
});

describe("checkAgentReadSet", () => {
  const fundingTypes = (): string[] => {
    const registry = createFundingGrantRegistry({ store: createFundingGrantStore(), now: () => NOW, newId: (prefix) => `${prefix}_01` });
    return [...new Set([...registry.all()].map((cap) => cap.resource_type))];
  };

  it("passes the fixture's grant watcher against the funding app's registry", () => {
    const verdict = checkAgentReadSet({ definitions: [GRANT_WATCHER], resourceTypes: fundingTypes() });
    expect(verdict.findings).toEqual([]);
  });

  it("passes the fixture's lab reproducer against the lab app's registry and its start_worker_task", () => {
    const registry = createLabRegistry({ store: createLabStore(), now: () => NOW, newId: (prefix) => `${prefix}_01` });
    const resourceTypes = [...new Set([...registry.all()].map((cap) => cap.resource_type)), `lab.${AGENT_RUNTIME_NAMES.worker_task_resource}`];
    expect(checkAgentReadSet({ definitions: [LAB_REPRODUCER], resourceTypes }).findings).toEqual([]);
  });

  it.each([
    ["a record list", { resource_types: ["crm.firm:frm_01", "frm_02"], data_classes: ["internal"] }, "which no capability of the app declares"],
    ["an extra key", { resource_types: ["crm.firm"], data_classes: ["internal"], records: ["frm_01"] }, "carries records"],
    ["an unknown data class", { resource_types: ["crm.firm"], data_classes: ["secret"] }, "which is no data class"],
    ["no resource types list", { data_classes: ["internal"] }, "is not a list of resource type names"],
    ["a list in place of the set", ["frm_01"], "is not an object"],
  ])("fails %s, citing CAP-30e", (_name, read_set, text) => {
    const verdict = checkAgentReadSet({ definitions: [{ name: "watcher", app: "crm", read_set }], resourceTypes: ["crm.firm"] });
    expect(verdict.ok).toBe(false);
    expect(verdict.report).toContain(text);
    expectCites(verdict.findings[0]?.message ?? "", "checkAgentReadSet", ["CAP-30e"]);
  });
});

describe("checkNotAgentReachable", () => {
  const row = (fields: Partial<{ name: string; resource_type: string; side_effects: string[]; surfaces: string[]; agent_reachable: false }>) => ({
    name: "draft_mandate",
    resource_type: "kernel.mandate",
    side_effects: ["write"],
    surfaces: ["rest", "ui", "cli"],
    ...fields,
  });

  it("passes a mandate or grant write declaring agent_reachable: false, and a read or another type without it", () => {
    const verdict = checkNotAgentReachable({
      snapshot: [
        row({ agent_reachable: false }),
        row({ name: "create_grant", resource_type: "kernel.grant", agent_reachable: false }),
        row({ name: "list_mandates", side_effects: ["read"] }),
        row({ name: "create_firm", resource_type: "crm.firm", surfaces: ["rest", "mcp"] }),
      ],
    });
    expect(verdict.findings).toEqual([]);
  });

  it.each([
    ["a mandate draft an agent can reach", row({}), "kernel.mandate"],
    ["a grant write an agent can reach", row({ name: "create_grant", resource_type: "kernel.grant" }), "kernel.grant"],
    ["an agent definition's grant written without it", row({ name: "register_agent_definition", resource_type: "kernel.agent_definition" }), "kernel.agent_definition"],
    ["a destructive mandate write", row({ name: "revoke_mandate", side_effects: ["write", "destructive"] }), "kernel.mandate"],
    ["one declaring it yet offered on mcp", row({ agent_reachable: false, surfaces: ["rest", "mcp"] }), "offered on mcp"],
  ])("fails %s, citing IDN-15", (_name, capability, text) => {
    const verdict = checkNotAgentReachable({ snapshot: [capability] });
    expect(verdict.ok).toBe(false);
    expect(verdict.report).toContain(text);
    expectCites(verdict.findings[0]?.message ?? "", "checkNotAgentReachable", ["IDN-15"]);
  });

  it("guards the resource types a caller names", () => {
    const verdict = checkNotAgentReachable({ snapshot: [row({ resource_type: "crm.policy" })], guarded: ["crm.policy"] });
    expect(verdict.ok).toBe(false);
  });
});
