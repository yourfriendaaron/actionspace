/**
 * The scheduled-job surface (`ARCH-21`). It takes a context it cannot build,
 * so work runs under a real delegated token, never a broad worker identity
 * (`IDN-04`). Nobody watches a run, so its lifecycle is logged with `run_id`
 * (`OBS-05g`, `OBS-03`).
 */

import type { AuthzContext } from "../context.js";
import type { Invoke } from "../pipeline.js";
import type { Registry } from "../registry.js";
import { NotFound, RateLimited, codeFor, statusFor } from "../errors.js";
import type { Logger } from "../ports.js";
import { errorLogFields } from "../redact.js";
import { acceptCorrelationId } from "./correlation.js";

/** A refusal by the job's own per-principal limit: the run waits for the next tick (`ARCH-22c`). */
function ownLimitRefusal(err: unknown): RateLimited | undefined {
  return err instanceof RateLimited && err.own_limit ? err : undefined;
}

export interface JobDeps {
  registry: Registry;
  invoke: Invoke;
  newCorrelationId: () => string;
  /** Also the job's `run_id` on its log lines. */
  newRequestId: () => string;
  logger: Logger;
  now?: () => Date;
}

/** The enqueuing `correlation_id` is kept so the chain joins (`AUD-07`); the scheduler decides retries. */
export async function runJob(
  args: {
    capability: string;
    input: unknown;
    ctx: AuthzContext;
    correlation_id?: string;
    idempotency_key?: string;
  },
  deps: JobDeps,
): Promise<unknown> {
  const now = deps.now ?? (() => new Date());
  const correlation_id = acceptCorrelationId(args.correlation_id) ?? deps.newCorrelationId();
  const run_id = deps.newRequestId();
  const ids = { job: args.capability, capability: args.capability, correlation_id, run_id };
  const started = now().getTime();
  deps.logger.internal("job_started", ids);
  try {
    const cap = deps.registry.find("job", args.capability);
    if (cap === undefined) {
      throw new NotFound("job capability", args.capability);
    }
    // No coercion (`API-19`).
    const out = await deps.invoke(cap, args.input, args.ctx, {
      correlation_id,
      request_id: run_id,
      surface: "job",
      ...(args.idempotency_key === undefined ? {} : { idempotency_key: args.idempotency_key }),
    });
    deps.logger.internal("job_finished", { ...ids, duration_ms: now().getTime() - started });
    return out;
  } catch (err) {
    const deferred = ownLimitRefusal(err);
    if (deferred !== undefined) {
      deps.logger.internal("job_deferred", {
        ...ids,
        duration_ms: now().getTime() - started,
        status: statusFor(err),
        error_code: codeFor(err),
        retry_after_seconds: deferred.retry_after_seconds,
      });
      throw err;
    }
    deps.logger.internal("job_failed", {
      ...ids,
      duration_ms: now().getTime() - started,
      status: statusFor(err),
      error_code: codeFor(err),
      ...errorLogFields(err),
    });
    throw err;
  }
}

/**
 * `run` returns the counts its finish line carries and reports any larger
 * outcome through `result`, which `runSteps` returns under the step's name.
 * A step with nothing beyond its counts never calls it.
 */
export interface JobStep {
  name: string;
  run(result: (outcome: unknown) => void): Promise<Record<string, number>>;
  /** Skip the later steps when this one fails or is deferred. Absent, they run regardless. */
  stopOnFailure?: boolean;
}

export class JobStepsFailed extends Error {
  readonly failed: number;
  readonly skipped: number;
  constructor(job: string, failed: number, skipped: number) {
    super(`Job ${job}: ${String(failed)} step(s) failed, ${String(skipped)} skipped.`);
    this.name = "JobStepsFailed";
    this.failed = failed;
    this.skipped = skipped;
  }
}

/**
 * Every step runs regardless of earlier failures unless a failed one is
 * `stopOnFailure`. Any failure rejects with `JobStepsFailed`, so a partial run
 * never reads as a clean one. A step refused by the job's own limit is deferred,
 * not failed: a run with deferred steps and no failed one rejects with that
 * `RateLimited` refusal after `job_deferred` (`ARCH-22c`).
 *
 * Resolves with the run's step count and each step's reported outcome, keyed by
 * step name; a step whose run did not resolve reports nothing. The finish line
 * carries the counts alone.
 */
export async function runSteps(
  name: string,
  steps: ReadonlyArray<JobStep>,
  deps: { logger: Logger; newRunId: () => string; now: () => Date },
): Promise<{ steps: number; results: Record<string, unknown> }> {
  const run_id = deps.newRunId();
  const started = deps.now().getTime();
  deps.logger.internal("job_started", { job: name, run_id, steps: steps.length });
  const results: Record<string, unknown> = {};
  let failed = 0;
  let skipped = 0;
  let deferred: RateLimited | undefined;
  let stopped = false;
  for (const step of steps) {
    if (stopped) {
      skipped += 1;
      deps.logger.internal("job_step_skipped", { job: name, step: step.name, run_id });
      continue;
    }
    const stepStarted = deps.now().getTime();
    try {
      let reported = false;
      let outcome: unknown;
      const counts = await step.run((value) => {
        reported = true;
        outcome = value;
      });
      if (reported) results[step.name] = outcome;
      deps.logger.internal("job_step_finished", {
        ...counts,
        job: name,
        step: step.name,
        run_id,
        duration_ms: deps.now().getTime() - stepStarted,
      });
    } catch (err) {
      const refusal = ownLimitRefusal(err);
      if (refusal !== undefined) {
        deferred ??= refusal;
        deps.logger.internal("job_step_deferred", {
          job: name,
          step: step.name,
          run_id,
          duration_ms: deps.now().getTime() - stepStarted,
          error_code: codeFor(err),
          retry_after_seconds: refusal.retry_after_seconds,
        });
        if (step.stopOnFailure === true) stopped = true;
        continue;
      }
      failed += 1;
      deps.logger.internal("job_step_failed", {
        job: name,
        step: step.name,
        run_id,
        duration_ms: deps.now().getTime() - stepStarted,
        ...errorLogFields(err),
      });
      if (step.stopOnFailure === true) stopped = true;
    }
  }
  const summary = {
    job: name,
    run_id,
    steps: steps.length,
    failed,
    skipped,
    duration_ms: deps.now().getTime() - started,
  };
  if (failed > 0) {
    deps.logger.internal("job_failed", summary);
    throw new JobStepsFailed(name, failed, skipped);
  }
  if (deferred !== undefined) {
    deps.logger.internal("job_deferred", {
      ...summary,
      error_code: codeFor(deferred),
      retry_after_seconds: deferred.retry_after_seconds,
    });
    throw deferred;
  }
  deps.logger.internal("job_finished", summary);
  return { steps: steps.length, results };
}
