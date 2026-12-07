/**
 * The kernel's own log events and its logger. Platform events live in
 * `@yourfriendaaron/capability`; a name reusing one is refused (`OBS-02`). Fields
 * are identifiers, codes and counts, never personal data or secrets (`SEC-05`);
 * `bounded` events are rate-limited per reason (`OBS-08`).
 *
 * A composition whose own code logs events of its own spreads this catalogue
 * into its own and passes that logger (`configureKernelComposition`'s
 * `logger`).
 */

import type { LogEventCatalog, Logger } from "@yourfriendaaron/capability";
import { createLogger } from "@yourfriendaaron/runtime-pg";

export const KERNEL_LOG_EVENTS = {
  listening: { level: "info" },
  stopping: { level: "info", fields: ["signal"] },
  /** `pg.Pool` evicted an idle client the backend closed (maintenance, failover). */
  "pool.idle_client_error": { level: "warn", fields: ["code"] },
  /** The listener did not close at shutdown; the pool is closed after it all the same. */
  listener_close_failed: { level: "warn", fields: ["code"] },
  /** The pool did not close at shutdown; the run ends on that failure. */
  pool_close_failed: { level: "warn", fields: ["code"] },
  "signing_key.activated": { level: "info", fields: ["kid"] },
  "signing_key.activated_by_peer": { level: "info" },
  /** The migration command finished: counts, the role it ran as, and the baseline a run adopted. */
  migrate_applied: { level: "info", fields: ["applied", "ran_as", "adopted"] },

  tick: { level: "info", fields: ["reason", "kid", "retired"] },
  /** The reconcile finished: whether anything changed, and the scopes a role gained or lost. */
  reconcile_roles: {
    level: "info",
    fields: ["noop", "run_at", "apps_created", "roles_created", "roles_updated", "scopes_added", "scopes_removed"],
  },
  /** The reconcile's machine grant step finished (`IDN-11`): counts by outcome, and the coverage gaps it found. */
  reconcile_machine_grants: {
    level: "info",
    fields: ["applied", "unchanged", "absent", "revoked", "gaps", "correlation_id"],
  },
  /** One committed list applied in place: the principal, the scopes it gained and lost, and the audit row. */
  machine_grant_applied: {
    level: "info",
    fields: ["target", "principal_id", "scopes_added", "scopes_removed", "audit_envelope_id", "correlation_id"],
  },
  /** An agent tool an agent client's grant does not reach (`IDN-11`): information for the operator, not a defect. */
  machine_grant_gap: { level: "info", fields: ["client_id", "connector", "tool", "scope"] },
  /** The first-administrator run granted `kernel.admin`: identifiers only, never the email. */
  first_kernel_admin_granted: {
    level: "info",
    fields: ["subject", "grant_id", "audit_envelope_id", "correlation_id", "request_id"],
  },
  /** The revoke run revoked a named service principal: identifiers only. */
  service_principal_revoked: {
    level: "info",
    fields: ["service_id", "outcome", "audit_envelope_id", "correlation_id", "request_id"],
  },
  /** The rotation run rotated the signing key: key ids and counts only, never key material. */
  signing_key_rotated: {
    level: "info",
    fields: [
      "previous_key_id",
      "key_id",
      "compromised",
      "revoked_keys",
      "retired_keys",
      "audit_envelope_id",
      "correlation_id",
      "request_id",
    ],
  },
  "audit-ops": {
    level: "info",
    fields: [
      "period",
      "anchored",
      "anchor_period",
      "anchor_head_hash",
      "broken_at_id",
      "head_hash",
      "anchor_mismatch",
      "retention_dropped",
      "retention_pending_export",
    ],
  },
  /** `audit-ops` verified the chain and it did NOT hold (`AUD-14`). */
  audit_chain_verification_failed: { level: "error", fields: ["period", "anchor_mismatch"] },
  "partition-ahead": { level: "info", fields: ["created", "reowned", "through"] },
  signing_key_rotation_tick: { level: "info", fields: ["reason", "kid"] },
  signing_key_retention_tick: { level: "info" },
  idempotency_retention_tick: { level: "info" },
  rate_limit_admit_retention_tick: { level: "info" },
  budget_spend_retention_tick: { level: "info" },
  budget_spend_report_retention_tick: { level: "info" },
  /** The agent ledger's recovery released reservations held past their round's deadline plus an hour (as-fsy.5). */
  agent_ledger_recovery_tick: { level: "info" },
  token_retention_tick: { level: "info" },
  /**
   * The tick's `drain_kernel_notifications` step finished (`NTF-08`): `skipped`
   * with `reason` when no `message_provider` is set, else the drain's outcome
   * counts; the prune's count and the backlogs either way. Counts only.
   */
  kernel_notification_drain_tick: { level: "info", fields: ["reason"] },
  /**
   * The notification drain's one audit row for a run could not be written
   * (`NTF-10`): the step fails with the drain's own error when the run failed,
   * else with the audit write's; logged by the error's name and the run's
   * correlation id alone.
   */
  kernel_notification_audit_failed: { level: "error", fields: ["error_name"] },

  /** The sign-in alert searches for this name. */
  "kernel.protocol.refused": { level: "warn", fields: ["stage", "reason", "description"], bounded: true },
  /**
   * The callback sent a person whose sessions were ended back to the provider
   * for a fresh login (`IDN-10a`): the reason the sign-in lacked one. Not a
   * refusal; a fresh leg that still lacks one is `kernel.protocol.refused`.
   */
  "kernel.protocol.fresh_login_asked": { level: "info", fields: ["reason", "correlation_id"], bounded: true },
  /** The identity provider gave no answer about a person's account standing (`identity/account-standing.ts`). */
  account_standing_unavailable: { level: "warn", fields: ["provider", "reason"], bounded: true },
  /** The identity provider's directory gave no name for a person the kernel holds none for (`AccountDirectory.displayNameOf`); a later exchange asks again. */
  directory_name_unavailable: { level: "warn", fields: ["provider", "reason"], bounded: true },
  /**
   * A device route's per-source or total window is spent (`CAP-17`, RFC 8628):
   * the route, which bound refused, and the request's correlation id.
   */
  device_route_throttled: { level: "warn", fields: ["route", "bound", "correlation_id"], bounded: true },
  /**
   * A session cookie was PRESENT and did not verify, a diagnostic beside the
   * request's one `auth_failed` (`OBS-05b`). A missing cookie logs nothing.
   */
  session_read_failed: { level: "warn", fields: ["reason"], bounded: true },

  /**
   * An admin page refused a request: no session (`authenticate`), a foreign
   * `Origin` (`origin`, `SEC-17`), or a session without the route's scopes
   * (`authorize`, `missing_scope`, beside the pipeline's denied audit row).
   */
  admin_page_refused: { level: "warn", fields: ["page", "stage", "reason"], bounded: true },
  /**
   * A failure inside an admin response that was not a 5xx (`OBS-06`): sign-out
   * could not record its audit row and the session still ends, or one panel's
   * read failed inside a page answered below 500. A 5xx answer is `surface_error`.
   */
  admin_page_failed: { level: "error", fields: ["page", "stage", "code"] },

  /** The inbox page refused a confirmation, with the fixed reason (as-fsy.6). Never a subject or a claim value. */
  inbox_confirmation_refused: { level: "warn", fields: ["inbox_item_id", "reason"], bounded: true },
  /** A confirmation or refusal was recorded on the inbox page (as-fsy.6). */
  inbox_confirmation_recorded: { level: "info", fields: ["inbox_item_id", "outcome"] },
  /** The app's `on_confirm` did not take an outcome; the inbox drain retries it with backoff. */
  inbox_outcome_delivery_failed: { level: "warn", fields: ["inbox_item_id", "attempts"] },
  /** A lapsed staged act's handoff has no recipient: no requester with a role and no sponsor (`OBS-07`). */
  inbox_handoff_unrouted: { level: "error", fields: ["inbox_item_id"] },
  /** One staged act's lapse failed and stays owed to the next run. */
  inbox_lapse_failed: { level: "error", fields: ["inbox_item_id"] },
  /** One inbox drain run finished: counts only. */
  inbox_drain_finished: { level: "info", fields: ["lapsed", "unrouted", "delivered", "delivery_failed"] },
  /** A mandate signature was refused on the signing page (as-8wp.3, `IDN-15a`): a fixed reason and the mandate id. */
  mandate_signature_refused: { level: "warn", fields: ["mandate_id", "reason"], bounded: true },
  /** A grantor signed a mandate on the signing page. */
  mandate_signed: { level: "info", fields: ["mandate_id"] },
  /** One mandate's tick step failed and stays owed to the next run (`OBS-07`). */
  mandate_tick_failed: { level: "error", fields: ["mandate_id", "step"] },
  /** One mandate tick step finished: counts only. */
  mandate_tick_finished: { level: "info", fields: ["expired", "reviews_posted", "reviews_overdue", "digests_posted"] },
} as const satisfies LogEventCatalog;

/** `OBS-08`'s window for the kernel: ten lines per reason per minute. */
export const KERNEL_LOG_BOUND = { per_window: 10, window_seconds: 60 } as const;

/** The package's catalogued logger, stamped with `build` (`"unknown"` when absent). */
export function createKernelLogger(
  options: { build?: string; write?: (line: string) => void; strict?: boolean; now?: () => Date } = {},
): Logger {
  return createLogger({
    app: "kernel",
    build: options.build ?? "unknown",
    events: KERNEL_LOG_EVENTS,
    bound: KERNEL_LOG_BOUND,
    ...(options.write === undefined ? {} : { write: options.write }),
    ...(options.strict === undefined ? {} : { strict: options.strict }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
}
