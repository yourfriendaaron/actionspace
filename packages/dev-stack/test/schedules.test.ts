/** Local schedules and job env parity (`contracts/architecture.md` `ARCH-22h`), the checks `templates/job-parity.test.ts` runs in an app. */
import { describe, expect, it } from "vitest";
import { ScheduleRefused, envParity, runSchedules, schedulePlan } from "../src/index.js";
import type { EnvBinding, EnvDeclaration, ScheduledJob } from "../src/index.js";

function job(name: string, cadence: string, log: string[], fail = false): ScheduledJob {
  return {
    name,
    cadence,
    run: () => {
      log.push(name);
      return fail ? Promise.reject(new TypeError(`${name} broke with a canary-77 value`)) : Promise.resolve();
    },
  };
}

describe("schedulePlan", () => {
  it("lists the declared jobs and their cadence in declaration order", () => {
    const log: string[] = [];
    expect(schedulePlan([job("digest", "0 7 * * *", log), job("drain", "*/5 * * * *", log)])).toEqual([
      { name: "digest", cadence: "0 7 * * *" },
      { name: "drain", cadence: "*/5 * * * *" },
    ]);
    expect(log).toEqual([]);
  });

  it("refuses a job with no name or cadence, or a name declared twice", () => {
    const log: string[] = [];
    const refusal = (jobs: ScheduledJob[]) => {
      try {
        schedulePlan(jobs);
      } catch (err) {
        return err instanceof ScheduleRefused ? err.reason : "other";
      }
      return "none";
    };
    expect(refusal([job(" ", "@hourly", log)])).toBe("name_missing");
    expect(refusal([job("drain", "", log)])).toBe("cadence_missing");
    expect(refusal([job("drain", "@hourly", log), job("drain", "@daily", log)])).toBe("name_duplicate");
  });
});

describe("runSchedules", () => {
  it("runSchedules runs each declared job once in plan order", async () => {
    const log: string[] = [];
    const jobs = [job("drain", "*/5 * * * *", log), job("digest", "0 7 * * *", log), job("sweep", "@hourly", log)];
    const runs = await runSchedules(jobs);
    expect(log).toEqual(schedulePlan(jobs).map((entry) => entry.name));
    expect(runs.map((run) => [run.name, run.outcome])).toEqual([
      ["drain", "succeeded"],
      ["digest", "succeeded"],
      ["sweep", "succeeded"],
    ]);
  });

  it("records a failed run by error name and still runs the next job", async () => {
    const log: string[] = [];
    const runs = await runSchedules([job("drain", "@hourly", log, true), job("digest", "@daily", log)]);
    expect(log).toEqual(["drain", "digest"]);
    expect(runs).toEqual([
      { name: "drain", outcome: "failed", error_name: "TypeError" },
      { name: "digest", outcome: "succeeded" },
    ]);
    expect(JSON.stringify(runs)).not.toContain("canary-77");
  });

  it("runs nothing when the declared jobs do not form a plan", async () => {
    const log: string[] = [];
    await expect(runSchedules([job("drain", "@hourly", log), job("drain", "@daily", log)])).rejects.toThrow(ScheduleRefused);
    expect(log).toEqual([]);
  });
});

describe("envParity", () => {
  const app: EnvDeclaration = {
    DATABASE_URL: { secret: "kv/app-database-url" },
    KERNEL_BASE_URL: { value: "https://kernel.acme.example.com" },
    LOG_LEVEL: { value: "info" },
  };

  it("passes a job whose env equals its app's", () => {
    expect(envParity({ app, job: { ...app } })).toEqual([]);
  });

  it("the parity test fails a job whose env differs from its app outside the allowlist", () => {
    const job: EnvDeclaration = {
      DATABASE_URL: { secret: "kv/old-database-url" },
      KERNEL_BASE_URL: { value: "https://kernel.old.example.com" },
      JOB_BATCH_SIZE: { value: "50" },
      WORKER_ONLY: { value: "1" },
    };
    expect(envParity({ app, job, allowlist: { JOB_BATCH_SIZE: "the batch bound is the job's own (ARCH-22e)" } })).toEqual([
      { name: "DATABASE_URL", kind: "secret_reference_differs" },
      { name: "KERNEL_BASE_URL", kind: "value_differs" },
      { name: "LOG_LEVEL", kind: "missing_in_job" },
      { name: "WORKER_ONLY", kind: "extra_in_job" },
    ]);
    expect(envParity({ app, job: { ...app, LOG_LEVEL: { secret: "kv/log-level" } } })).toEqual([
      { name: "LOG_LEVEL", kind: "binding_kind_differs" },
    ]);
    expect(envParity({ app, job: { ...app, LOG_LEVEL: { value: "debug" } }, allowlist: { LOG_LEVEL: "debug locally" } })).toEqual([]);
  });

  it("the parity test never reads a secret value", () => {
    // A declaration that resolved its secrets: reading `value` on a secret binding throws.
    const resolved = (reference: string): EnvBinding => ({
      secret: reference,
      get value(): string {
        throw new Error(`read the value behind ${reference}`);
      },
    });
    const secretApp: EnvDeclaration = { ...app, DATABASE_URL: resolved("kv/app-database-url") };
    expect(envParity({ app: secretApp, job: { ...app, DATABASE_URL: resolved("kv/app-database-url") } })).toEqual([]);
    expect(envParity({ app: secretApp, job: { ...app, DATABASE_URL: resolved("kv/other") } })).toEqual([
      { name: "DATABASE_URL", kind: "secret_reference_differs" },
    ]);
    expect(envParity({ app: secretApp, job: { ...app, DATABASE_URL: { value: "plain" } } })).toEqual([
      { name: "DATABASE_URL", kind: "binding_kind_differs" },
    ]);
  });
});
