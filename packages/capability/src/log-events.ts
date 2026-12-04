/**
 * The closed log event catalog (`OBS-02`); an app adds its own in
 * `src/log-events.ts`. Each entry fixes level (`OBS-04`) and lists every field
 * its call sites send beyond `COMMON_LOG_FIELDS` (`OBS-09b`), as the catalog
 * test reads them from the source: `fields` for a string (an identifier or a
 * fixed code), `numbers` for a count, a duration, a status or a flag, sent
 * only as a number or a boolean. The logger drops a string under any name
 * `fields` does not list, a `numbers` name included, since a string is where
 * an email or body gets in (`OBS-09`). `bounded` marks an event an
 * unauthenticated caller can repeat (`OBS-08`).
 */

/** `error` needs a human; `warn` is a refusal or degraded path; `info` is lifecycle; `debug` is off in production. */
export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

export interface LogEventSpec {
  readonly level: LogLevel;
  /** String fields: an identifier or a fixed code, never content. */
  readonly fields?: readonly string[];
  /** Fields sent only as a number or a boolean; a string under one of these names is dropped. */
  readonly numbers?: readonly string[];
  /** Per `reason` (`OBS-08`). */
  readonly bounded?: boolean;
}

export type LogEventCatalog = Readonly<Record<string, LogEventSpec>>;

/** `AUD-07`, `JWT-08`, and `errorLogFields`' pair. */
export const COMMON_LOG_FIELDS = [
  "correlation_id",
  "run_id",
  "capability",
  "surface",
  "sub",
  "act_sub",
  "jti",
  "error_code",
  "error_name",
  "error_message",
] as const;

const SIDE = ["side"] as const;
/** What a job's run reports: `runSteps`' step counts and the metric evaluation job's run report. */
const JOB_RUN = ["duration_ms", "steps", "failed", "skipped", "due", "evaluated", "stale", "denied", "deferred", "left"] as const;
const NOTIFICATION = ["notification_id", "kind", "recipient_sub", "origin_correlation_id", "reason"] as const;
/** A notification drain run's counts (`NotificationDrainCounts`). */
const NOTIFICATION_COUNTS = [
  "sent", "indeterminate", "quarantined", "suppressed", "undeliverable", "expired", "failed", "deferred", "retried", "released", "held",
] as const;
const CONTACT_MESSAGE = ["contact_message_id", "kind", "contact_id", "channel", "provider", "origin_correlation_id", "reason"] as const;

export const PLATFORM_EVENTS = {
  // Surfaces (`OBS-05a`, `OBS-05b`).
  surface_error: { level: "error", numbers: ["status"] },
  // `oauth_error` is the peer's RFC 6749 code, reduced to that set (`SEC-05`).
  auth_failed: { level: "warn", fields: ["reason", "detail", "oauth_error"], bounded: true },
  // A signed-in person with none of the app's scopes asked for a page (`IDN-09` 9b).
  page_access_denied: { level: "info", fields: ["reason"], bounded: true },
  route_not_found: { level: "debug", fields: ["method"] },
  method_not_allowed: { level: "debug", fields: ["method", "route"] },
  // The display entry's fallbacks (`OBS-06`); the reason is `DISPLAY_ENTRY_FAILURE_REASONS`.
  display_entry_failed: { level: "warn", fields: ["reason"] },

  // The kernel verifier (`OBS-05b`).
  token_verification_failed: { level: "warn", fields: ["reason"], bounded: true },
  token_claims_invalid: { level: "warn", fields: ["reason"], bounded: true },
  key_set_fetch_failed: { level: "error" },

  // The pipeline.
  handler_error: { level: "warn" },
  resource_id_extractor_threw: { level: "warn" },
  /** One capability's own read failed: its name and the correlation id alone, never the error (`SEC-05`). */
  freeze_read_failed: { level: "warn" },
  /** The whole read failed, so every capability it would answer is unread: the correlation id alone, naming no one capability (`AUTHZ-08`). */
  freeze_whole_read_failed: { level: "warn" },
  freeze_state_stale: { level: "warn", fields: ["data_class"] },
  claims_degraded: { level: "warn", fields: ["data_class"] },
  audit_state_side_failed: { level: "warn", fields: SIDE },
  audit_state_side_invalid: { level: "warn", fields: SIDE },
  audit_state_digest_failed: { level: "warn", fields: SIDE },
  idempotency_release_failed: { level: "warn" },
  idempotent_replay: { level: "info" },
  idempotent_nested_key: { level: "info", fields: ["invoked_by", "request_id", "parent_key", "key"] },
  nested_invocation_refused: { level: "error", fields: ["callee", "reason"] },
  surface_not_offered: { level: "warn" },
  reserved_action_declared: { level: "error" },
  audit_annotation_refused: { level: "error", fields: ["member", "reason"] },
  outcome_unobserved: { level: "warn", fields: ["provider"] },
  search_write_missing: { level: "error" },
  notification_kind_undeclared: { level: "error", fields: ["kind"] },
  contact_kind_undeclared: { level: "error", fields: ["kind"] },
  unit_rollback_failed: { level: "error" },
  invocation_unwound_incompletely: { level: "error", numbers: ["rolled_back", "key_released"] },
  failure_audit_write_failed: { level: "error", fields: ["original_error", "recording_error"] },
  idempotent_replay_schema_violation: { level: "error", numbers: ["issue_count"] },
  output_schema_violation: { level: "error", numbers: ["issue_count"] },
  dispatch_without_effects_port: { level: "error" },
  effect_outcome_record_failed: { level: "error", fields: ["provider", "outcome"] },
  /** A send that threw neither a declared refusal nor indeterminate: the caller reads only `bad_gateway_upstream` (`OBS-06`). */
  effect_send_failed: { level: "error", fields: ["provider"] },
  /** `CAP-35`: a sent effect's result, `respond` or its answer failed step 7c; never the result itself (`SEC-05`). */
  effect_response_failed: { level: "error", fields: ["provider", "reason"], numbers: ["issue_count"] },
  respond_declared_without_effects_read: { level: "error" },
  /** `CAP-35`: a replay found an effect of the first run not `sent`, so it answers no success. */
  idempotent_replay_effect_unsent: { level: "warn", fields: ["provider", "outcome"] },
  /** `CAP-35`: a respond capability's stage found its provider and key held by another capability's or actor's intent; the run is refused `409`. */
  effect_intent_foreign: { level: "warn", fields: ["provider"] },
  effect_spend_without_cap: { level: "error", numbers: ["reports"] },
  effect_spend_record_failed: { level: "error", fields: ["currency", "amount"] },
  handler_spend_without_cap: { level: "error", numbers: ["reports"] },
  agent_admission_unavailable: { level: "warn", fields: ["reason"] },
  /** A replacement wider than a running mandated envelope ended it (`CAP-31b`). */
  agent_envelope_replaced_wider: { level: "warn", fields: ["envelope_id"] },
  /** A mandated act outside its entry's bounds, on a capability with no confirmation: refused, never run (`AUTHZ-15b`). */
  mandated_act_outside_bounds: { level: "warn" },
  /** The ledger's reserve for a mandated act failed; the act answers 503. */
  mandated_act_reserve_failed: { level: "warn" },
  /** A mandated act's settle or release failed; the kernel's recovery releases the reservation. */
  mandated_act_finish_failed: { level: "warn", fields: ["outcome"] },
  /** An own-account act staged an effect or a notification: refused `403 out_of_scope` (`SEC-21f`). */
  own_account_outward_refused: { level: "warn", fields: ["what"] },
  agent_model_budget_refused: { level: "warn" },
  model_spend_unavailable: { level: "warn" },
  /** The ledger's reserve failed; the round answers 503 (as-fsy.5). */
  model_spend_reserve_failed: { level: "warn" },
  /** A settle or release failed; the kernel's recovery releases the reservation. */
  model_spend_finish_failed: { level: "warn", fields: ["outcome"] },
  /** Reports in another currency, or with no amount, that settle nothing. */
  model_spend_unsettled_reports: { level: "warn", fields: ["currency"], numbers: ["reports"] },
  /** A round's reported spend passed its declared ceiling: the declaration under-states the model. */
  model_spend_over_ceiling: { level: "error", fields: ["currency"] },
  /**
   * A payout settled to a vendor total above what it reserved, amount plus fee
   * ceiling (`CAP-18c`): recorded as reported, its buckets refuse reserves
   * until back under their caps. The adapter's declared fee ceiling is wrong.
   * The kernel's ledger and the in-memory stand-in log it.
   */
  money_fee_over_ceiling: { level: "error", fields: ["reservation_id", "currency", "correlation_id"] },
  // The agent sandbox (`SEC-31a`): ids and codes only, never code, output or a secret.
  /** A handler called `ctx.sandbox` on a capability declaring no `sandbox_run`: refused, nothing ran. */
  agent_sandbox_undeclared: { level: "error" },
  /** A `sandbox_run` capability ran with no `AgentSandbox` port wired. */
  agent_sandbox_unwired: { level: "error" },
  /** The ledger's reserve for an agent sandbox run failed; the run answers 503. */
  agent_sandbox_reserve_failed: { level: "warn" },
  /** The adapter threw; the run's reservation is released. */
  agent_sandbox_run_failed: { level: "warn" },
  /** An agent sandbox run's settle or release failed; the kernel's recovery releases the reservation. */
  agent_sandbox_finish_failed: { level: "warn", fields: ["outcome"] },
  /** The adapter returned more than the output cap: it fails the sandbox kit, and the excess was cut. */
  agent_sandbox_output_over_cap: { level: "error" },
  effect_held: { level: "warn", fields: ["provider", "reason"] },
  // The held-effect drain (as-fsy.11): ids and codes only.
  held_effect_resolved: { level: "info", fields: ["held_id", "provider", "outcome"] },
  /** A send whose outcome went unobserved: its row is kept open for the reconciliation drain (`CONN-19`). */
  held_effect_kept_for_reconcile: { level: "warn", fields: ["held_id", "provider"] },
  /** `CAP-35`: a held effect sent through a port that reads no intent row, so with identifiers alone and no payload. */
  held_effect_sent_unread: { level: "warn", fields: ["held_id", "provider"] },
  /** `DATA-20`: a held effect whose intent row a reading port no longer has (erased or pruned), or has under another capability, abandoned unsent. */
  held_effect_intent_missing: { level: "warn", fields: ["held_id", "provider"] },
  held_effect_inbox_failed: { level: "warn", fields: ["held_id", "reason"] },
  held_effect_store_failed: { level: "warn", fields: ["held_id", "step"] },
  held_effect_drain_finished: {
    level: "info",
    numbers: ["claimed", "sent", "failed", "indeterminate", "abandoned", "still_held", "inbox_posted", "deferred"],
  },
  // After authority ends or a vendor goes quiet (`CONN-19`, `CAP-31c`): ids and codes only.
  /**
   * An indeterminate effect stayed unknown past its reconcile window: the
   * grantor has a `reconcile_unresolved` item and its reservation stays held.
   * Alert on it (`OBS-06`).
   */
  agent_reconcile_unresolved: { level: "error", fields: ["held_id", "capability", "provider", "agent_sub", "reservation_id"] },
  /** `CAP-35`: a kept intent of a capability declaring `respond` still unknown past its window; a same-key replay stays `indeterminate`. */
  effect_reconcile_unresolved: { level: "error", fields: ["provider"] },
  reconciliation_drain_finished: { level: "info", numbers: ["claimed", "sent", "failed", "unknown", "unresolved", "unrecorded", "deferred"] },
  /** A mitigation act ran on its target under its mitigation envelope. */
  agent_mitigation_ran: { level: "info", fields: ["reservation_id", "capability", "agent_sub"] },
  /** The target's version moved, or no step runs the act: nothing was overwritten and the sponsor has a handoff. */
  agent_mitigation_handed_off: { level: "warn", fields: ["reservation_id", "capability", "agent_sub", "reason"] },
  mitigation_drain_finished: { level: "info", numbers: ["mandates", "open", "ran", "handed_off", "closed", "retry", "deferred"] },
  /** A run read its most pages and left due mitigations to the next: a backlog the drain is not clearing. */
  mitigation_drain_truncated: { level: "warn", fields: ["pages", "total_items"] },
  /** A mitigation act threw; the mitigation stays open for the next run. */
  agent_mitigation_step_failed: { level: "warn", fields: ["reservation_id", "capability", "agent_sub", "error_name"] },
  // The money store (`CAP-34d`): ids and amounts only, never a card, account or instrument reference.
  /** The vendor reported a collected amount other than the collection's: recorded as reported, for a person to compare. */
  payment_amount_mismatch: { level: "error", fields: ["payment_id", "collection_id"] },
  /** The vendor's refunded total passed the refund rows: the difference is recorded as a `vendor` refund. */
  vendor_refund_unrecorded: { level: "error", fields: ["payment_id", "refund_id"] },
  // The money outcome drain (`CONN-22d`, `CAP-34d`): ids, kinds and states only.
  /** The vendor reports a chargeback: the payment is recorded disputed and refuses every refund. Alert on it (`OBS-11`). */
  payment_disputed: { level: "error", fields: ["payment_id"] },
  /** A movement's outcome is still unknown past its rail's window: the grantor has a `payment_outcome_overdue` item. Alert on it (`OBS-11`). */
  payment_outcome_overdue: { level: "error", fields: ["kind", "row_id", "reservation_id"] },
  /** A movement's outcome is final: its row and its reservation record it. */
  payment_outcome_recorded: { level: "info", fields: ["kind", "row_id", "state"] },
  /** A known outcome the store or ledger could not record: polled again on the next pass. */
  payment_outcome_unrecorded: { level: "warn", fields: ["kind", "row_id", "step"] },
  money_outcome_drain_finished: {
    level: "info",
    numbers: ["claimed", "succeeded", "failed", "pending", "overdue", "recorded", "unrecorded", "deferred"],
  },
  /**
   * A mitigation refund was not run (`CAP-34e`): the purchase was delivered
   * or paid, its payment changed or is disputed, or the agent is paused; the
   * grantor has a handoff. Alert on it (`OBS-11`).
   */
  refund_mitigation_handed_off: { level: "warn", fields: ["reservation_id", "capability", "agent_sub", "reason"] },
  /**
   * A dispatch to `payments` from a capability that declares no
   * `money_movement`, under another key or target than its own, with no money
   * checks wired, or whose policy books another direction: refused, the unit
   * rolled back (`CAP-34`).
   */
  money_effect_undeclared: { level: "error", fields: ["provider", "reason"] },
  /** A payout's payee no longer matches its mandate's snapshot or its payout row, or its currency differs: failed for good, and the task hands off (`SEC-34a`). */
  payout_held_payee_mismatch: { level: "warn", fields: ["provider", "operation_id", "reason"] },
  handler_spend_record_failed: { level: "error", fields: ["currency", "amount"] },
  visibility_declared_without_relation_store: { level: "error" },
  visibility_declared_without_visibility_session: { level: "error" },
  visibility_declared_without_unit: { level: "error" },
  idempotency_declared_without_store: { level: "error" },
  write_without_domain_handle: { level: "error" },
  write_without_audit_outbox: { level: "error" },
  read_only_handle_for_write: { level: "error" },
  searchable_write_without_unit_handle: { level: "error" },
  notifying_capability_without_unit_handle: { level: "error" },
  contact_staging_capability_without_unit_handle: { level: "error" },
  unit_handle_shared: { level: "error" },
  /** An agent task's act on a target record, and the app wires no agent leases (`CAP-32`). */
  agent_leases_unwired: { level: "error" },
  /** A learning write with lineage, and the app wires no lineage store (`DATA-25`). */
  lineage_store_unwired: { level: "error" },
  /** A learning write with lineage, and the app's registry holds no agent definition (`DATA-25`). */
  lineage_without_agent_definitions: { level: "error" },
  /** A learning write refused for its lineage (`DATA-25`): the code alone, never a source id. */
  learning_refused: { level: "warn", fields: ["code"] },
  /** An erasure path a derived erasure reaches that named no erased record, by its input or `ctx.markErased` (`DATA-20a`); it rolled back. */
  derived_erasure_without_records: { level: "error" },
  /** A derived erasure that failed (`DATA-20a`): the source's erasure rolled back with it, and a person retries it. */
  derived_erasure_failed: { level: "error", fields: ["domain"] },

  // Connectors (`OBS-05f`).
  connector_call_failed: { level: "warn", fields: ["provider", "operation"], numbers: ["status", "attempt", "will_retry", "retry_after_seconds"] },

  // Outbound calls (`ARCH-21b`, `OBS-05k`): the method and a fixed target name, never a URL or a header.
  outbound_call_failed: {
    level: "warn",
    fields: ["method", "target", "reason"],
    numbers: ["status", "attempt", "will_retry", "retry_after_seconds", "duration_ms", "bytes", "limit_bytes"],
  },
  outbound_call_finished: { level: "debug", fields: ["method", "target"], numbers: ["status", "attempt", "duration_ms"] },

  // Jobs (`OBS-05g`).
  job_started: { level: "info", fields: ["job"], numbers: ["steps"] },
  job_finished: { level: "info", fields: ["job"], numbers: JOB_RUN },
  job_failed: { level: "error", fields: ["job"], numbers: [...JOB_RUN, "status"] },
  job_deferred: { level: "warn", fields: ["job"], numbers: [...JOB_RUN, "status", "retry_after_seconds"] },
  job_step_finished: { level: "info", fields: ["job", "step"], numbers: ["duration_ms"] },
  job_step_failed: { level: "error", fields: ["job", "step"], numbers: ["duration_ms"] },
  job_step_deferred: { level: "warn", fields: ["job", "step"], numbers: ["duration_ms", "retry_after_seconds"] },
  job_step_skipped: { level: "warn", fields: ["job", "step"] },

  // Audit delivery (`OBS-05h`). One line per drain run, across its batches: `delivered` and `quarantined`
  // count the run's rows, `pending` the rows its batches read, and `oldest_lag_seconds` is the age of the
  // oldest row still waiting when the run ended (on a failure, the row it stopped at).
  audit_outbox_drained: {
    level: "info",
    numbers: ["delivered", "quarantined", "pending", "oldest_lag_seconds", "quarantine_backlog", "quarantine_oldest_seconds"],
  },
  audit_outbox_drain_failed: { level: "error", numbers: ["delivered", "quarantined", "pending", "oldest_lag_seconds"] },
  audit_outbox_quarantined: { level: "error", fields: ["action", "audit_id", "staged_at"], numbers: ["status"] },
  // A refused input (`ERR-04`): the schema's paths of the refused fields, never a value.
  input_refused: { level: "info", fields: ["refused_paths"], numbers: ["issue_count"] },
  // The operator's settle step (`AUD-10`): one line per row the kernel recorded and the outbox marked.
  audit_outbox_settled: { level: "info", fields: ["action", "audit_id", "staged_at", "settle_correlation_id"], numbers: ["status"] },
  // A settle run that stopped at a row the kernel did not record, or that was released before the mark.
  audit_outbox_settle_stopped: { level: "warn", fields: ["audit_id", "reason"], numbers: ["status"] },
  // The spend feed (`CAP-18`): a run stopped by the path, its totals left for the next run; a `403` names the scope the token lacked.
  spend_feed_stopped: { level: "error", fields: ["reason", "missing_scope"], numbers: ["status"] },
  // A run that failed on the ledger itself; the audit drain and the app's capping stand.
  spend_feed_failed: { level: "error" },
  // A day's report the kernel refused for its content; it is sent again once its amount moves.
  spend_report_refused: { level: "error", fields: ["window_day"], numbers: ["status"] },
  // An enrolled app's policy read or receipt that did not land; the next run retries it. A `403` names the scope the token lacked.
  spend_policy_sync_stopped: { level: "error", fields: ["reason", "missing_scope"], numbers: ["status"] },
  // The kernel recorded the app's receipt for the revision it now enforces.
  spend_policy_confirmed: { level: "info", numbers: ["revision"] },

  // `bindPerson` left a caller's person unbound (`IDN-12`): the reason alone, never an address or the lookup's error.
  person_lookup_failed: { level: "warn", fields: ["reason"] },
  // Notification delivery (`NTF-10`, `OBS-11`): ids and codes only, never an address, a subject line or a body.
  notification_sent: { level: "info", fields: NOTIFICATION },
  notification_suppressed: { level: "info", fields: NOTIFICATION },
  notification_deferred: { level: "info", fields: NOTIFICATION },
  notification_expired: { level: "warn", fields: NOTIFICATION },
  notification_undeliverable: { level: "warn", fields: NOTIFICATION },
  notification_indeterminate: { level: "warn", fields: NOTIFICATION },
  notification_send_retried: { level: "warn", fields: NOTIFICATION, numbers: ["attempt_count", "retry_in_seconds", "status"] },
  notification_quarantined: { level: "error", fields: NOTIFICATION },
  notification_failed: { level: "error", fields: NOTIFICATION },
  /** `NTF-08b`: an agent-staged row whose dispatch check failed; `reason` is the hold's. */
  notification_held: { level: "warn", fields: NOTIFICATION },
  notification_held_inbox_failed: { level: "warn", fields: NOTIFICATION },
  notification_drain_finished: {
    level: "info",
    numbers: [...NOTIFICATION_COUNTS, "oldest_owed_seconds", "quarantine_backlog", "undeliverable_backlog"],
  },
  notification_drain_failed: { level: "error", numbers: NOTIFICATION_COUNTS },

  // Contact messages (`CNT-06c`, `CNT-02`): ids and codes only, never an address or a body (`CNT-01`, `OBS-09`).
  contact_message_sent: { level: "info", fields: CONTACT_MESSAGE },
  contact_message_waiting: { level: "info", fields: CONTACT_MESSAGE },
  contact_message_retry: { level: "warn", fields: CONTACT_MESSAGE },
  contact_message_indeterminate: { level: "warn", fields: CONTACT_MESSAGE },
  contact_message_held: { level: "warn", fields: CONTACT_MESSAGE },
  contact_message_suppressed: { level: "warn", fields: CONTACT_MESSAGE },
  contact_message_expired: { level: "warn", fields: CONTACT_MESSAGE },
  contact_message_failed: { level: "error", fields: CONTACT_MESSAGE },
  contact_message_quarantined: { level: "error", fields: CONTACT_MESSAGE },
  contact_message_delivered: { level: "info", fields: CONTACT_MESSAGE },
  contact_message_undelivered: { level: "warn", fields: CONTACT_MESSAGE },
  contact_message_unconfirmed: { level: "warn", fields: CONTACT_MESSAGE },
  contact_template_fallback: { level: "warn", fields: [...CONTACT_MESSAGE, "locale"] },
  /** The contact dispatch drain (`CNT-06c`): a missed delivery's inbox post failed, a store write after a send failed, and a run's counts. */
  contact_message_inbox_failed: { level: "warn", fields: ["contact_message_id", "reason"] },
  contact_drain_store_failed: { level: "error", fields: ["contact_message_id", "step"] },
  contact_drain_finished: {
    level: "info",
    numbers: [
      "expired", "due", "sent", "waiting", "taken", "indeterminate", "failed", "quarantined", "suppressed", "held", "reconciled", "deferred", "unconfirmed", "inbox_posted", "pruned",
    ],
  },
  /** `CNT-06a`: a receipt for a message no row holds, an erased or pruned one among them. */
  contact_receipt_unmatched: { level: "info", fields: ["provider", "status"] },

  // The verified webhook (`CONN-20`, `CNT-05`, `CNT-08`): the provider, ids and codes, never a body, a sender or a source address.
  webhook_refused: { level: "warn", fields: ["provider", "reason"], bounded: true },
  webhook_throttled: { level: "warn", fields: ["provider", "reason"], bounded: true },
  webhook_failed: { level: "error", fields: ["provider"], numbers: ["status"] },
  inbound_duplicate: { level: "info", fields: ["provider", "kind"] },
  inbound_message_recorded: { level: "info", fields: ["provider", "contact_id", "channel", "outcome"] },
  inbound_unmatched: { level: "info", fields: ["provider", "kind", "channel", "contact_id", "reason"] },
  contact_opted_out_inbound: { level: "info", fields: ["provider", "contact_id", "channel"] },

  // Stored files (`DATA-23`): a ready file whose object vanished. The id only, never a key or filename (`OBS-09`).
  stored_file_missing: { level: "error", fields: ["file_id"] },

  // File intake (`SEC-29`, `MCP-33`): the file reference and kind, never the ticket, a link or a file name (`OBS-09`).
  file_intake_received: { level: "info", fields: ["file_ref", "kind", "source"] },
  // A direct ticket's route answer, `307` to the object store; never its URL.
  file_intake_redirected: { level: "info", fields: ["file_ref", "kind"] },
  // An anonymous caller repeats it (`OBS-08`); `reason`: unknown, used, expired, size, hash, type, host_origin, host_redirect, host_status, host_unreachable, direct_size, direct_type, direct_encoding.
  file_intake_refused: { level: "warn", fields: ["reason", "file_ref"], bounded: true },

  // A full pool refused a caller with 503 (`ARCH-21d`): a degraded path, expected in small numbers; no alert keys on it.
  pool_exhausted: { level: "warn" },

  // Process (`OBS-05c`, `OBS-05d`, `OBS-05e`).
  boot_failed: { level: "error" },
  migrate_failed: { level: "error" },
  process_crash: { level: "error", fields: ["origin"] },
  process_exit: { level: "info", fields: ["signal"], numbers: ["code"] },

  // The logger itself (`OBS-08`).
  log_lines_suppressed: { level: "warn", fields: ["suppressed_event", "reason"] },
} as const satisfies LogEventCatalog;

export type PlatformEvent = keyof typeof PLATFORM_EVENTS;

/**
 * Reusing a platform name is refused: its level and fields would silently
 * change. So is a name an entry lists as both a string and a number, or a
 * common field listed as a number: either would let a string through under it.
 */
export function mergeLogEvents(app: LogEventCatalog = {}): LogEventCatalog {
  for (const [name, spec] of Object.entries(app)) {
    if (Object.hasOwn(PLATFORM_EVENTS, name)) {
      throw new Error(`Log event "${name}" is a platform event; name the app's own event differently (OBS-02).`);
    }
    const strings = new Set<string>([...(spec.fields ?? []), ...COMMON_LOG_FIELDS]);
    const both = (spec.numbers ?? []).filter((field) => strings.has(field));
    if (both.length > 0) {
      throw new Error(`Log event "${name}" lists ${both.join(", ")} as a number and as a string field; list each name once (OBS-09b).`);
    }
  }
  return { ...PLATFORM_EVENTS, ...app };
}

/**
 * The fields a catalogued event writes (`OBS-09a`): every non-string, every
 * common field and every string its entry's `fields` permits; any other
 * string, one under a `numbers` name included, is dropped and named in
 * `dropped_fields`. The in-memory loggers apply it so a test sees the line
 * production writes.
 */
export function permittedLogFields(
  spec: LogEventSpec,
  fields: Readonly<Record<string, string | number | boolean>>,
): Record<string, string | number | boolean> {
  const allowed = new Set(spec.fields ?? []);
  const numbers = new Set(spec.numbers ?? []);
  const out: Record<string, string | number | boolean> = {};
  const dropped: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value !== "string" || (!numbers.has(key) && (COMMON.has(key) || allowed.has(key)))) out[key] = value;
    else dropped.push(key);
  }
  return dropped.length === 0 ? out : { ...out, dropped_fields: dropped.sort().join(",") };
}

const COMMON: ReadonlySet<string> = new Set(COMMON_LOG_FIELDS);
