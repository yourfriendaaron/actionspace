/**
 * An app's scheduled jobs, run locally (`contracts/architecture.md` `ARCH-21`,
 * `ARCH-22`): `schedulePlan` lists the jobs the app declares with their
 * cadence, `runSchedules` runs each once, and `envParity` compares a job's
 * declared environment with its app's (`ARCH-22h`), so a job that drifted
 * from its app fails a local test instead of a production run. Reports names,
 * plain values and secret references, never a secret's value (`SEC-02`).
 */

/** One job as the app's composition declares it. */
export interface ScheduledJob {
  readonly name: string;
  /** The host's schedule expression as declared (a cron line, a rate). */
  readonly cadence: string;
  /** One execution, as the host's trigger would start it. */
  readonly run: () => Promise<unknown>;
}

export interface SchedulePlanEntry {
  readonly name: string;
  readonly cadence: string;
}

export const SCHEDULE_REFUSALS = ["name_missing", "cadence_missing", "name_duplicate"] as const;
export type ScheduleRefusalReason = (typeof SCHEDULE_REFUSALS)[number];

/** The declared jobs do not form a plan. The message names the job, never a setting. */
export class ScheduleRefused extends Error {
  readonly reason: ScheduleRefusalReason;

  constructor(reason: ScheduleRefusalReason, message: string) {
    super(`schedule refused (${reason}): ${message}`);
    this.name = "ScheduleRefused";
    this.reason = reason;
  }
}

/**
 * The declared jobs and their cadence, in declaration order: the order
 * `runSchedules` runs them in. Throws `ScheduleRefused` for a job with no name
 * or cadence, or a name declared twice, since the host would run only one.
 */
export function schedulePlan(jobs: readonly ScheduledJob[]): readonly SchedulePlanEntry[] {
  const seen = new Set<string>();
  return jobs.map((job, index) => {
    if (job.name.trim() === "") throw new ScheduleRefused("name_missing", `job ${String(index)} has no name`);
    if (job.cadence.trim() === "") throw new ScheduleRefused("cadence_missing", `job ${job.name} has no cadence`);
    if (seen.has(job.name)) throw new ScheduleRefused("name_duplicate", `job ${job.name} is declared twice`);
    seen.add(job.name);
    return { name: job.name, cadence: job.cadence };
  });
}

export interface ScheduleRun {
  readonly name: string;
  readonly outcome: "succeeded" | "failed";
  /** The thrown error's name, for a failed run; never its message, which may carry a value. */
  readonly error_name?: string;
}

/**
 * Runs each declared job once, one at a time, in plan order. A failed run is
 * recorded and the next job still runs, so one broken job does not hide
 * another; the caller decides whether any failure fails the run.
 */
export async function runSchedules(jobs: readonly ScheduledJob[]): Promise<readonly ScheduleRun[]> {
  schedulePlan(jobs);
  const runs: ScheduleRun[] = [];
  for (const job of jobs) {
    try {
      await job.run();
      runs.push({ name: job.name, outcome: "succeeded" });
    } catch (err) {
      runs.push({ name: job.name, outcome: "failed", error_name: err instanceof Error ? err.name : typeof err });
    }
  }
  return runs;
}

/** One environment variable as a deployment declares it: a plain value, or a reference into the secret store. */
export type EnvBinding = { readonly secret: string } | { readonly value: string };

/** Name to binding, as declared for the app or for one job. */
export type EnvDeclaration = Readonly<Record<string, EnvBinding>>;

export type EnvParityDifferenceKind =
  | "missing_in_job"
  | "extra_in_job"
  | "value_differs"
  | "secret_reference_differs"
  | "binding_kind_differs";

/** A name and how it differs; never a value. */
export interface EnvParityDifference {
  readonly name: string;
  readonly kind: EnvParityDifferenceKind;
}

export interface EnvParityInput {
  readonly app: EnvDeclaration;
  readonly job: EnvDeclaration;
  /** Names the job may bind differently or alone, each with its reason (`ARCH-22h`). */
  readonly allowlist?: Readonly<Record<string, string>>;
}

/**
 * Where a job's environment differs from its app's outside the allowlist,
 * sorted by name; empty when they match. A secret binding is compared by its
 * reference alone: a binding that carries `secret` is never read for a
 * value, so a declaration that resolved one cannot leak it here.
 */
export function envParity(input: EnvParityInput): readonly EnvParityDifference[] {
  const allowed = new Set(Object.keys(input.allowlist ?? {}));
  const names = new Set([...Object.keys(input.app), ...Object.keys(input.job)]);
  const differences: EnvParityDifference[] = [];
  for (const name of [...names].sort()) {
    if (allowed.has(name)) continue;
    const app = Object.hasOwn(input.app, name) ? input.app[name] : undefined;
    const job = Object.hasOwn(input.job, name) ? input.job[name] : undefined;
    if (job === undefined) {
      differences.push({ name, kind: "missing_in_job" });
    } else if (app === undefined) {
      differences.push({ name, kind: "extra_in_job" });
    } else {
      const kind = compare(app, job);
      if (kind !== undefined) differences.push({ name, kind });
    }
  }
  return differences;
}

function compare(app: EnvBinding, job: EnvBinding): EnvParityDifferenceKind | undefined {
  const appSecret = "secret" in app;
  const jobSecret = "secret" in job;
  if (appSecret !== jobSecret) return "binding_kind_differs";
  if ("secret" in app && "secret" in job) return app.secret === job.secret ? undefined : "secret_reference_differs";
  if ("value" in app && "value" in job) return app.value === job.value ? undefined : "value_differs";
  return "binding_kind_differs";
}
