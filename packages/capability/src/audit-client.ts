// SECURITY: delivers audit rows to the kernel; a silent drop loses the record, `contracts/security.md` "Security-sensitive paths".
/**
 * The kernel audit emitter and its outbox drain (`AUD-01a`, `AUD-10`), and the
 * kernel freeze client (`AUTHZ-08`). Each rejects on
 * any non-success so callers fail closed; presents a kernel-issued service
 * token, never the inbound caller's (`SEC-13`, `IDN-01`).
 *
 * An app wires them and writes none. Its composition root hands the
 * pipeline the emitter, the freeze store and the outbox, and its drain job
 * builds the drain:
 *
 * ```ts
 * // src/server.ts, the composition root
 * const audit = createKernelAuditEmitter({ endpoint, serviceToken, logger });
 * const freeze = createKernelFreezeStore({ endpoint: freezeEndpoint, serviceToken, logger });
 * const invoke = createInvoker({ ...ports, audit, freeze, outbox });
 *
 * // src/jobs/audit-drain.ts, the drain job
 * const drain = createOutboxDrain({ outbox: reader, emitter: audit, logger, now });
 * ```
 *
 * The `audit-through-library` lint refuses an emitter, an outbox, an envelope
 * or an outbox read anywhere else in an app. An emitter of another kind (a
 * kernel writing its own log in process, a test double) is built in the
 * composition root too, and throws `AuditEnvelopeRefused` as this one does.
 */

import type { AuditEmitter, AuditEnvelope } from "./audit.js";
import { assertNoKernelFields, auditIngestRequestSchema } from "./audit.js";
import { fetchWithDeadline } from "./fetch-with-deadline.js";
import type { FreezeStore, Logger } from "./ports.js";
import { errorLogFields } from "./redact.js";

/**
 * The statuses that refuse one envelope's own content: malformed (`400`), too
 * large (`413`), invalid (`422`). Redelivering the same bytes cannot succeed.
 * Every other failure is about the path, not the row — a credential or scope
 * (`401`/`403`), a missing route (`404`), a conflict (`409`), throttling
 * (`429`), the kernel down (`5xx`), the network — and keeps the drain's
 * in-order stop, since quarantining on it would set aside every row (`AUD-10`).
 */
export function isAuditEnvelopeRefusal(status: number): boolean {
  return status === 400 || status === 413 || status === 422;
}

/**
 * The kernel refused the envelope's own content (`isAuditEnvelopeRefusal`).
 * The drain quarantines the row rather than stall behind it (`AUD-10`); an
 * emitter a composition root wires in place of this one throws it for the
 * same statuses.
 */
export class AuditEnvelopeRefused extends Error {
  readonly status: number;
  constructor(status: number, detail: string) {
    super(`Audit envelope refused: status ${String(status)}, ${detail}.`);
    this.name = "AuditEnvelopeRefused";
    this.status = status;
  }
}

/**
 * The budget both kernel clients give one call (`AUTHZ-08`, `ARCH-21b`): a
 * kernel that neither answers nor fails is waited out, so an inline audit
 * write or a freeze read fails as a plain error instead of hanging the call
 * behind it. The one retry on no answer, `429` or `5xx` fits inside it.
 */
export const DEFAULT_KERNEL_FETCH_TIMEOUT_MS = 10_000;

/** Statuses about the kernel's reach, not the request: the caller may retry later. */
export function unreachableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

export interface KernelAuditConfig {
  endpoint: string;
  /** Called per emit because the token is short-lived (`JWT-05`). */
  serviceToken: () => Promise<string>;
  /** The call's budget in milliseconds, its retry included. Default 10 s (`DEFAULT_KERNEL_FETCH_TIMEOUT_MS`). */
  timeoutMs?: number;
  /** Writes `outbound_call_failed` per failed attempt, target `kernel_audit` (`ARCH-21b`). */
  logger: Logger;
  fetch?: typeof globalThis.fetch;
}

export function createKernelAuditEmitter(config: KernelAuditConfig): AuditEmitter {
  const doFetch = config.fetch ?? globalThis.fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_KERNEL_FETCH_TIMEOUT_MS;

  return {
    async emit(envelope: AuditEnvelope): Promise<void> {
      assertNoKernelFields(envelope);
      // The body is built through the schema the kernel's ingest route parses with (`AUD-01a`):
      // an envelope it refuses would be refused for good, so it is refused here as content.
      const parsed = auditIngestRequestSchema.safeParse(envelope);
      if (!parsed.success) {
        const fields = [...new Set(parsed.error.issues.map((issue) => issue.path.join(".") || "(root)"))].join(", ");
        throw new AuditEnvelopeRefused(
          422,
          `action ${String(envelope.action)}, correlation_id ${String(envelope.request?.correlation_id)}; the ingest schema refuses ${fields}`,
        );
      }

      const token = await config.serviceToken();
      const response = await fetchWithDeadline(config.endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
          "x-correlation-id": envelope.request.correlation_id,
        },
        body: JSON.stringify(parsed.data),
        // A missed deadline rejects as `OutboundCallFailed`: a plain error about the path, like any other.
        deadlineMs: timeoutMs,
        // The kernel's write is idempotent on `id` (`AUD-01`), so a repeated POST records once.
        retry: { methods: "all" },
        target: "kernel_audit",
        correlationId: envelope.request.correlation_id,
        fetch: doFetch,
        logger: config.logger,
      });

      if (!response.ok) {
        // `SEC-05`: identifiers only, never the body.
        await response.body?.cancel().catch(() => undefined);
        const detail = `action ${envelope.action}, correlation_id ${envelope.request.correlation_id}`;
        if (isAuditEnvelopeRefusal(response.status)) throw new AuditEnvelopeRefused(response.status, detail);
        throw new Error(`Audit write refused: status ${response.status}, ${detail}.`);
      }
    },
  };
}

export interface KernelFreezeConfig {
  /**
   * The kernel's `/v1/frozen` route, as `https://kernel.example/v1/frozen`.
   * One switch is `GET <endpoint>/<capability>`; the app's whole answer is
   * `GET /v1/freeze-state` beside it.
   */
  endpoint: string;
  /** Called per read because the token is short-lived (`JWT-05`). */
  serviceToken: () => Promise<string>;
  /** The call's budget in milliseconds, its retry included. Default 10 s (`DEFAULT_KERNEL_FETCH_TIMEOUT_MS`). */
  timeoutMs?: number;
  /** Writes `outbound_call_failed` per failed attempt, target `kernel_freeze` (`ARCH-21b`). */
  logger: Logger;
  fetch?: typeof globalThis.fetch;
}

/**
 * The kernel's kill switch as the app's `FreezeStore` (`AUTHZ-08`), read
 * under a kernel-issued service token, never the inbound caller's (`SEC-13`,
 * `IDN-01`). The kernel names the app from the token.
 *
 * - `readAll` is `GET /v1/freeze-state`: `{ "capabilities": { <name>: boolean } }`
 *   over the capabilities the app's definition registers, so the gate makes
 *   one read per time to live for the whole app. A `404` is a kernel without
 *   the route (or a caller it refuses), answered `undefined`, and the gate
 *   reads per name.
 * - `isFrozen` is `GET <endpoint>/<capability>`: `{ "frozen": boolean }`.
 *
 * Any other status or shape throws, never reads as unfrozen, so the gate
 * counts it unread and refuses what may not run blind. Uncached: the gate
 * owns the cache and the read bound.
 */
export function createKernelFreezeStore(config: KernelFreezeConfig): FreezeStore {
  const doFetch = config.fetch ?? globalThis.fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_KERNEL_FETCH_TIMEOUT_MS;
  const route = config.endpoint.replace(/\/+$/, "");
  const wholeUrl = new URL("freeze-state", route);

  /** The answer's body, or `undefined` for a `404`; any other refusal throws. */
  const read = async (url: URL, what: string): Promise<{ body: unknown } | undefined> => {
    const token = await config.serviceToken();
    const response = await fetchWithDeadline(url, {
      method: "GET",
      headers: { accept: "application/json", authorization: `Bearer ${token}` },
      // A read past its deadline counts unread, never unfrozen (`AUTHZ-08`).
      deadlineMs: timeoutMs,
      target: "kernel_freeze",
      fetch: doFetch,
      logger: config.logger,
    });
    if (!response.ok) {
      // `SEC-05`: identifiers only, never the body.
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 404) return undefined;
      throw new Error(`Freeze read refused: status ${String(response.status)}, ${what}.`);
    }
    return { body: await response.json().catch(() => undefined) };
  };

  return {
    async isFrozen(capabilityName: string): Promise<boolean> {
      const what = `capability ${capabilityName}`;
      const answer = await read(new URL(`${route}/${encodeURIComponent(capabilityName)}`), what);
      if (answer === undefined) throw new Error(`Freeze read refused: status 404, ${what}.`);
      const body = answer.body;
      const frozen = typeof body === "object" && body !== null ? (body as { frozen?: unknown }).frozen : undefined;
      if (typeof frozen !== "boolean") {
        throw new Error(`Freeze read malformed: ${what}; the kernel answers { frozen: boolean }.`);
      }
      return frozen;
    },
    async readAll(): Promise<ReadonlyMap<string, boolean> | undefined> {
      const what = "the app's freeze state";
      const answer = await read(wholeUrl, what);
      if (answer === undefined) return undefined;
      const body = answer.body;
      const capabilities =
        typeof body === "object" && body !== null ? (body as { capabilities?: unknown }).capabilities : undefined;
      const entries = typeof capabilities === "object" && capabilities !== null ? Object.entries(capabilities) : undefined;
      if (entries === undefined || Array.isArray(capabilities) || entries.some(([, frozen]) => typeof frozen !== "boolean")) {
        throw new Error(`Freeze read malformed: ${what}; the kernel answers { capabilities: { <name>: boolean } }.`);
      }
      return new Map(entries as [string, boolean][]);
    },
  };
}

/** `AUD-10`. */
export interface StagedAuditRow {
  /** The kernel deduplicates redelivery on it (`AUD-01`). */
  id: string;
  envelope: AuditEnvelope;
  /** RFC 3339. */
  staged_at: string;
}

/** The quarantined, undelivered rows (`AUD-10`). */
export interface AuditQuarantineBacklog {
  count: number;
  /** RFC 3339; `null` when none. */
  oldest_staged_at: string | null;
}

/**
 * Kept out of `CapabilityRuntimePorts` so no capability reads it (`AUD-11`,
 * `AUD-12`): the drain job hands it to `createOutboxDrain`, which alone calls
 * `markDelivered` and `markQuarantined`, and the operator script lists and
 * re-drives. `pending` must return the undelivered, unquarantined rows oldest
 * first; this package cannot check.
 */
export interface AuditOutboxDrain {
  pending(limit: number): Promise<readonly StagedAuditRow[]>;
  markDelivered(id: string): Promise<void>;
  /**
   * Sets a refused row aside: kept, never edited, counted, and out of
   * `pending` until an operator re-drive releases it (`AUD-10`).
   */
  markQuarantined(id: string, status: number): Promise<void>;
  quarantineBacklog(): Promise<AuditQuarantineBacklog>;
}

export interface OutboxDrainReport {
  /** Rows the run delivered, across its batches. */
  delivered: number;
  /**
   * The age of the oldest row still waiting when the run ended; 0 when none.
   * Alert on it: a stalled or outpaced drain is otherwise silent.
   */
  oldest_lag_seconds: number;
  /** Rows this run quarantined. */
  quarantined: number;
  /** Quarantined rows still undelivered. Alert on it: each is a gap in the kernel log. */
  quarantine_backlog: number;
  /** The oldest quarantined row's age; 0 when none. */
  quarantine_oldest_seconds: number;
}

function ageSeconds(now: Date, stagedAt: string | null | undefined): number {
  return stagedAt === null || stagedAt === undefined
    ? 0
    : Math.max(0, (now.getTime() - Date.parse(stagedAt)) / 1000);
}

/**
 * The rows one outbox read takes. Every row of a batch is delivered or
 * quarantined before the next read, so it bounds what a read holds in memory,
 * not what a run delivers.
 */
const AUDIT_DRAIN_BATCH = 100;

/**
 * A drain run starts no row past this (`ARCH-22e`). The drain job runs once a
 * minute, and the host may call a run up to 15 s early or late, as for the
 * core's other one-minute drains (`NOTIFICATION_DRAIN`,
 * `CONTACT_DISPATCH_DRAIN`), so the next run can start 45 s after this one.
 * The budget plus one row's worst case, the emitter's call budget
 * (`DEFAULT_KERNEL_FETCH_TIMEOUT_MS`, 10 s), ends a run by 40 s, which leaves
 * the closing backlog read and the job's prune their time before then. The
 * drain has no claim on its rows, so one run never overlapping the next is
 * what keeps a row from being sent twice at once.
 */
const AUDIT_DRAIN_RUN_BUDGET_MS = 30_000;

/**
 * `AUD-10`, `ARCH-21`. Built in the app's drain job and nowhere else. In order, marked only after the kernel accepts, so a
 * crash loses nothing. A row the kernel refuses for its content
 * (`AuditEnvelopeRefused`) is quarantined, logged at error level, and delivery
 * continues past it; any other failure stops the run at that row rather than
 * leave a gap. A throw is logged and rethrown so a stall never reads as a clean run
 * (`OBS-05h`).
 *
 * One run reads a batch, delivers it, and reads the next while the last came
 * back full, until a batch comes back short or empty or the run budget is
 * spent; it starts no row past the budget. A read that offers a row this run
 * already took ends the run, so a reader that serves marked rows cannot loop
 * it. Every successful run reports the rows it delivered across its batches,
 * the age of the oldest row still waiting when it ended, and the quarantine
 * backlog: together they are the oldest undelivered row.
 */
export function createOutboxDrain(deps: {
  outbox: AuditOutboxDrain;
  emitter: AuditEmitter;
  logger: Logger;
  /** Also the run budget's clock. */
  now: () => Date;
  /** Rows per read; default 100. */
  batch?: number;
  /** A run starts no row past this many milliseconds; default 30 s, which fits a one-minute schedule. */
  runBudgetMs?: number;
}): () => Promise<OutboxDrainReport> {
  const batch = deps.batch ?? AUDIT_DRAIN_BATCH;
  const runBudgetMs = deps.runBudgetMs ?? AUDIT_DRAIN_RUN_BUDGET_MS;
  if (!Number.isSafeInteger(batch) || batch < 1) {
    throw new Error(`createOutboxDrain: batch "${String(batch)}" is not a positive integer.`);
  }
  if (!Number.isFinite(runBudgetMs) || runBudgetMs <= 0) {
    throw new Error(`createOutboxDrain: runBudgetMs "${String(runBudgetMs)}" is not a positive number of milliseconds.`);
  }

  return async function drain(): Promise<OutboxDrainReport> {
    const started = deps.now().getTime();
    const spent = (): boolean => deps.now().getTime() - started >= runBudgetMs;
    const taken = new Set<string>();
    /** Rows the run's batches read. */
    let read = 0;
    let delivered = 0;
    let quarantined = 0;
    /** The staging time of the oldest row the run knows to be still waiting. */
    let oldest: string | undefined;
    let backlog: AuditQuarantineBacklog;
    try {
      batches: for (;;) {
        const rows = await deps.outbox.pending(batch);
        oldest = rows[0]?.staged_at;
        if (rows.length === 0 || rows.some((row) => taken.has(row.id))) break;
        read += rows.length;
        for (const row of rows) {
          oldest = row.staged_at;
          if (spent()) break batches;
          taken.add(row.id);
          try {
            await deps.emitter.emit(row.envelope);
          } catch (err) {
            if (!(err instanceof AuditEnvelopeRefused)) throw err;
            await deps.outbox.markQuarantined(row.id, err.status);
            quarantined += 1;
            // Read defensively: the refused envelope may be the malformed one.
            const refused = row.envelope as Partial<AuditEnvelope>;
            deps.logger.internal("audit_outbox_quarantined", {
              audit_id: row.id,
              action: typeof refused.action === "string" ? refused.action : "",
              status: err.status,
              correlation_id:
                typeof refused.request?.correlation_id === "string" ? refused.request.correlation_id : "",
              staged_at: row.staged_at,
            });
            continue;
          }
          await deps.outbox.markDelivered(row.id);
          delivered += 1;
        }
        if (rows.length < batch || spent()) {
          // The batch was the last: what is still waiting is what was staged after its read, or what the budget left.
          oldest = (await deps.outbox.pending(1))[0]?.staged_at;
          break;
        }
      }
      backlog = await deps.outbox.quarantineBacklog();
    } catch (err) {
      deps.logger.internal("audit_outbox_drain_failed", {
        delivered,
        quarantined,
        pending: read,
        oldest_lag_seconds: Math.round(ageSeconds(deps.now(), oldest)),
        ...errorLogFields(err),
      });
      throw err;
    }
    const end = deps.now();
    const lag = ageSeconds(end, oldest);
    const quarantineOldest = ageSeconds(end, backlog.oldest_staged_at);
    deps.logger.internal("audit_outbox_drained", {
      delivered,
      quarantined,
      pending: read,
      oldest_lag_seconds: Math.round(lag),
      quarantine_backlog: backlog.count,
      quarantine_oldest_seconds: Math.round(quarantineOldest),
    });
    return {
      delivered,
      oldest_lag_seconds: lag,
      quarantined,
      quarantine_backlog: backlog.count,
      quarantine_oldest_seconds: quarantineOldest,
    };
  };
}
