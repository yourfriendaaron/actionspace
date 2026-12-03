/**
 * The scheduled job that removes stored idempotency responses at the end of
 * their retention (`API-13a`, `ARCH-21`): the host calls it on the schedule
 * declared here, and the composition root binds its `prune` to the store's
 * own prune (`pruneIdempotencyKeys` of `@yourfriendaaron/runtime-pg`) on a
 * connection under the prune role, which reads no stored response.
 *
 * It is what bounds an erased record's text (`DATA-20`). `erase_person`
 * removes the person's row, search entries, shared keys and drafts; the
 * response of the keyed `record_person` that made the person stays in the
 * idempotency table, and a repeat of that request is answered with it, until
 * the retention ends. From then no repeat is answered with it, and the first
 * run of this job after that deletes the row.
 *
 * The timing relations (`ARCH-22a`, `ARCH-22d`) are the constants of
 * `PRUNE_IDEMPOTENCY`, and `test/cross-domain-briefing.test.ts` holds them:
 * `ERASED_RESPONSE_WINDOW_SECONDS` covers the retention, then one period, the
 * jitter, one missed run and the run itself.
 */

export const PRUNE_IDEMPOTENCY = {
  /** The job's name on its log lines. */
  job: "prune_idempotency_keys",
  /** How long the store replays a completed response: the composition root binds the store and this job's prune with it. */
  retention_seconds: 24 * 60 * 60,
  /** The host's schedule: one run every hour. */
  period_seconds: 60 * 60,
  /** How early or late the host may call one run. */
  jitter_seconds: 5 * 60,
  /** What the job leaves for one run to finish its delete. */
  margin_seconds: 5 * 60,
} as const;

/**
 * The longest a run that removes a row can come after that row's retention
 * ended: one period to the next run, late by the jitter, one missed run, and
 * the run itself.
 */
export const PRUNE_IDEMPOTENCY_LAG_SECONDS =
  2 * PRUNE_IDEMPOTENCY.period_seconds + PRUNE_IDEMPOTENCY.jitter_seconds + PRUNE_IDEMPOTENCY.margin_seconds;

/**
 * The window the deletion procedure states (`DATA-20`): after an erasure, the
 * longest any stored idempotency response holding the erased record's text
 * stays in the table. 26 hours 10 minutes.
 */
export const ERASED_RESPONSE_WINDOW_SECONDS = PRUNE_IDEMPOTENCY.retention_seconds + PRUNE_IDEMPOTENCY_LAG_SECONDS;

export interface PruneIdempotencyDeps {
  /** The store's prune at the retention given, under the prune role. Answers the rows removed. */
  prune: (config: { retention_seconds: number }) => Promise<number>;
}

export interface PruneIdempotencyRun {
  pruned: number;
}

/** One run: every completed response past its retention, and every claim dead that long, is deleted. */
export async function runPruneIdempotency(deps: PruneIdempotencyDeps): Promise<PruneIdempotencyRun> {
  return { pruned: await deps.prune({ retention_seconds: PRUNE_IDEMPOTENCY.retention_seconds }) };
}
