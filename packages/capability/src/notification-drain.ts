// SECURITY: sends email to people through a service integration; a wrong send or a leaked address reaches outside the platform, `contracts/security.md` "Security-sensitive paths".
/**
 * The notification drain (`NTF-07`, `NTF-08`, `NTF-10`): the scheduled
 * delivery of staged notifications through a message provider, never on a
 * request's path. Its shape is the audit outbox drain's (`AUD-10`) with one
 * difference: each row is retried on its own, so one recipient's refusal or
 * outage never holds another's row.
 *
 * An app wires it in the handler of its `deliver_notifications` capability,
 * which its scheduled job invokes under the app's service principal
 * (`ARCH-23`):
 *
 * ```ts
 * const drain = createNotificationDrain({ store, provider, addresses, kinds, origin, logger, now });
 * const report = await drain({ correlation_id: ctx.correlation_id, auditExtra: ctx.auditExtra });
 * ```
 *
 * `store` is the drain role's view of the notifications table
 * (`createPgNotificationDrainStore` in `@yourfriendaaron/runtime-pg`; a test
 * binds `createMemoryNotificationDrainStore`), `provider` the app's service
 * integration (`CONN-12`; local and test bind `createCaptureMessageProvider`,
 * `NTF-11`), and `addresses` the kernel's lookup (`NTF-01a`).
 *
 * An address and a rendered body exist only inside one send: neither is
 * stored, logged, audited or put in a thrown message (`NTF-01a`, `NTF-10`).
 */

import { ADDRESS_LOOKUP_BATCH_LIMIT } from "./address-lookup.js";
import type { AddressLookup } from "./address-lookup.js";
import { sha256Hex } from "./canonical.js";
import type { NotificationKind } from "./notification-kind.js";
import { NotificationRenderRefused, renderNotification } from "./notification.js";
import type { EnvelopePort, InboxPort } from "./agent-ports.js";
import { introspectForDispatch } from "./dispatch.js";
import { policiesOf } from "./agent-admission.js";
import type { AdmissionRegistry } from "./agent-admission.js";
import type { Logger } from "./ports.js";

/**
 * `NTF-07`, `NTF-08`, `ARCH-22d`. The drain's timing and limits, the named
 * constants a held window and a test hold their relations to. The spec's
 * tolerances may move them by a factor of two, recorded as a decision.
 */
export const NOTIFICATION_DRAIN = Object.freeze({
  /** The capability the job invokes, and the job's name on its log lines. */
  job: "deliver_notifications",
  /** The host's schedule: one run a minute. */
  period_seconds: 60,
  /** How early or late the host may call one run. */
  jitter_seconds: 15,
  /** The most rows one run claims. */
  batch: 25,
  /** One send's longest wait for the provider; past it the result is unobserved (`ERR-12`). */
  send_timeout_seconds: 10,
  /** A run starts no new send past this (`ARCH-22e`); the rows left are released to the next run. */
  run_budget_seconds: 40,
  /**
   * How long a claimed row is held from every other run (`ARCH-22g`): longer
   * than a run's budget plus one send's worst case, so an overlapping run
   * never sends a row twice, and short enough that a crashed run's rows are
   * owed again within minutes.
   */
  lease_seconds: 300,
  /** `NTF-07`. Sends per (recipient, kind) in one window. */
  limit_per_kind: 10,
  /** `NTF-07`. Sends per recipient across kinds in one window. */
  limit_per_recipient: 60,
  /** `NTF-07`. The window both limits count over. */
  limit_window_seconds: 3600,
  /** `NTF-08`. A row retried this long after its staging (or its re-drive) and still unsent is failed. */
  retry_horizon_seconds: 24 * 3600,
  /** The first retry's wait after a path failure; each further one doubles it. */
  backoff_base_seconds: 60,
  /** The longest wait between two retries. */
  backoff_max_seconds: 3600,
  /** `NTF-08b`: a held row is checked again this long after a failed check, as the held-effect drain re-checks. */
  held_recheck_seconds: 60,
  /** `NTF-08b`: a held row reaches the accountable person's inbox once this has passed since its staging. */
  held_inbox_after_seconds: 3600,
});

export type NotificationDrainSettings = {
  -readonly [K in Exclude<keyof typeof NOTIFICATION_DRAIN, "job">]: number;
};

/**
 * `ARCH-22d`: each relation the held-row timing holds, a line a test asserts.
 * A held row is checked again many times before it reaches the accountable
 * person's inbox, and reaches it well inside the retry horizon, so a person
 * hears of it before the row is failed.
 */
export function heldNotificationTimingRelations(settings: NotificationDrainSettings = NOTIFICATION_DRAIN): Record<string, boolean> {
  return {
    inbox_after_many_rechecks: settings.held_inbox_after_seconds >= 10 * settings.held_recheck_seconds,
    inbox_inside_the_horizon: settings.held_inbox_after_seconds * 2 <= settings.retry_horizon_seconds,
  };
}

/** `NTF-08`. What the drain writes in a row's status. */
export type NotificationOutcome =
  | "sent"
  | "indeterminate"
  | "quarantined"
  | "suppressed"
  | "undeliverable"
  | "expired"
  | "failed"
  /** `NTF-08b`: an agent-staged row whose dispatch check failed, re-checked as a held effect is. */
  | "held";

/** One owed row, as the drain's store returns it. */
export interface NotificationDrainRow {
  readonly id: string;
  readonly kind: string;
  readonly recipient_sub: string;
  readonly record_id: string;
  readonly parameters: unknown;
  readonly idempotency_key: string;
  /** The staging's correlation id (`IDN-07`). */
  readonly correlation_id: string;
  readonly staged_at: Date;
  readonly expires_at: Date;
  /** Where the retry horizon counts from: the staging, or an operator's re-drive. */
  readonly retry_from: Date;
  readonly status: "pending" | "indeterminate" | "held";
  readonly attempt_count: number;
  /** `NTF-08b`: the envelope of the agent invocation that staged it; the drain checks it before sending. */
  readonly envelope_id?: string;
  /**
   * With `envelope_id`: the envelope's cloud agent, which the dispatch check
   * compares. A row an app's derived token staged keeps it as its `agent_sub`,
   * not its staging principal; a store answers that `agent_sub` here.
   */
  readonly principal_sub?: string;
  /** With `envelope_id`: the accountable person it acted for, who receives the held item. */
  readonly origin_sub?: string;
}

/** The sends one (recipient, kind) bucket holds in the limit window. */
export interface NotificationSendWindow {
  readonly recipient_sub: string;
  readonly kind: string;
  readonly count: number;
  /** The oldest send counted. */
  readonly oldest: Date;
}

/** What the drain writes on a row it claimed. */
export interface NotificationRowUpdate {
  readonly status: "pending" | NotificationOutcome;
  readonly attempt_count: number;
  readonly next_attempt_at: Date;
  /** Set exactly on a final outcome (`NTF-09`). */
  readonly outcome_at: Date | null;
  /** The provider's status on a content refusal; `null` otherwise. */
  readonly refusal_status: number | null;
}

/** The backlogs `notification_drain_finished` reports (`OBS-11`). */
export interface NotificationDrainBacklog {
  /** The staging time of the oldest row still owed; `null` when none. */
  readonly oldest_owed_staged_at: Date | null;
  readonly quarantined: number;
  readonly undeliverable: number;
}

/**
 * The drain role's view of the notifications table. Kept out of
 * `CapabilityRuntimePorts`: only the drain reads a row's parameters
 * (`DATA-05a`).
 */
export interface NotificationDrainStore {
  /**
   * Claims up to `limit` owed rows due by `now` (status `pending` or
   * `indeterminate`), compare-and-set, by moving their `next_attempt_at` to
   * `lease_until`, so no overlapping run takes them. Oldest staging first.
   */
  claimDue(now: Date, lease_until: Date, limit: number): Promise<readonly NotificationDrainRow[]>;
  /** The sends each (recipient, kind) of `recipients` holds since `since`. */
  sendsSince(recipients: readonly string[], since: Date): Promise<readonly NotificationSendWindow[]>;
  /** The (recipient, kind) pairs of `pairs` the recipient opted out of (`NTF-06`), as `sub\u0000kind`. */
  optedOut(pairs: readonly { readonly recipient_sub: string; readonly kind: string }[]): Promise<ReadonlySet<string>>;
  /** Writes `update` on a row still owed; a row no longer owed is left alone. */
  record(id: string, update: NotificationRowUpdate): Promise<void>;
  backlog(): Promise<NotificationDrainBacklog>;
}

/** What a message provider is handed: one email to one address, plain text with an optional HTML part. */
export interface OutboundMessage {
  readonly to: string;
  readonly subject: string;
  /** The rendered text, each route-built link as its bare URL, a blank line, and the record link (`NTF-05`). */
  readonly text: string;
  /** For a kind with `render_html`: the package-built HTML body, its record link last (`NTF-04`). */
  readonly html?: string;
}

/**
 * What one send came to. `refused` is the provider refusing the content
 * (`400`, `413`, `422`): the same bytes cannot succeed. `unavailable` is the
 * path (network, a credential, `429`, `5xx`), proven not acted on.
 * `timeout` is a result that went unobserved: the send may have happened.
 */
export type MessageSendResult =
  | { readonly outcome: "sent" }
  | { readonly outcome: "refused"; readonly status: number }
  | { readonly outcome: "unavailable"; readonly status?: number; readonly retry_after_seconds?: number }
  | { readonly outcome: "timeout" };

/**
 * `CONN-12`, `NTF-08`. A message provider reached as a service integration.
 * `idempotency_key` is the same on every attempt of one notification: the
 * provider's idempotency header where it offers one, otherwise a message id
 * derived from it. A throw is a result unobserved, as `timeout` is.
 */
export interface MessageProvider {
  /** The provider's name on `connector_call_failed` (`OBS-05f`); never text a provider sent. */
  readonly name: string;
  send(message: OutboundMessage, idempotency_key: string): Promise<MessageSendResult>;
}

/**
 * A drain run the store or the lookup ended. It names the cause's error name
 * alone, never its message, which may quote an address or a row (`NTF-10`).
 */
export class NotificationDrainFailed extends Error {
  readonly cause_name: string;
  constructor(cause_name: string) {
    super(`The notification drain stopped: ${cause_name}. Every row it finished is recorded; the rest are owed when their lease ends.`);
    this.name = "NotificationDrainFailed";
    this.cause_name = cause_name;
  }
}

/** The statuses that refuse a message's own content (`NTF-08`). */
export function isMessageContentRefusal(status: number): boolean {
  return status === 400 || status === 413 || status === 422;
}

/** The counts one run records on its audit row and its finishing line (`CONN-07`, `NTF-10`). */
export interface NotificationDrainCounts {
  sent: number;
  indeterminate: number;
  quarantined: number;
  suppressed: number;
  undeliverable: number;
  expired: number;
  failed: number;
  /** Over a limit, owed to the next clear window (`NTF-07`). */
  deferred: number;
  /** A path failure, owed again after backoff (`NTF-08a`). */
  retried: number;
  /** Claimed but left for the next run when the run budget ran out. */
  released: number;
  /** `NTF-08b`: an agent-staged row whose dispatch check failed, re-checked later. */
  held: number;
}

export interface NotificationDrainReport extends NotificationDrainCounts {
  /** The oldest owed row's age at the end of the run; 0 when none. Alert on it (`OBS-11`). */
  oldest_owed_seconds: number;
  quarantine_backlog: number;
  undeliverable_backlog: number;
}

const COUNT_KEYS: readonly (keyof NotificationDrainCounts)[] = [
  "sent",
  "indeterminate",
  "quarantined",
  "suppressed",
  "undeliverable",
  "expired",
  "failed",
  "deferred",
  "retried",
  "released",
  "held",
];

export interface NotificationDrainDeps {
  store: NotificationDrainStore;
  provider: MessageProvider;
  addresses: AddressLookup;
  /** Every kind the app declares; a row of a kind not here is quarantined. */
  kinds: readonly NotificationKind[];
  /** The app's configured origin, the base of every link (`NTF-05`). */
  origin: string;
  logger: Logger;
  now: () => Date;
  /** Tests may shorten them (`NTF-11`); production keeps `NOTIFICATION_DRAIN`. */
  settings?: Partial<NotificationDrainSettings>;
  /**
   * `NTF-08b`: the app's envelope port, which checks an agent-staged row before
   * it is sent. Absent, such a row is held, failing closed.
   */
  envelope?: EnvelopePort;
  /** `NTF-08b`: posts a held row to the accountable person after `held_inbox_after_seconds`. */
  inbox?: InboxPort;
  /** The app's name, on the held row's inbox item, and the app a replaced mandate is judged for. */
  app?: string;
  /** The app's registry: a row under a replaced mandate is judged by its `mandate_policy` compares (`CAP-31b`); absent, it stays held. */
  registry?: AdmissionRegistry;
}

export interface NotificationDrainRun {
  /** The drain run's own correlation id, beside each row's staging one. */
  correlation_id: string;
  /**
   * The capability's `ctx.auditExtra`: the run's counts land on its one audit
   * row (`CONN-07`, `CONN-16`), on success and on failure.
   */
  auditExtra?: (key: string, value: number) => void;
  /** The domain of the capability's audit action; default `"notifications"`. */
  audit_domain?: string;
}

/**
 * The key a provider sees: a digest of the kind and the row's key, the same
 * on every attempt, which names no record (`NTF-08`, `ERR-12`).
 */
export async function notificationProviderKey(kind: string, idempotency_key: string): Promise<string> {
  return `ntf_${(await sha256Hex(`${kind}\u0000${idempotency_key}`)).slice(0, 40)}`;
}

/** The wait before retry `attempt` (1 for the first) after a path failure. */
export function notificationBackoffSeconds(attempt: number, settings: Pick<NotificationDrainSettings, "backoff_base_seconds" | "backoff_max_seconds"> = NOTIFICATION_DRAIN): number {
  const exponent = Math.max(0, Math.min(attempt - 1, 30));
  return Math.min(settings.backoff_base_seconds * 2 ** exponent, settings.backoff_max_seconds);
}

/** Why an agent-staged row is held, as the person reads it on the inbox page. */
const HELD_REASON_TEXT: Record<"requester_demoted" | "agent_paused" | "envelope_inactive" | "kernel_unreachable", string> = {
  requester_demoted: "you no longer hold a role the request relied on",
  agent_paused: "the cloud agent is paused",
  envelope_inactive: "the agent's authority for it has ended, so it will not be sent",
  kernel_unreachable: "its authority could not be confirmed",
};

/**
 * The ref of the one item that says a held row will not be sent: the inbox is
 * idempotent on (app, kind, ref_id), so the held notice's own ref would drop it.
 */
const heldEndedRef = (row: NotificationDrainRow): string => `notification:${row.id}:refused`;
/** How long that item stays in the inbox: the row's own expiry may be past. */
const HELD_ENDED_DEADLINE_SECONDS = 24 * 3600;

const pairKey = (sub: string, kind: string): string => `${sub}\u0000${kind}`;
const addSeconds = (at: Date, seconds: number): Date => new Date(at.getTime() + seconds * 1000);

function errorName(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}

type SendAttempt = MessageSendResult | { readonly outcome: "threw"; readonly error_name: string };

/**
 * `NTF-07`, `NTF-08`. Builds one drain run. Per claimed row, in staging
 * order: a kind the app no longer declares is quarantined; a row past
 * `expires_at` expires; a retried row past the horizon fails; an opted-out
 * recipient is suppressed unless the kind is required; a subject with no
 * address is undeliverable; a body the renderer refuses is quarantined; a
 * row over a limit is deferred to its bucket's next clear window; the rest
 * are sent under `notificationProviderKey`. A run that throws (the store or
 * the lookup failed) has recorded every row it finished; its claimed rows are
 * owed again when their lease ends. Its counts reach the audit row either way.
 */
export function createNotificationDrain(deps: NotificationDrainDeps): (run: NotificationDrainRun) => Promise<NotificationDrainReport> {
  const { job: _job, ...defaults } = NOTIFICATION_DRAIN;
  const settings: NotificationDrainSettings = { ...defaults, ...deps.settings };
  const kinds = new Map(deps.kinds.map((kind) => [kind.name, kind]));

  return async function drain(run: NotificationDrainRun): Promise<NotificationDrainReport> {
    const counts: NotificationDrainCounts = Object.fromEntries(COUNT_KEYS.map((key) => [key, 0])) as unknown as NotificationDrainCounts;
    const started = deps.now();
    const log = (event: string, row: NotificationDrainRow, extra: Record<string, string | number | boolean> = {}): void => {
      deps.logger.internal(event, {
        notification_id: row.id,
        kind: row.kind,
        recipient_sub: row.recipient_sub,
        origin_correlation_id: row.correlation_id,
        correlation_id: run.correlation_id,
        ...extra,
      });
    };
    /** When a row's next attempt is due: its backoff or the vendor's longer wait, and no later than the horizon that ends it. */
    const retryAt = (row: NotificationDrainRow, at: Date, attempts: number, vendor_wait_seconds = 0): Date => {
      const due = addSeconds(at, Math.max(notificationBackoffSeconds(attempts, settings), vendor_wait_seconds));
      const horizon = addSeconds(row.retry_from, settings.retry_horizon_seconds);
      return due < horizon ? due : horizon;
    };
    const finish = async (row: NotificationDrainRow, outcome: NotificationOutcome, at: Date, extra: { attempts?: number; refusal_status?: number | null; reason?: string; vendor_wait_seconds?: number } = {}): Promise<void> => {
      const final = outcome !== "indeterminate" && outcome !== "quarantined" && outcome !== "held";
      await deps.store.record(row.id, {
        status: outcome,
        attempt_count: extra.attempts ?? row.attempt_count,
        next_attempt_at:
          outcome === "indeterminate"
            ? retryAt(row, at, extra.attempts ?? row.attempt_count, extra.vendor_wait_seconds)
            : outcome === "held"
              ? addSeconds(at, settings.held_recheck_seconds)
              : at,
        outcome_at: final ? at : null,
        refusal_status: extra.refusal_status ?? null,
      });
      counts[outcome] += 1;
      log(`notification_${outcome}`, row, {
        attempt_count: extra.attempts ?? row.attempt_count,
        ...(extra.reason === undefined ? {} : { reason: extra.reason }),
        ...(extra.refusal_status === undefined || extra.refusal_status === null ? {} : { status: extra.refusal_status }),
      });
    };

    /**
     * Tells the person a held row's notice reached that it ran out of time;
     * false when the item could not be posted, and the row stays held for it.
     */
    const tellHeldEnded = async (row: NotificationDrainRow): Promise<boolean> => {
      if (row.status !== "held" || deps.inbox === undefined || deps.app === undefined || row.origin_sub === undefined) return true;
      // Held for less than the window, it was never put before them.
      if (started.getTime() - row.staged_at.getTime() < settings.held_inbox_after_seconds * 1000) return true;
      try {
        await deps.inbox.post({
          kind: "held_effect",
          app: deps.app,
          ref_id: heldEndedRef(row),
          rendered: `A ${row.kind} notification that was held ran out of time. It will not be sent.`,
          recipient_sub: row.origin_sub,
          ...(row.principal_sub === undefined ? {} : { agent_sub: row.principal_sub }),
          deadline: addSeconds(started, HELD_ENDED_DEADLINE_SECONDS),
          correlation_id: row.correlation_id,
        });
      } catch {
        log("notification_held_inbox_failed", row, { reason: "expired" });
        return false;
      }
      return true;
    };

    /**
     * `NTF-08b`, `CAP-30b`: an agent-staged row passes the dispatch check
     * before it is sent. On a hold it moves to `held` and is checked again;
     * once an hour has passed since its staging it reaches the accountable
     * person's inbox, and a row whose envelope ended is then `failed`, never
     * sent. A row no agent staged passes.
     */
    const passesDispatchCheck = async (row: NotificationDrainRow): Promise<boolean> => {
      if (row.envelope_id === undefined) return true;
      const now = deps.now();
      const { verdict, introspection } = await introspectForDispatch({
        envelope: deps.envelope,
        envelope_id: row.envelope_id,
        agent_sub: row.principal_sub ?? "",
        now,
        correlation_id: row.correlation_id,
        ...(deps.app === undefined ? {} : { app: deps.app }),
        ...(deps.registry === undefined ? {} : { policies: policiesOf(deps.registry) }),
      });
      if (verdict.kind === "pass") return true;
      let posted = false;
      if (deps.inbox !== undefined && deps.app !== undefined && row.origin_sub !== undefined && now.getTime() - row.staged_at.getTime() >= settings.held_inbox_after_seconds * 1000) {
        try {
          // Idempotent on (app, kind, ref_id): a later check posts nothing new.
          await deps.inbox.post({
            kind: "held_effect",
            app: deps.app,
            ref_id: verdict.reason === "envelope_inactive" ? heldEndedRef(row) : `notification:${row.id}`,
            rendered: `A ${row.kind} notification is held: ${HELD_REASON_TEXT[verdict.reason]}.`,
            recipient_sub: row.origin_sub,
            ...(row.principal_sub === undefined ? {} : { agent_sub: row.principal_sub }),
            deadline: row.expires_at,
            correlation_id: row.correlation_id,
            ...(introspection === undefined || introspection.envelope_id !== row.envelope_id || introspection.mode === "on_request"
              ? {}
              : { path: introspection.mode }),
          });
          posted = true;
        } catch {
          // Posted on a later check; the row stays held meanwhile.
          posted = false;
          log("notification_held_inbox_failed", row, { reason: verdict.reason });
        }
      }
      if (verdict.reason === "envelope_inactive" && posted) await finish(row, "failed", now, { reason: "envelope_inactive" });
      else await finish(row, "held", now, { reason: verdict.reason });
      return false;
    };

    try {
      const claimed = [...(await deps.store.claimDue(started, addSeconds(started, settings.lease_seconds), settings.batch))].sort(
        (a, b) => a.staged_at.getTime() - b.staged_at.getTime() || a.id.localeCompare(b.id, "en", { numeric: true }),
      );

      // Expiry, the horizon and the kind first: none needs a lookup.
      const open: NotificationDrainRow[] = [];
      for (const row of claimed) {
        const kind = kinds.get(row.kind);
        if (row.expires_at.getTime() <= started.getTime()) {
          if (await tellHeldEnded(row)) await finish(row, "expired", started);
          else await finish(row, "held", started, { reason: "expired" });
        } else if (kind === undefined) await finish(row, "quarantined", started, { reason: "kind_undeclared" });
        else if (row.attempt_count > 0 && started.getTime() >= addSeconds(row.retry_from, settings.retry_horizon_seconds).getTime()) {
          if (await tellHeldEnded(row)) await finish(row, "failed", started, { reason: "retry_horizon" });
          else await finish(row, "held", started, { reason: "retry_horizon" });
        } else if (await passesDispatchCheck(row)) open.push(row);
      }

      const optedOut = open.length === 0 ? new Set<string>() : await deps.store.optedOut(open.map((row) => ({ recipient_sub: row.recipient_sub, kind: row.kind })));
      const reachable: NotificationDrainRow[] = [];
      for (const row of open) {
        if (kinds.get(row.kind)?.required === false && optedOut.has(pairKey(row.recipient_sub, row.kind))) {
          await finish(row, "suppressed", started);
        } else reachable.push(row);
      }

      const recipients = [...new Set(reachable.map((row) => row.recipient_sub))];
      const addresses = new Map<string, string>();
      for (let at = 0; at < recipients.length; at += ADDRESS_LOOKUP_BATCH_LIMIT) {
        for (const [sub, address] of await deps.addresses.lookup(recipients.slice(at, at + ADDRESS_LOOKUP_BATCH_LIMIT))) {
          addresses.set(sub, address);
        }
      }

      // The limit windows: what each bucket sent in the last window, plus this run's sends.
      const windowStart = addSeconds(started, -settings.limit_window_seconds);
      const perKind = new Map<string, { count: number; oldest: Date }>();
      const perRecipient = new Map<string, { count: number; oldest: Date }>();
      const add = (map: Map<string, { count: number; oldest: Date }>, key: string, count: number, oldest: Date): void => {
        const held = map.get(key);
        map.set(key, held === undefined ? { count, oldest } : { count: held.count + count, oldest: held.oldest < oldest ? held.oldest : oldest });
      };
      if (recipients.length > 0) {
        for (const window of await deps.store.sendsSince(recipients, windowStart)) {
          add(perKind, pairKey(window.recipient_sub, window.kind), window.count, window.oldest);
          add(perRecipient, window.recipient_sub, window.count, window.oldest);
        }
      }

      for (const row of reachable) {
        const now = deps.now();
        if (now.getTime() - started.getTime() >= settings.run_budget_seconds * 1000) {
          await deps.store.record(row.id, {
            status: row.status,
            attempt_count: row.attempt_count,
            next_attempt_at: now,
            outcome_at: null,
            refusal_status: null,
          });
          counts.released += 1;
          continue;
        }
        const kind = kinds.get(row.kind) as NotificationKind;
        const address = addresses.get(row.recipient_sub);
        if (address === undefined) {
          await finish(row, "undeliverable", now);
          continue;
        }
        let rendered;
        try {
          rendered = renderNotification(kind, { parameters: row.parameters, record_id: row.record_id, origin: deps.origin });
        } catch (err) {
          // `NTF-08a`: a kind's code that throws is that row's failure alone, so the rows after it are still sent. What it threw may quote a parameter, so the line names only the fixed reason.
          await finish(row, "quarantined", now, { reason: err instanceof NotificationRenderRefused ? err.code : "render_threw" });
          continue;
        }

        const bucket = pairKey(row.recipient_sub, row.kind);
        const held = perKind.get(bucket);
        const total = perRecipient.get(row.recipient_sub);
        const fullKind = held !== undefined && held.count >= settings.limit_per_kind;
        const fullAll = total !== undefined && total.count >= settings.limit_per_recipient;
        if (fullKind || fullAll) {
          const clears = [fullKind ? held : undefined, fullAll ? total : undefined]
            .filter((window) => window !== undefined)
            .map((window) => addSeconds(window.oldest, settings.limit_window_seconds).getTime());
          const clear = new Date(Math.max(now.getTime(), ...clears));
          await deps.store.record(row.id, {
            status: row.status,
            attempt_count: row.attempt_count,
            next_attempt_at: clear,
            outcome_at: null,
            refusal_status: null,
          });
          counts.deferred += 1;
          log("notification_deferred", row, { reason: fullKind ? "limit_per_kind" : "limit_per_recipient" });
          continue;
        }

        const attempts = row.attempt_count + 1;
        const result = await sendWithin(
          deps.provider,
          {
            to: address,
            subject: rendered.subject,
            text: `${rendered.text}\n\n${rendered.link}`,
            ...(rendered.html === undefined ? {} : { html: rendered.html }),
          },
          await notificationProviderKey(row.kind, row.idempotency_key),
          settings.send_timeout_seconds,
        );
        const after = deps.now();
        const quarantined = result.outcome === "refused" && isMessageContentRefusal(result.status);
        const pastHorizon = after.getTime() >= addSeconds(row.retry_from, settings.retry_horizon_seconds).getTime();
        const vendorWait = result.outcome === "unavailable" && result.retry_after_seconds !== undefined ? { vendor_wait_seconds: result.retry_after_seconds } : {};
        if (result.outcome !== "sent") {
          deps.logger.internal("connector_call_failed", {
            provider: deps.provider.name,
            operation: "send",
            attempt: attempts,
            will_retry: !quarantined && !pastHorizon,
            ...("status" in result && result.status !== undefined ? { status: result.status } : {}),
            ...(result.outcome === "unavailable" && result.retry_after_seconds !== undefined ? { retry_after_seconds: result.retry_after_seconds } : {}),
            correlation_id: run.correlation_id,
            ...(result.outcome === "threw" ? { error_name: result.error_name } : { error_code: result.outcome }),
          });
        }
        if (result.outcome === "sent") {
          add(perKind, bucket, 1, after);
          add(perRecipient, row.recipient_sub, 1, after);
          await finish(row, "sent", after, { attempts });
        } else if (quarantined) {
          await finish(row, "quarantined", after, { attempts, refusal_status: result.status, reason: "provider_refused" });
        } else if (pastHorizon) {
          await finish(row, "failed", after, { attempts, reason: "retry_horizon" });
        } else if (result.outcome === "timeout" || result.outcome === "threw" || row.status === "indeterminate") {
          // Unobserved, or a retry of a send that may already have happened: retried under the same key only (`ERR-12`).
          await finish(row, "indeterminate", after, { attempts, reason: result.outcome === "threw" ? "provider_threw" : result.outcome, ...vendorWait });
        } else {
          const due = retryAt(row, after, attempts, vendorWait.vendor_wait_seconds);
          await deps.store.record(row.id, {
            status: "pending",
            attempt_count: attempts,
            next_attempt_at: due,
            outcome_at: null,
            refusal_status: null,
          });
          counts.retried += 1;
          log("notification_send_retried", row, {
            attempt_count: attempts,
            retry_in_seconds: Math.round((due.getTime() - after.getTime()) / 1000),
            ...(result.status === undefined ? {} : { status: result.status }),
          });
        }
      }

      const backlog = await deps.store.backlog();
      const end = deps.now();
      const oldest = backlog.oldest_owed_staged_at === null ? 0 : Math.max(0, (end.getTime() - backlog.oldest_owed_staged_at.getTime()) / 1000);
      deps.logger.internal("notification_drain_finished", {
        correlation_id: run.correlation_id,
        ...counts,
        oldest_owed_seconds: Math.round(oldest),
        quarantine_backlog: backlog.quarantined,
        undeliverable_backlog: backlog.undeliverable,
      });
      return { ...counts, oldest_owed_seconds: oldest, quarantine_backlog: backlog.quarantined, undeliverable_backlog: backlog.undeliverable };
    } catch (err) {
      // The cause by name alone: a store or lookup message may quote a row (`NTF-10`).
      const name = errorName(err);
      deps.logger.internal("notification_drain_failed", { correlation_id: run.correlation_id, ...counts, error_name: name });
      // Rethrown by name alone: the pipeline logs a handler's error message, and a lookup's or store's may quote an address (`NTF-10`).
      throw new NotificationDrainFailed(name);
    } finally {
      if (run.auditExtra !== undefined) {
        const domain = run.audit_domain ?? "notifications";
        for (const key of COUNT_KEYS) run.auditExtra(`${domain}.${key}`, counts[key]);
      }
    }
  };
}

/** One send, bounded by `timeout_seconds`; a throw or the bound passing is a result unobserved. */
async function sendWithin(provider: MessageProvider, message: OutboundMessage, key: string, timeout_seconds: number): Promise<SendAttempt> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<SendAttempt>((resolve) => {
    timer = setTimeout(() => resolve({ outcome: "timeout" }), timeout_seconds * 1000);
  });
  try {
    return await Promise.race([
      provider.send(message, key).then(
        (result): SendAttempt => result,
        (err: unknown): SendAttempt => ({ outcome: "threw", error_name: errorName(err) }),
      ),
      bound,
    ]);
  } finally {
    clearTimeout(timer);
  }
}
