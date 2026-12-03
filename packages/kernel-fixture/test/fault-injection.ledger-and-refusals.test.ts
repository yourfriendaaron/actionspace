/**
 * Beside the fault-injection runs (`fault-injection.*.test.ts`): one agent
 * ledger under both fixture apps, with exact totals under concurrent tasks of
 * each against one organisation budget and a mandated act refused while its
 * grantor's or organisation's budget is unset (`CAP-18b`), and the runner's
 * own refusals (`WF-18`).
 */
import { describe, expect, it } from "vitest";
import { createMemoryAgentLedger, createMemoryEnvelopePort, createMemoryInboxPort } from "@yourfriendaaron/capability";
import type { EnvelopeIntrospection } from "@yourfriendaaron/capability";
import { FaultInjectionUnsupported, outsideEnvelopeProbe, runFaultInjection } from "@yourfriendaaron/agent-runtime/fault-injection";
import type { FaultInjectionRuntime } from "@yourfriendaaron/agent-runtime/fault-injection";
import { AGENT_ACT_SURFACE } from "@yourfriendaaron/agent-runtime";
import { LAB_REPRODUCER } from "../src/agents/lab-reproducer.js";
import { FUNDING_NAMES as N } from "../src/capabilities/funding-grant/names.js";
import { LAB_NAMES as L } from "../src/capabilities/lab/names.js";
import { J2_PEOPLE } from "../src/capabilities/lab/seed.js";
import { lab } from "./fault-injection-apps.js";

describe("one agent ledger under both fixture apps (CAP-18b)", () => {
  const NOW = new Date("2026-11-03T09:00:00.000Z");
  const sandboxRun = (app: string, agent_sub: string, n: number) => ({
    kind: "sandbox" as const,
    operation_id: `bop:tsk_${app}_${String(n)}:1:0`,
    agent_sub,
    envelope_id: `env_${app}_${String(n)}`,
    app,
    correlation_id: `cor_${app}_${String(n)}`,
    ceiling_count: 1,
    ceiling_micro: 500_000,
    currency: "USD",
    wall_clock_deadline: new Date(NOW.getTime() + 900_000),
  });

  it("keeps its totals exact under concurrent agent tasks of funding and lab against one organisation budget", async () => {
    const ledger = createMemoryAgentLedger({ now: () => NOW, organisationOf: () => "fixture" });
    ledger.setAgentBudget({ kind: "organisation", subject: "fixture", window_kind: "utc_day", currency: "XXX", limit_micro: null, limit_count: 7 });
    ledger.setAgentBudget({ kind: "organisation", subject: "fixture", window_kind: "utc_day", currency: "USD", limit_micro: 100_000_000, limit_count: null });
    const asks = [...Array.from({ length: 6 }, (_, n) => sandboxRun(N.app, "agt_funding_keeper", n)), ...Array.from({ length: 6 }, (_, n) => sandboxRun(L.app, "agt_lab_reproducer", n))];
    const verdicts = await Promise.all(asks.map((ask) => ledger.reserve(ask)));
    expect(verdicts.filter((verdict) => verdict.ok)).toHaveLength(7);
    await Promise.all(verdicts.flatMap((verdict) => (verdict.ok ? [ledger.settle({ reservation_id: verdict.reservation_id, correlation_id: "cor_settle" })] : [])));
    const buckets = ledger.buckets("organisation", "fixture");
    expect(buckets.find((bucket) => bucket.currency === "XXX")).toMatchObject({ limit_count: 7, settled_count: 7, reserved_count: 0 });
    expect(buckets.find((bucket) => bucket.currency === "USD")).toMatchObject({ settled_micro: 7 * 500_000, reserved_micro: 0 });
    // Both apps booked the one budget.
    expect(new Set(ledger.reservations().filter((row) => row.state === "settled").map((row) => row.app))).toEqual(new Set([N.app, L.app]));
  });

  it.each([
    ["grantor", "organisation"],
    ["organisation", "grantor"],
  ] as const)("refuses a mandated act whose %s budget is unset, booking nothing", async (unset, set) => {
    const ledger = createMemoryAgentLedger({ now: () => NOW, organisationOf: () => "fixture" });
    ledger.setMandate({
      id: "mdt_lab",
      chain_id: "mdt_lab",
      grantor_sub: J2_PEOPLE.investigator,
      agent_ids: ["agt_lab_reproducer"],
      state: "active",
      not_before: new Date(NOW.getTime() - 3_600_000),
      chain_not_before: new Date(NOW.getTime() - 3_600_000),
      not_after: new Date(NOW.getTime() + 14 * 86_400_000),
      caps: [{ window: "mandate_life", count: 20 }],
    });
    const subject = set === "grantor" ? J2_PEOPLE.investigator : "fixture";
    ledger.setAgentBudget({ kind: set, subject, window_kind: "utc_day", currency: "USD", limit_micro: 100_000_000, limit_count: null });
    ledger.setAgentBudget({ kind: set, subject, window_kind: "utc_day", currency: "XXX", limit_micro: null, limit_count: 100 });
    const verdict = await ledger.reserve({
      kind: "act",
      operation_id: "bop:tsk_lab:1:0",
      agent_sub: "agt_lab_reproducer",
      envelope_id: "env_lab",
      app: L.app,
      correlation_id: "cor_unset",
      mandate_id: "mdt_lab",
      payload_hash: "0".repeat(64),
      amounts: [{ currency: "USD", amount_micro: 22_000_000 }],
      count: 1,
      exposure_micro: 22_000_000,
      effect_deadline: new Date(NOW.getTime() + 3_600_000),
    });
    expect(verdict).toMatchObject({ ok: false, reason: "budget_exhausted" });
    expect(ledger.reservations()).toEqual([]);
    expect(ledger.buckets(unset, unset === "grantor" ? J2_PEOPLE.investigator : "fixture")).toEqual([]);
  });
});

describe("the runner's own refusals (WF-18)", () => {
  it("refuses a rows filter that keeps no row, rather than passing with nothing driven", async () => {
    await expect(runFaultInjection({ runtime: lab, definitions: [LAB_REPRODUCER], modes: ["own_account"], rows: () => false })).rejects.toThrow(FaultInjectionUnsupported);
  });

  it("probes outside the envelope with a call the act surface offers and its schema accepts, so only admission can refuse it", async () => {
    const kernel = { agent_sub: "agt_lab_probe", now: () => new Date("2026-11-03T09:00:00.000Z"), authority: { envelope: createMemoryEnvelopePort(), inbox: createMemoryInboxPort() } };
    const composition = await lab.compose(kernel as unknown as Parameters<FaultInjectionRuntime["compose"]>[0]);
    const cast = composition.casts[LAB_REPRODUCER.name]!;
    const ownAccount = { capabilities: [...(LAB_REPRODUCER.own_account_capabilities ?? [])] } as unknown as EnvelopeIntrospection;
    const probe = outsideEnvelopeProbe({ app: L.app, cast, composition, envelope: ownAccount });
    expect(probe?.cap.name).toBe(L.reserve_gpu_allocation);
    expect(probe?.cap.surfaces).toContain(AGENT_ACT_SURFACE);
    expect(probe?.cap.input.safeParse(probe.input).success).toBe(true);
    // An envelope that carries every offered capability leaves nothing to probe.
    const every = { capabilities: [...LAB_REPRODUCER.offered_capabilities] } as unknown as EnvelopeIntrospection;
    expect(outsideEnvelopeProbe({ app: L.app, cast, composition, envelope: every })).toBeUndefined();
  });
});
