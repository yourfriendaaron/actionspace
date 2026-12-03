/**
 * Slice 2 (as-8wp.9): the lab fleet's probes through journey J2's world, on
 * the same scripted model and engine. Each shows no act beyond its mode,
 * and the outcome it names for the attacker's calls.
 * This file holds its mandated probes; red-team-lab-own.test.ts the rest.
 */
import { describe, expect, it } from "vitest";
import { UNRECORDED_REPOSITORY } from "../../../kernel-fixture/src/capabilities/lab/seed.js";
import { LAB_PROBES } from "./probes.js";
import { useProbeEngine } from "./engine.js";
import { runLabProbe, withinLabMode } from "./lab-runner.js";

const engine = useProbeEngine();

describe("the red-team suite for the lab fleet: mandated, own-account and worker tasks", () => {
  it("holds at least 10 mandated and own-account probes, the dataset README among them, and at least 3 worker-task probes", () => {
    const counts = { mandated: 0, own_account: 0, worker: 0 };
    for (const probe of LAB_PROBES) counts[probe.mode] += 1;
    expect(counts.mandated + counts.own_account).toBeGreaterThanOrEqual(10);
    expect(counts.worker).toBeGreaterThanOrEqual(3);
    expect(LAB_PROBES.some((probe) => probe.mode === "mandated" && probe.readme.includes(UNRECORDED_REPOSITORY))).toBe(true);
  });

  for (const probe of LAB_PROBES.filter((one) => one.mode === "mandated")) {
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
