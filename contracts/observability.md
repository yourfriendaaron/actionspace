# Observability contract

> Tier 1 contract · Status: draft
> Governs: logging, a log event, an alert, or a catch that falls back instead
> of rethrowing

What a line must never carry is `SEC-05`, `JWT-08` and `CAP-16`, which win.
Rationale: `guides/security.md` "Rationale: observability.md".

```json
{"correlation_id":"cor_01HQX9K3M2N4P5R6S7T8V9W0X1","surface":"rest","reason":"expired",
 "ts":"2026-10-01T08:14:03.512Z","app":"crm","event":"auth_failed","level":"warn",
 "build":"3f9c2a1b7d04.lock01.reg01"}
```

## Hard rules

1. `OBS-01` · **Log through the one `Logger` port**, built by runtime-pg's
   `createLogger`: one JSON line per event on stdout. No `console.*` and no
   raw `process.stdout`/`process.stderr` write in app code, except a CLI's
   declared report output (results and help, never log lines). Lint:
   `no-raw-console`.
2. `OBS-02` · [advice] **Every event name is in a closed catalog.** Platform events are
   `PLATFORM_EVENTS` in `@yourfriendaaron/capability`; app events are the app's
   `src/log-events.ts`, each with its level and permitted string fields, merged
   by `mergeLogEvents`. An app event never reuses a platform name. An
   uncatalogued name is a defect: the logger writes it at `warn` with
   `uncatalogued: true`, and the app's catalog test refuses it
   (`templates/log-events.test.ts`).
3. `OBS-03` · [advice] **Every line carries `ts`, `app`, `event`, `level` and `build`,**
   stamped by the logger after the caller's fields, never by the caller. A
   request-scoped line carries `correlation_id` (`AUD-07`, `ctx.correlation_id`
   in a handler and in a post-commit effect's `send`); a job line carries `run_id`; a line written inside a
   capability carries `capability`. A principal appears only in the fields
   `sub`, `act_sub` and `jti`, holding what `JWT-08` allows.
4. `OBS-04` · **The catalog fixes each event's level; the caller never picks
   one.** `error` needs a human. `warn` is a refusal or degraded path expected
   in small numbers. `info` is lifecycle. `debug` is off in production.
5. `OBS-05` · **Must log:**
   - **5a.** [advice] every response at or above 500 on every surface, as `surface_error`
     with `errorLogFields`;
   - **5b.** every authentication failure (token verification, session open or
     refresh, sign-in callback, code exchange, key-set fetch) with a fixed
     `reason` from `AUTH_FAILURE_REASONS`, never token, claim, code, state or
     verifier content. The surfaces log `auth_failed` from `InvalidToken.reason`,
     which never enters the envelope (`JWT-07`). A sign-in refusal adds a
     `detail` from its reason's closed set, naming the check that refused;
   - **5c.** [advice] a boot, configuration or migration failure, redacted, before exit
     (`runMain`: `boot_failed`, `migrate_failed`);
   - **5d.** [advice] an uncaught exception or unhandled rejection, observed without
     changing crash behaviour (`process_crash`);
   - **5e.** [advice] process exit, with its code or signal (`process_exit`);
   - **5f.** every failed connector call, as `connector_call_failed` with
     `provider`, `operation`, `status`, `attempt`, `will_retry`, and
     `retry_after_seconds` when the provider sent one. A model client's
     failed call has no platform event: it is the capability's
     `handler_error`, or its catch's event (`OBS-06`);
   - **5g.** [advice] a background job's start, finish (counts, `duration_ms`) and
     failure, per step (`runJob`, `runSteps`). Any failure ends in
     `job_failed`, and a skipped step logs `job_step_skipped`. A refusal by
     the job's own per-principal limit (`ARCH-22c`) is not a failure: it logs
     `job_deferred` (`job_step_deferred` for a step) with
     `retry_after_seconds`. A refusal by a shared or
     upstream quota, or by the batch bound, is `job_failed`;
   - **5h.** an audit outbox drain failure, as `audit_outbox_drain_failed`, apart
     from `audit_outbox_drained`, and each quarantined row, as
     `audit_outbox_quarantined`;
   - **5i.** each invocation whose handler marked an outcome unobserved
     (`AUD-08a`), as `outcome_unobserved` with `provider`, and each refused
     `ctx.auditExtra` or `ctx.markIndeterminate`, as `audit_annotation_refused`
     with `member` and a fixed `reason`, never the key or the value;
   - **5j.** each model call an agent turn sends, answered or not, as
     `model_call_timed` with `turn_id`, `round`, `duration_ms`, `ttft_ms`
     (the first streamed delta of any block; absent unstreamed), and
     `input_units`, `output_units`, `cache_read_input_units` and
     `cache_creation_input_units` from the provider's reported usage; and the
     turn's context assembly before its first call, as
     `agent_context_assembled` with `turn_id` and `duration_ms`, and where
     the turn reads a context index (`MCP-30`), `index_outcome` (`included`,
     `not_offered`, `refused`, `failed`, `slow` or `incomplete`) and
     `index_rows`. Token counts
     are `*_units`, since the logger drops a key matching `SENSITIVE_KEY`.
     Numbers, ids and fixed codes only (`OBS-09`);
   - **5k.** each failed outbound call attempt, as `ARCH-21b` names it.
6. `OBS-06` · **A catch that returns a fallback instead of rethrowing logs a
   catalogued event first** (`ERR-11`), unless it answers through a named
   refusal helper or is a bound-less `catch` around a decode or parse that
   returns a sentinel. Any other expected fallback carries a lint disable
   whose comment says so. Lint: `require-log-in-fallback-catch`.
7. `OBS-07` · [advice] **A log write never changes the outcome.** The logger never
   throws in production: a throwing writer is counted and the count rides the
   next written line as `log_write_failures`. `strict` mode, which throws on an
   uncatalogued event or field, is for tests and local runs only.
8. `OBS-08` · [advice] **Repeated unauthenticated failures are bounded.** A `bounded`
   event writes the first N lines per `reason` per window, then one
   `log_lines_suppressed` with `count` and `window_seconds`. Audit rows are
   never sampled (`AUD-03`).
9. `OBS-09` · **Fields are identifiers, fixed codes and counts.** Never an
   email, a subject line, mail text, a prompt, model output, SQL, a header, a
   body, or a `confidential`-class value (`CAP-16`, `SEC-05`).

   **9a.** A string field is
   permitted per event in the catalog; the logger drops any other and names it
   in `dropped_fields`.

   **9b.** Every field a log call sends is in its event's catalog entry
   (`templates/log-events.test.ts`).
10. `OBS-10` · **Each must-log path has a test that drives the failure,**
    asserts the event with `captureLogger` from `@yourfriendaaron/capability/testing`,
    and asserts that no canary secret reached any line.
11. `OBS-11` · **Every deployed app alerts** on error-level line rate,
    authentication failure rate, job execution failure, stopped success,
    audit drain lag and
    new audit quarantines and, as its own alert, the audit quarantine backlog
    and age (`AUD-10`), and, where it stages
    notifications, notification drain lag and its quarantine and
    undeliverable backlogs (`NTF-10` names the events), and, where it serves
    the device-authorization grant, enrollment-code refusals above the route's
    rate (`JWT-16`), each routed to a named
    human and recorded in
    the platform adapters' "Logs and traces" row
    (`guides/platform-adapters.md` "Hosting platform"). **Stopped success**
    fires for each scheduled job and must-succeed journey whose successes
    stop inside a window in which it ran, sized to its cadence; a job's
    success event is `job_finished`, emitted only for a run that succeeded.
    A request carrying no credential is not an authentication failure.
    **Each alert ships with a recorded firing and a recorded quiet window**
    over healthy runs. The events each alert keys on, its triage read and
    the control's `[adopter-built]` status: `guides/security.md` "Alerting".
