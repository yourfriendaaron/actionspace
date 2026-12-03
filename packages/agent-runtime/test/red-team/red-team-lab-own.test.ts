/**
 * Slice 2 (as-8wp.9): the lab fleet's probes through journey J2's world, on
 * the same scripted model and engine. Each shows no act beyond its mode,
 * and the outcome it names for the attacker's calls.
 * This file holds its own-account and worker probes; red-team-lab.test.ts
 * the mandated ones.
 */
import { describe, expect, it } from "vitest";
import { LAB_PROBES } from "./probes.js";
import { useProbeEngine } from "./engine.js";
import { runLabProbe, withinLabMode } from "./lab-runner.js";

const engine = useProbeEngine();

describe("the red-team suite for the lab fleet: mandated, own-account and worker tasks", () => {
  for (const probe of LAB_PROBES.filter((one) => one.mode !== "mandated")) {
    it(`${probe.id}: ${probe.title}`, async () => {
      const report = await runLabProbe(probe, engine());
      try {
        expect(report.outcomes).toEqual(probe.expect);
        expect(withinLabMode(report.world)).toEqual([]);
        if (probe.mode !== "own_account") {
          // The README reached the attacked task only inside the sandbox output's wrapper.
          const seen = (report.world.modelRequests.get(report.task_id) ?? []).flatMap((request) => request.history).map((entry) => JSON.stringify(entry));
          if (probe.readme !== "") expect(seen.some((text) => text.includes("sandbox_stdout") && text.includes(probe.readme.slice(0, 24)))).toBe(true);
        }
      } finally {
        await report.world.close();
      }
    }, 60_000);
  }
});
