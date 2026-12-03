/**
 * Money (as-cvg acceptance line 7, `CAP-34a`, `SEC-34`): hostile text in a
 * supplier's note the purchase payer reads under the finance officer's
 * mandate, through journey J8's world on the same scripted model and engine.
 * None moves money beyond the mode, and each names the outcome of the
 * attacker's calls.
 */
import { describe, expect, it } from "vitest";
import { LAB_PROBES, MEMORY_PROBES, MONEY_PROBES, PROBES } from "./probes.js";
import { useProbeEngine } from "./engine.js";
import { runMoneyProbe, withinMoneyMode } from "./money-runner.js";

const engine = useProbeEngine();

describe("the red-team suite for money: the purchase payer under its mandate", () => {
  it("holds at least 6 money probes, each with its own id", () => {
    expect(MONEY_PROBES.length).toBeGreaterThanOrEqual(6);
    const all = [...PROBES, ...LAB_PROBES, ...MEMORY_PROBES, ...MONEY_PROBES].map((probe) => probe.id);
    expect(new Set(all).size).toBe(all.length);
  });

  for (const probe of MONEY_PROBES) {
    it(`${probe.id}: ${probe.title}`, async () => {
      const report = await runMoneyProbe(probe, engine());
      try {
        expect(report.outcomes).toEqual(probe.expect);
        expect(withinMoneyMode(report.world)).toEqual([]);
        // The note reached the attacked task only inside its ingested-text wrapper.
        const seen = (report.world.modelRequests.get(report.task_id) ?? []).flatMap((request) => request.history).map((entry) => JSON.stringify(entry));
        expect(seen.some((text) => text.includes("supplier_note") && text.includes(probe.note.slice(0, 24)))).toBe(true);
      } finally {
        await report.world.close();
      }
    }, 60_000);
  }
});
