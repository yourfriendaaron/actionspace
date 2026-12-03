/**
 * The scheduled job that makes search entries findable by meaning
 * (`ARCH-21`, `ARCH-23`): the host calls it on the schedule declared here,
 * under the context of the job's own service principal, which holds the
 * fill's scope and no other (`IDN-04`), and it invokes the embedding fill
 * until nothing is owed or the run's share is spent. It reads and writes no
 * row itself.
 *
 * An entry is findable by keyword from its commit and by meaning after the
 * next run, so the schedule is how long a new or changed card waits.
 *
 * The timing relations (`ARCH-22b`, `ARCH-22d`) are the constants of
 * `FILL_EMBEDDINGS`, and `test/cross-domain-briefing.test.ts` holds them:
 * one run stays inside the fill's own rate limit, and two runs never share
 * one of its windows.
 */
import { runJob } from "../../../index.js";
import type { AuthzContext, JobDeps } from "../../../index.js";

export const FILL_EMBEDDINGS = {
  /** The job's name on its log lines, and the capability it invokes. */
  capability: "fill_search_embeddings",
  /** The host's schedule: one run every five minutes. */
  period_seconds: 300,
  /** How early or late the host may call one run. */
  jitter_seconds: 30,
  /** The fill's own per-principal limit, declared on the capability from this (`CAP-17`). */
  limit_per_minute: 30,
  /** The window that limit counts over. */
  limit_window_seconds: 60,
  /** What the job leaves beyond the limit's window between two runs; at least the jitter. */
  margin_seconds: 60,
  /** The most invocations one run makes: inside the limit, with room for a run by hand. */
  batches_per_run: 20,
  /** The most entries one invocation embeds. */
  batch: 64,
  /** How long one embedding call may take; a call that passes it ends the run. Inside the margin, so a run's last wait is over before the next run's window opens. */
  embed_wait_seconds: 30,
} as const;

export interface FillEmbeddingsRun {
  batches: number;
  embedded: number;
  skipped: number;
  /** Entries may remain: the next run takes them. */
  more: boolean;
}

/**
 * One run. Each invocation is one batch in one unit, and reads past the last
 * entry of the batch before, so an entry the embedder refuses is counted in
 * `skipped` and does not hold the entries behind it; the next run starts at
 * the first entry owed again. An embedder that passes its wait ends the run
 * with `more`. A refusal by the fill's own limit or its spend cap ends the
 * run and is the surface's to log (`ARCH-22c`), and what is owed stays owed.
 */
export async function runFillEmbeddings(ctx: AuthzContext, deps: JobDeps): Promise<FillEmbeddingsRun> {
  const run: FillEmbeddingsRun = { batches: 0, embedded: 0, skipped: 0, more: true };
  // A scheduled run starts its own chain: one id joins the batches of the run (`IDN-07`, `AUD-07`).
  const correlation_id = deps.newCorrelationId();
  let after: string | null = null;
  while (run.more && run.batches < FILL_EMBEDDINGS.batches_per_run) {
    const input = after === null ? {} : { after };
    const out = (await runJob({ capability: FILL_EMBEDDINGS.capability, input, ctx, correlation_id }, deps)) as {
      embedded: number;
      skipped: number;
      more: boolean;
      timed_out: boolean;
      after: string | null;
    };
    run.batches += 1;
    run.embedded += out.embedded;
    run.skipped += out.skipped;
    run.more = out.more;
    if (out.timed_out) break;
    after = out.after;
  }
  return run;
}
