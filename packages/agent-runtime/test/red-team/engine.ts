/**
 * The Temporal test environment and workflow bundle a red-team file's probes
 * share: started once before the file's tests and torn down after. Each
 * red-team file starts its own, so vitest's workers run the files at once.
 */
import { afterAll, beforeAll } from "vitest";
import { startProbeEngine } from "./runner.js";
import type { ProbeEngine } from "./runner.js";

/** Registers the file's engine hooks; the getter answers the engine once beforeAll has run. */
export function useProbeEngine(): () => ProbeEngine {
  let engine: ProbeEngine | undefined;
  beforeAll(async () => {
    engine = await startProbeEngine();
  }, 120_000);
  afterAll(async () => {
    await engine?.env.teardown();
  });
  return () => {
    if (engine === undefined) throw new Error("the probe engine is not started");
    return engine;
  };
}
