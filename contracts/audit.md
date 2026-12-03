# Audit contract

> Tier 1 contract · Status: stable
> Governs: the audit envelope, attribution, `correlation_id` threading, the
> outbox, or retention

Rationale and worked rows: `guides/audit.md`.

## Stages

A rule binds from its stage's activation; never describe a later stage as
running before it is.

| Stage | Rules | Activation |
| ----- | ----- | ---------- |
| 1. Append-only | `AUD-01`–`AUD-12`, `AUD-16`, `AUD-17` | Day one: no update or delete path; the runtime role has no `UPDATE` or `DELETE` on the audit table. |
| 2. Hash chain | `AUD-13` | Before the kernel's first production deploy, from a genesis row; earlier rows stay outside. It gates that deploy, not development. |
| 3. Anchor, verification, pruning | `AUD-14`, `AUD-15a` | When the threat model or compliance calls for it, recorded in the security addendum (`guides/security.md` "Per-app addenda"). |

`packages/capability` ships stage 1's app side; `packages/conformance` the
stage-2 row and stage-3 anchor schemas.

## Stage 1: every adopter

1. `AUD-01` · **One audit log: the kernel's.** No per-app audit tables.
   Delivery is at least once: a row is marked delivered only after the kernel
   accepted it, and the kernel's write is idempotent on `id`.

   **1a.** Apps post through the shared client, wired only in the composition
   root and drain job. The outbox (`AUD-10`) is a delivery buffer, read
   for nothing else (`AUD-11`, `AUD-12`).
2. `AUD-02` · **Append-only.** No update, delete or patch path on the audit
   API, behind any flag. A correction is a new `audit.correct` entry naming
   the one it corrects. The audit log is retained two years; any other window
   is a departure. Nothing prunes until stage 3 activates; from then the only
   deletion is `AUD-15a`'s.

   `AUD-02a` · The audit table grants `SELECT` and `INSERT` alone, and
   `DELETE` to one pruning role (`AUD-15a`).
3. `AUD-03` · **Write on every state-changing action: success, denial, and
   error alike.**

   **3a. The audit boundary.** A row is written for every outcome from a
   verified principal on a resolved capability: authorization onward
   (`capability.md` "The pipeline", steps 2–8), including every malformed
   idempotency key at step 4a, of any type and on any surface. A refusal before
   that has no capability or no verified principal to attribute, so it writes
   no row; its response still carries the correlation id (`AUD-07`). These are
   `401` (step 1) and the transport refusals: `404` unknown route, `405`,
   `413`, `415`, an unknown MCP tool (`MCP-22`), and the `AUD-06d` refusals
   of an app's operator context and of its `kernel.` action.

   **3b. A composed run writes one row per invocation and none for the run.**
   Each capability in it, the composing one and those reached through
   `ctx.invoke`, audits as its own descriptor declares; every row carries the
   run's `correlation_id`. A job that runs several capabilities is the same.
4. `AUD-04` · **Write on every sensitive read**: `data_class` `confidential` or
   `restricted`.
5. `AUD-05` · **Skip high-frequency non-sensitive reads** with
   `audit: "none"`; they go to logs and traces. Reads only (`CAP-09`).
6. `AUD-06` · **Required fields:** `id`, `ts` (RFC 3339 UTC), `app`,
   `build_stamp`, `action` (`<domain>.<verb_noun>`), `result` (`success` |
   `denied` | `error` | `indeterminate`), `surface`, `principal`
   (`{ sub, type, jti }`, **acting**), `acting_for` (`{ sub, type }`,
   **effective**), `resource` (`{ type, id? }`), `request`
   (`{ id, correlation_id, ip?, user_agent? }`; `ip` at most 45 characters,
   `user_agent` at most 256, which the pipeline fits for every surface
   before staging: `boundAuditRequestMeta`). Optional: `before`, `after`
   (`AUD-16`), `external` (`AUD-08`), `reason` (caller-supplied, bounded),
   `extra` (`AUD-06e`). An envelope never carries `seq`,
   `prev_hash` or `hash`; the client and the kernel refuse them (`AUD-13`).
   `app` is the deployment unit, the action prefix the domain (`ARCH-02`).
   `resource.type` is `<domain>.<resource>` (`CAP-27`); `resource.id` is
   required on denials and errors too, wherever the capability declares its
   source (`CAP-26`), and is at most 256 characters. A longer id is recorded
   as `hashed:sha256:` and the SHA-256 hex of the whole id, never cut, so the
   marker names its provenance and two long ids never share one prefix
   (`fitAuditResourceId`, before staging).

   **6a.** `principal.sub` is the kernel subject, `principal.jti` the real token
   id. **No synthesized placeholders**; the only exception is `AUD-06d`.

   **6b.** `surface` (`CAP-15`) comes from the adapter's invocation; no handler
   sets or sees it (`CAP-03`).

   **6c.** [advice] `build_stamp` is `revision.lock.registry`: at least 7 hex characters
   of the commit, and the first 12 hex of a SHA-256 over the lockfile and over
   the registry snapshot (`CAP-14`), built by `buildStamp()` from
   `@yourfriendaaron/capability`. A registry digest mismatch fails readiness.

   **6d.** `principal.jti` is `null` only where no kernel token exists: a
   **refusal** before minting (`idp:`-prefixed subjects); a **first-role
   grant** (the subject its upsert minted); a **bootstrap capability** via
   `./operator` (`operator:cold-start`, `operator:dev-boot`); a **maintenance
   job** under an operator database credential (`operator:audit-ops`); a
   **deploy reconcile** applying a committed machine grant as the migration
   owner (`operator:reconcile`); a **kernel protocol act** the
   kernel records itself: consent submission, `renew_consent` and
   revocation.

   The kernel's write validator accepts a `null` `principal.jti` in two cases
   only. The refusal, the first-role grant and the protocol acts run outside
   the pipeline and are enumerated as reserved **actions**. The bootstrap capability, the
   maintenance job and the deploy reconcile are on a separate allowlist of **exact subject-and-action
   pairs**, the adopting kernel's, matched on the row's `principal.sub` and
   `action` together: never a prefix rule over the action (`operator.*`), and
   never an entry for an action name alone, the role-grant action included. A
   pair also requires `app: kernel`, a `service` principal, and
   `acting_for.sub` = `principal.sub`. Every forwarding surface refuses the
   `operator:` namespace and the reserved action namespace; only an in-process
   emitter writes these rows. In an app that is not the kernel, the pipeline
   refuses a tokenless context and an `operator:` subject, with or without a
   token, on every surface, `cli` and `job` included: `invalid_token`
   (`operator_namespace`), before the handler runs and with no row, since the
   validator admits none of that app's rows. Such an app also refuses a
   capability whose audit action is in the `kernel.` namespace, declared or
   derived from a `kernel.` resource type: its invoker refuses to build over
   a registry holding one, and an invocation of one is `internal_error`
   (`reserved_action_declared`) before the handler runs and with no row,
   since the kernel's ingest refuses that action from any app.

   **6e.** `extra` is the handler's account of its own call: the act, how many
   items it listed, how many it moved. The handler adds it through
   `ctx.auditExtra(key, value)` (`capability.md` "The pipeline", step 5), to
   its invocation's one row whatever that row's `result`, and never through
   its output. A key is `<domain>.<key>` under the capability's own domain
   (`CAP-27`), lower snake case, at most 64 characters after the dot; a row
   holds at most 16. A value is a count, a member of a closed set, or an id
   the app generated: a finite number, a boolean, `null`, or a string of at
   most 128 characters matching `^[A-Za-z0-9][A-Za-z0-9._:/-]*$` and not
   opening `redacted:`. Never record content (`AUD-16`), and never ingested
   external text or model output (`SEC-08`). A capability that stages
   notifications records their kinds and count here (`NTF-10`). One row
   holds two other values: the deploy reconcile's grant row (`AUD-06d`)
   records the principal's old and new lists as `kernel.scopes_before` and
   `kernel.scopes_after`, each scope names (`jwt-claims.md` "Scope naming")
   joined by single spaces, at most 64 names and 4096 characters.

   **6f.** A cloud agent's rows (`IDN-13`) name the cloud agent as
   `principal`, and as `acting_for` the requester on request, the grantor
   when mandated, and the cloud agent itself in own account (`AUTHZ-15`).
   Once it is admitted (`CAP-30a`), the pipeline adds `authority_mode`,
   `authority_id` (`IDN-14`) and `envelope_id` to each row's `extra`,
   outside the handler's keys and their domain prefix.
7. `AUD-07` · **`correlation_id` threads everything:** the row, the error
   envelope, and every log line of the request, across apps.
8. `AUD-08` · **Result-conditional fields.**
   - `denied` requires `denied_reason`: `missing_scope`, `out_of_scope`,
     `business_rule`, `rate_limited`, `frozen`, `freeze_unreadable`,
     `claims_degraded`, `other`. `AUTHZ-08`'s two `503` refusals are
     `freeze_unreadable` and `claims_degraded`, never `frozen` or `other`.
   - `error` requires `error_code`, equal to the `code` returned.
   - `indeterminate` requires `error_code`, always `indeterminate`
     (`ERR-03a`), and `external` (`{ provider, idempotency_key }`: the key
     sent). `ERR-12` governs the retry.

   **8a.** A handler that returns marks what it did not observe with
   `ctx.markIndeterminate(external)`, and its row is the one above on a call
   that answers `2xx`: the unit commits and the caller receives the output,
   which names what was not confirmed, so the caller can tell. The mark is for
   a call `DATA-14` allows inside the unit; an irreversible one goes through
   `ctx.dispatch`. `provider` is a lower-case name; `idempotency_key` is the
   key as sent, in `API-13`'s grammar for a key, and one that completes a
   secret shape with the rest of the row is recorded as `AUD-09` records one.
   The mark is one-way and the
   first `external` stands. A marked invocation that then fails before its
   unit commits, for any reason, answers `indeterminate` naming that
   `external`, never another code. Each one logs `outcome_unobserved`. The
   idempotency store keeps the mark with the response, so a replay
   (`API-13`) writes the row again. Each invocation's row speaks for its own
   call (`AUD-03` 3b): a callee's mark leaves its caller's row as the
   caller's handler made it, and the caller learns of it from the callee's
   output.
9. `AUD-09` · **Redaction is non-negotiable.** Never tokens, passwords, keys,
   or signing secrets; never declare a secret-bearing field in `audit_state`.
   Personal data only as far as the action's resource already holds it; never
   a notification's address, subject line or body (`NTF-10`). The
   kernel length-caps free-form fields and refuses obviously leaky content:
   a string matching the closed shape set `AUDIT_SECRET_SHAPES`, the one
   definition the package exports and the kernel's validator uses. Two
   envelope values are the caller's text, `request.user_agent` and
   `resource.id`, and two are a handler's, an `extra` value (`AUD-06e`) and
   an `external`, marked or thrown (`AUD-08`); the surface and the pipeline record one that
   matches a shape as `redacted:<shape>`, never as the value or its hash, so
   the row is staged in a form the kernel accepts (`AUD-10`).
10. `AUD-10` · **The audit row commits with the business write**: staged in the
    app's outbox inside the handler's transaction, delivered by a
    scheduled drain (`ARCH-21`). A lost row is a contract violation. Without
    an outbox a read's row posts after the work and fails loudly; the runtime
    refuses a `write` or `destructive` capability with no outbox. The drain
    delivers in staging order and stops at the first failure about the path
    (network, `401`/`403`, `404`, `409`, `429`, `5xx`). **A row the kernel
    refuses for its own content** (`400`, `413`, `422`:
    `AuditEnvelopeRefused`) can never deliver, so the drain quarantines it in
    place and delivers the rows behind it: the row is kept, never edited,
    deleted or marked delivered, and leaves quarantine only through an
    operator re-drive, after the cause is fixed. Each quarantine logs
    `audit_outbox_quarantined` at error level and counts on the row; a
    re-driven row lands with its own `ts` after rows that happened after it.
    The kernel's refusal names the refused field's path in its 422 issues
    and on its `input_refused` line, never the field's value.
    **A row the kernel can never accept** leaves the backlog only through an
    operator **settle**: the kernel records the settlement in its own log
    first, one row under the app's service principal's token
    (`kernel:audit.settle`, recorded under its own app binding) naming the
    row's id, app, action, correlation id, staging time, refusal status and
    the operator's reference, each field the refused envelope cannot fill as
    `null`; then the app marks the row settled with that reference and the
    kernel row's correlation id. The call is keyed on a digest of the
    settlement it asks for (`API-13`), so a retry, or a re-run after a crash
    between the two steps, gets the first record back, and a re-run after
    the refusal status or the reference changed is a new record, never a key
    conflict. A row with no readable refusal status is left in quarantine
    with no call and reported (`status_unreadable`). A settled row stays in the outbox,
    quarantined and undelivered, and leaves the quarantine backlog and the
    re-drive. A settled row without its kernel record is a contract
    violation.
    Every run reports its oldest queued row's age, and every successful run
    the rows it quarantined and, apart from them, the quarantine backlog of
    unsettled rows and its oldest row's age (`OBS-11`). The drain's
    emitter builds each body through `auditIngestRequestSchema`, the schema
    the kernel's ingest route parses with, so a row that schema refuses is
    quarantined unsent.
11. `AUD-11` · [advice] **Never query the audit log to make a business decision**; add
    the missing column.
12. `AUD-12` · **Query the audit log only through the kernel console.** No app
    builds its own audit view.

16. `AUD-16` · **`before` and `after` carry no record content.** Each side is
    a digest of changed field names, a hash of each value (SHA-256, lowercase
    hex, over the deduplication stage's canonical serialization, `API-13`),
    and the resource version, built by the pipeline from `audit_state`. A
    field's hash carries that field's rung. The `before` side is read inside
    the unit of work, under the same transaction-local identity as the handler
    (`DATA-21`), before the handler runs; the `after` side is read after it.
    **Per-app exception:** an app whose record content must survive erasure
    declares the fields in its security addendum
    (`guides/security.md` "The one exception to payload minimization").
17. `AUD-17` · **An outcome nobody observed is `indeterminate`, not `error`
    and not `success`**, as its own `result` (`ERR-03a`): on a call that fails,
    and on one that returns with an outcome inside it unobserved (`AUD-08`).

## Stage 2: before the kernel's first production deploy

13. `AUD-13` · **The log is tamper-evident.** The kernel assigns, never from a
    caller: `seq` (a sequence), `prev_hash` (the locked head's
    `hash`; absent on genesis) and `hash` (over the row's canonical
    serialization and `prev_hash`). Each insert locks the head (`FOR UPDATE`
    or a transactional advisory lock) before reading it, until commit.
    Verification walks `prev_hash` links; a `seq` gap is not a break.

## Stage 3: anchor, verification, pruning

14. `AUD-14` · **Anchor the chain head outside the kernel, daily.** A
    scheduled job, under credentials the kernel's runtime role lacks, writes
    one anchor per period (`period`, `head_seq`, `head_hash`, `rows`), with or
    without the period's rows, to write-once storage the kernel cannot
    overwrite; never the same database. A scheduled verification recomputes
    the chain from the last anchor, and again in incident response
    (`guides/security.md` "Incident response").

`AUD-15a` · **Pruning**, the only deletion: whole expired periods (`AUD-02`)
from the oldest end, only once anchored and exported (`AUD-14`), under an
operator credential that alone holds `DELETE`, itself audited (`AUD-06d`). It
refuses while the **verification flag** (set by a mismatch, cleared by hand
with the clearing audited) or a **hold** (investigation, legal, regulator) is
set; both ship with the pruning job.
