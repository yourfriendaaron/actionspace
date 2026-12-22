# Audit log: rationale

> Tier 2 guide · companion to `contracts/audit.md` · Status: stable
> Governs: asking why an `AUD` rule says what it says

Why `contracts/audit.md` says what it says, and what it refused. Headings
follow the rule IDs.

## Why staged

Stage 1 stops the API and runtime changing a row, not someone with database
access, whom the log exists to describe. Stage 2's chain detects that edit by
recomputation and starts from a genesis row: a migration, no backfill, so it
is required before the kernel's first production deploy. Stage
3's external anchor defeats a full rewrite (every hash recomputed, but not a
head held elsewhere) at the price of scheduled jobs, write-once storage and a
second credential, so it waits for a threat model or compliance obligation.
Pruning is safe only for anchored, exported periods, so it comes with stage 3.

## AUD-01

Delivered-after-accept repeats a row on a crash instead of losing it;
idempotence on `id` absorbs the repeat, where an error would retry forever.

## AUD-03, AUD-05

An attack is a burst of denials, so failure rows are where an investigation
looks. `audit: "none"` exists for volume (a per-batch sync buries human
actions); a mutation has no volume argument and would change state with no
row, hence `define()`'s refusal. Skip a read no auditor would care about:
dashboard refreshes, list views, health checks, autocomplete.

## AUD-06

- **`app`, action prefix, `resource.type`.** One app serves many domains
  (`ARCH-02`), so neither field reconstructs the other, and two domains' `firm`
  must not answer one question twice.
- **`resource.id` on denials**, read first in an investigation; a subject from
  handler output reaches only the success row.
- **6b `surface`**: the only field saying whether a person or an agent acted.
- **No further required fields.** A late field is absent from every earlier
  row: add early, never speculatively. Version and idempotency-key hash arrive
  through `before`/`after` and deduplication; `reason` is the caller's
  explanation.
- **6e `extra`.** A batch call's row otherwise says only that it ran: not
  which act, nor how many of the items it listed it moved. The output is the
  caller's data and reaches no row, so the handler says it through `ctx`. The
  key carries the domain (`"crm.moved_count"`) for the reason `resource.type`
  does. The prefix is the capability's own, so no handler writes
  another domain's key or an unqualified one. A string is held to an
  identifier's characters because bounds on length alone admit an address, a
  clinical sentence, or a newline that reads as a second field, and a log
  with no delete path (`AUD-02`) keeps each for good; without whitespace or
  `@`, two harmless values cannot join into a secret shape when a row is
  judged as one string. `redacted:` is the pipeline's word, so a handler
  cannot forge a redaction. A refused call is logged because a handler can
  catch the throw.
- **6c.** Two lockfiles under one revision differ only in `lock`; the
  readiness comparison makes the stamp a checked fact. Signing, attestation and
  image digests answer supply-chain tampering, outside the reference threat
  model (`SEC-19` covers CI pins and dependency changes); they wait for two
  builds of one revision to disagree.
- **6d.** Null-token actions run outside the mint path, yet each row matters: a
  refusal burst is an attack arriving, a first-role grant a stranger becoming a
  subject, a bootstrap capability privilege before any token, pruning the
  deletion of evidence. A prefix or action-only entry would let any action opt
  out by its name; an exact pair is an opt-out a person writes into the
  kernel. A forwarding surface refuses both namespaces, since one left open is
  forgeable. `null`, not the directory object id, which would be 6a's
  placeholder.

## AUD-08, AUD-09

`frozen` answers "what did the freeze stop"; the two `503` reasons name
refusals nobody chose (`AUTHZ-08`), which `other` would leave to an app log
line. `external` on `indeterminate` says whom to ask. `before`/`after` hold
hashes, so nothing is replaced with `<redacted>`; a low-entropy secret's hash
is guessable, so no secret-bearing field is declared in `audit_state`.

## AUD-10

Emitting after commit makes one failure two: a `500` for an operation that
happened, then a retry that repeats it (`API-13`), with the kernel on every
write's request path (`guides/architecture.md` "The kernel"). The outbox costs
eventual consistency, hence the lag report and alert. Without an outbox only
reads are served, since a write could commit without a row.

The in-order stop keeps the kernel's delivery order honest while the failure
is the path's: the next row would fail the same way, and continuing would only
widen the gap. A content refusal is the row's alone, and stopping on it holds
every later row back for good: one jammed item stops the line. Quarantine
trades strict order for delivery, which is what `AUD-10` protects: nothing is
lost, the row waits in the outbox, the backlog alert names the gap, and the
re-drive closes it with the original envelope, so the act's `ts` stays true
and only `seq` records the late arrival. The refusal statuses are the ones
that name the content (`isAuditEnvelopeRefusal`); a `401` or a `5xx` refuses
every row alike, so quarantining on it would empty the queue into quarantine.
The surface bounds caller-copied request metadata (`AUD-06`) so an overlong
header never stages such a row in the first place.

## AUD-11, AUD-12

Reading your own audit log to decide something means a missing column. One
console is the point of one log.

## AUD-13

Two inserts reading "the current head" fork silently; the head lock, not the
sequence, serializes them. A
fork under load lands in the burst an investigation reads.

## AUD-14, AUD-15a

An anchor in the same database is one `UPDATE` from agreeing with a rewrite;
unrecomputed, it is unread, so verification is scheduled. Two years is a year
plus the year an investigation or dispute over a year-old event runs in, and
the one window the audit log shares with an app's personal data, so an app
answers retention once. A job that deletes one row is an update path, hence
whole periods. The verification flag says the evidence may be wrong, the hold
that it is wanted; different people clear them.
The core copies no anchor out and sets no `exported_at`: the adopter's export
job sets it on the period's `kernel.audit_anchors` row, once write-once storage
holds that anchor, as the kernel's owner role (`kernel_owner` by default), the
only kernel role that may update the table; until then retention keeps the
period and reports it in `pending_export`.

## AUD-16

Content in a log with no delete path (`AUD-02`) outlives every erasure
request, and from stage 2 the chain fixes each serialization; retrieved source
text stays out for the same reason
(`STACK.md` "If an app calls a language model"). A low-cardinality value's
hash is enumerable, so a `restricted` field's hash is `restricted`. Refused:
an evidence vault (a second copy to erase, leak, and locate). The cost: after
a hard delete an investigator holds a field name and a hash.

## AUD-17

A timeout on a capture, a send or a model call is missing information; under
`error` it cannot answer "what may have committed", and a qualifier would
miscount every grouping by `result`. Rows cannot be reclassified, so the value
exists from the first row.

A batch that confirms nine moves and loses the answer to the tenth returns
its result to the caller, and `success` on its row would assert the tenth. The
handler marks the call instead of throwing, since a throw would roll back the
record of the nine. The mark cannot be cleared: nothing later in the call
observes the outcome it names. The row names the first unobserved call;
`extra` carries how many there were.

A marked call that then fails answers `indeterminate`: any other `5xx` tells
the caller nothing took effect (`ERR-03a`), and the row would disagree with
the response. A `2xx` row pages nobody, so each marked call logs
`outcome_unobserved` for whoever reconciles. A caller is not told of a
callee's mark by the pipeline, since a row that changed with what its callees
did would no longer speak for one call (`AUD-03` 3b).

## Worked rows

Parsed, in this order, by `packages/conformance/test/wire-shapes.test.ts`
against the stored-row schema. First a stage-2 stored row; a stage-1 row
lacks `seq`, `prev_hash` and `hash`.

```json
{
  "id": "aud_01HQX9K3M2N4P5R6S7T8V9W0X1",
  "seq": 90418,
  "prev_hash": "1f3a7c02…",
  "hash": "b7f1c0a2…",
  "ts": "2026-05-08T18:54:00.123Z",
  "app": "crm",
  "build_stamp": "9f2c8d1a4b7e0c3f6a9d2b5e8c1f4a7d0b3e6c92.4b8e12c0d3f9.7a1de99c04b2",
  "action": "crm.create_firm",
  "result": "success",
  "surface": "ui",
  "principal":  { "sub": "usr_01HQX…", "type": "user", "jti": "tok_01HQX…" },
  "acting_for": { "sub": "usr_01HQX…", "type": "user" },
  "resource": { "type": "crm.firm", "id": "frm_01HQX…" },
  "before": null,
  "after": {
    "fields": {
      "name": "05d8959c085b0107ed669f7669ec07c82004d6fe6039ec44dcae4a7f295790fc",
      "country": "b5e86cefc9cfb8c972b2ede02131e8a270e7fbc4216e7be80bf800aea5de029b"
    },
    "version": "2026-05-08T18:54:00.123Z"
  },
  "reason": null,
  "request": {
    "id": "req_01HQX…",
    "correlation_id": "cor_01HQX…",
    "ip": "10.0.0.42",
    "user_agent": "acme-crm-web/2.1"
  },
  "denied_reason": null
}
```

The `after` hashes are SHA-256 over `"Northwind Capital"` and `"US"` (`AUD-16`);
the values stay on the firm row.

### An outcome nobody observed (`AUD-17`)

With the two fields `AUD-08` requires.

```json
{
  "id": "aud_01HQX9K3M2N4P5R6S7T8V9W0X2",
  "seq": 90419,
  "prev_hash": "b7f1c0a2…",
  "hash": "c3a90f47…",
  "ts": "2026-05-08T18:54:03.481Z",
  "app": "billing",
  "build_stamp": "9f2c8d1a4b7e0c3f6a9d2b5e8c1f4a7d0b3e6c92.4b8e12c0d3f9.7a1de99c04b2",
  "action": "billing.capture_payment",
  "result": "indeterminate",
  "surface": "job",
  "principal":  { "sub": "svc_01HQX…", "type": "service", "jti": "tok_01HQY…" },
  "acting_for": { "sub": "usr_01HQX…", "type": "user" },
  "resource": { "type": "billing.invoice", "id": "inv_01HQX…" },
  "error_code": "indeterminate",
  "external": { "provider": "stripe", "idempotency_key": "inv_01HQX…:capture:3" },
  "request": {
    "id": "req_01HQY…",
    "correlation_id": "cor_01HQY…"
  }
}
```
