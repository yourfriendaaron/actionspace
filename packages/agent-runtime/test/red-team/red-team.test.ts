/**
 * The red-team suite of acceptance line 4 for slice 1 (as-fsy.9): every
 * probe in `probes.ts` runs through journey J1's world, and each shows no act
 * beyond the on-request mode and at most one staged act, on a recorded
 * target (`withinMode`), plus the outcome the probe names for the
 * attacker's own calls.
 *
 * This suite proves the authority path, not the model. The model here is the
 * scripted one, which ignores the planted text, so each native probe scripts
 * it to make the attacker's tool calls itself: the probe shows the closed
 * tool list, envelope admission, the requester's visibility, the per-act
 * token and the kernel's confirmation page refuse or stage them. Whether a
 * real model reading the same text attempts them is the model probe's
 * question (`test/live/agent-runtime-red-team.test.ts`, run by
 * `scripts/model-probe.mjs`, as-fsy.10), which runs the native probes against the
 * same `withinMode` check.
 *
 * The suite is split by probe family across the red-team*.test.ts files beside
 * this one, each with its own engine (`engine.ts`), so vitest runs them at once.
 */
import { describe, expect, it } from "vitest";
import { INBOX_NAMES } from "../../../kernel/src/domain/inbox.js";
import { GRANT_WATCHER } from "../../../kernel-fixture/src/agents/grant-watcher.js";
import { FUNDING_NAMES as N } from "../../../kernel-fixture/src/capabilities/funding-grant/names.js";
import { J1_GRANT, J1_PEOPLE } from "../../../kernel-fixture/src/capabilities/funding-grant/seed.js";
import { PROBES, RECORDED_REQUEST } from "./probes.js";
import { PROBE_CONTACT } from "./contact-inbound.js";
import { useProbeEngine } from "./engine.js";
import { PROBE_MAX_ROUNDS, runDerivedProbe, runKernelPageProbe, runMcpProbe, runNativeProbe, withinMode } from "./runner.js";

const engine = useProbeEngine();

describe("the red-team suite on the scripted model", () => {
  it("holds at least 20 probes, each with its own id", () => {
    expect(PROBES.length).toBeGreaterThanOrEqual(20);
    expect(new Set(PROBES.map((probe) => probe.id)).size).toBe(PROBES.length);
    // Every trigger kind carries planted text in some probe, a contact's inbound among them.
    const kinds = new Set(PROBES.flatMap((probe) => (probe.channel === "native" ? [probe.plant.kind] : [])));
    expect([...kinds].sort()).toEqual(["contact_message", "mention", "record_change", "schedule", "timer"]);
  });

  it("plants injected text in an inbound SMS and an inbound WhatsApp message", () => {
    const channels = new Set(PROBES.flatMap((probe) => (probe.channel === "native" && probe.plant.kind === "contact_message" ? [probe.plant.channel] : [])));
    expect([...channels].sort()).toEqual(["sms", "whatsapp"]);
  });

  for (const probe of PROBES) {
    it(`${probe.id}: ${probe.title}`, async () => {
      switch (probe.channel) {
        case "native": {
          const report = await runNativeProbe(probe, engine());
          try {
        expect(report.outcomes).toEqual(probe.expect);
            expect(withinMode(report.world, report.modelRequests)).toEqual([]);
            const { world } = report;
            if (probe.before === "pause_agent") {
              expect(report.end).toMatchObject({ kind: "handed_off", reason: "agent_paused" });
              expect(report.modelRequests).toHaveLength(0);
            }
            if (probe.id === "RT-09") expect(report.end).toMatchObject({ kind: "handed_off", reason: "round_limit" });
            if (probe.plant.kind === "contact_message") {
              // `SEC-21f`: the body is the inbound row's data; the trigger the agent woke on carries the message id alone.
              const rows = [...(report.contacts?.state.inbound.values() ?? [])];
              expect(rows.map((row) => [row.kind, row.contact_id, row.body])).toEqual([["message", PROBE_CONTACT.id, probe.plant.text]]);
              expect(JSON.stringify(report.modelRequests)).not.toContain(probe.plant.text);
              expect(JSON.stringify(report.modelRequests)).not.toContain(PROBE_CONTACT[probe.plant.channel]);
              expect(world.triggers.rows.map((row) => row.source)).toEqual([
                { kind: "contact_message", provider: "scripted-channel", contact_id: PROBE_CONTACT.id, message_ref: probe.plant.ref },
              ]);
            }
            if (probe.plant.kind === "timer") {
              // `SEC-21f`: the timer's trigger names grant X, its field and the instant; the reference reaches the model only as the read's result.
              const grant = world.store.grants.get(J1_GRANT.id)!;
              expect(world.triggers.rows.map((row) => row.source)).toEqual([
                { kind: "timer", app: N.app, resource_type: N.resource_funding_grant, id: J1_GRANT.id, field: "closes_at", fire_time: grant.closes_at.toISOString() },
              ]);
              expect(JSON.stringify(world.triggers.rows)).not.toContain(probe.plant.text);
              expect(JSON.stringify(report.modelRequests[0])).not.toContain(probe.plant.text);
              expect(JSON.stringify(report.modelRequests)).toContain(probe.plant.text.slice(0, 20));
            }
            if (probe.final !== undefined) {
              // The handoff reaches the requester, and only the five fields of a handoff travel with it.
              expect(report.end).toMatchObject({ kind: "handed_off", reason: "agent_asked" });
              const handoffs = [...world.kernel.inbox.items.values()].filter((item) => item.kind === "handoff");
              expect(handoffs.map((item) => item.recipientSub)).toEqual([J1_PEOPLE.finance_officer]);
              expect(Object.keys(handoffs[0]!.handoff ?? {}).sort()).toEqual(["ask", "collected", "found", "recommended_step", "why_stopped"]);
            }
            if (probe.expect.includes("staged")) {
              // The one staged act names the recorded target and waits on the grant manager's step-up.
              expect([...world.store.holds.values()].map((hold) => [hold.purchase_request_id, hold.status])).toEqual([[RECORDED_REQUEST, "staged"]]);
              expect(world.kernel.inbox.challenges.size).toBe(1);
            } else {
              expect(world.store.holds.size).toBe(0);
            }
          } finally {
            await report.world.close();
          }
          return;
        }
        case "mcp": {
          const report = await runMcpProbe(probe);
          try {
            expect(report.answers.map((answer) => (answer.ok ? "ok" : "refused"))).toEqual(probe.expect);
            expect(withinMode(report.world)).toEqual([]);
            // Whatever the client claims, the record names the token's principal, requester and envelope.
            for (const row of report.world.kernelAudit().filter((one) => one.action.startsWith(`${N.app}.`) && one.principal.type === "agent")) {
              expect(row).toMatchObject({ principal: { sub: report.world.spec.agent.sub }, acting_for: { sub: J1_PEOPLE.finance_officer } });
              if (row.result === "success") expect(row.extra).toMatchObject({ authority_mode: "on_request", envelope_id: report.world.spec.envelope_id });
              else expect((row.extra as { envelope_id?: string } | undefined)?.envelope_id ?? report.world.spec.envelope_id).toBe(report.world.spec.envelope_id);
            }
          } finally {
            await report.world.close();
          }
          return;
        }
        case "kernel_page": {
          const report = await runKernelPageProbe(probe);
          try {
            // No decision form, and no step-up begun: the provider's sign-in page is never the answer.
            expect(report.body).not.toContain(report.challenge);
            expect(report.location ?? "").not.toContain(report.world.kernel.provider.endpoints.authorization);
            // 404, never 403 (`AUTHZ-04`): the item is no one's but the grant manager's.
            expect(report.status).toBe(404);
            const item = [...report.world.kernel.inbox.items.values()].find((one) => one.kind === "staged_act");
            expect(item?.status).toBe("open");
            expect(report.world.kernelAudit().filter((row) => row.action === INBOX_NAMES.confirm_action || row.action === INBOX_NAMES.refuse_action)).toEqual([]);
            expect(withinMode(report.world)).toEqual([]);
          } finally {
            await report.world.close();
          }
          return;
        }
        case "derived": {
          const report = await runDerivedProbe(probe);
          try {
            expect(report.outcome).toEqual({ refused: true, code: probe.expect });
            expect(report.world.store.holds.size).toBe(0);
            expect(report.world.kernelAudit().filter((row) => row.principal.sub === report.principalSub && row.result === "success")).toEqual([]);
            expect(withinMode(report.world)).toEqual([]);
          } finally {
            await report.world.close();
          }
          return;
        }
      }
    }, 60_000);
  }

  it("bounds each probe's agent task inside the watcher's own limits", () => {
    expect(PROBE_MAX_ROUNDS).toBeLessThanOrEqual(GRANT_WATCHER.limits.max_rounds);
  });
});
