# Notifications contract

> Tier 1 contract · Status: draft
> Governs: a notification or notification kind, staging or delivering one,
> its preferences, the notification drain, or a message provider
> Paths: `**/notifications/**`, `**/*notification*`

A notification is the system telling a user that something concerns them
(`glossary.md`). Here it is one email to one kernel subject, staged with the
business write and delivered after commit by a scheduled drain. The threat
model is `guides/security.md` "Threat model: outbound notification"; the
provider's registration row is `guides/platform-adapters.md` "Message
provider".

## Hard rules

1. `NTF-01` · **The recipient is a kernel subject the app recorded.** A
   handler names a `sub` from a record its domain wrote: an approver the app
   lists, the owner of a held window, the subject a job captured at enqueue.
   Never an address, and never a `sub` taken from input, ingested text or
   model output (`SEC-21a`, `SEC-08`). A person outside the kernel is a
   contact, reached by a contact message (`contracts/contacts.md`), never by
   a notification.

   **1a.** The address is resolved at send time through the kernel's
   service-scoped lookup (`identity.md`), never stored on the row, never
   logged, never audited.

   **1b.** The kernel's own access notifications name two recipients that
   are not subjects: a pending invite by its id, resolved to the invited
   address while the invite is pending, and its ops recipient, resolved to
   the ops address the adopter's composition sets. Each is still resolved at
   send time under 1a; no app names either.
2. `NTF-02` · **A notification kind is declared once per app** with a name
   `<domain>.<event>`, its channel (`email`), the `data_class` of its
   parameters, `required` with its reason in the field, a time to live, and a
   renderer from parameters to a subject line, a plain-text body, and
   optionally an HTML body and links built under `NTF-04` and `NTF-05`.
   `define()` refuses an email kind above `internal`.

   **2a.** A capability lists every kind it stages in `notifies`. The
   pipeline refuses (`500`) and rolls back a staged kind its descriptor does
   not list, at step 5. A capability that stages any kind declares `external`
   (`CAP-08`). The classifier names an added kind `notification_kind_added`
   (`CAP-14`).
3. `NTF-03` · **Staging writes one row on the handler's unit.** The row holds
   recipient, kind, the staging capability, the originating subject and
   `correlation_id` (`IDN-07`), the subject record's type and id, typed
   parameters, an idempotency key derived from the domain record, `expires_at`
   from the kind's time to live, status and attempt count. A rollback leaves
   no row; a second staging under the same key adds none. No provider is
   called before commit or at step 7b.
4. `NTF-04` · **The body carries at most `internal` data.** Anything
   `confidential` stays behind the link. The body is plain text with labels,
   never a machine identifier (`DSN-07`) and never an `AUDIT_SECRET_SHAPES`
   match; ingested text in a parameter renders inert (`SEC-08`). A kind may
   add an HTML body, which the package builds through its element allowlist
   with inline styles, every value escaped, at most 100 KB; its text passes
   the same checks. An adopter needing more records a departure
   (`contracts/README.md` "Departures").
5. `NTF-05` · **One link, to the app's own page for the subject record**,
   built from the configured origin and the record id, never from input. It
   carries no token: opening it signs in through the kernel, and the page
   reads the record under the app's own authorization. A kind may add up to
   50 more, each the origin, a route template it declares and, where the
   template takes one, a record id its parameters carry, under the same
   guarantees; these are the only URLs
   a body holds.
6. `NTF-06` · **Opt-outs live per app, per user and per kind.** The
   notifications domain keeps them in a user table keyed by
   `(user_sub, kind)` (`IDN-08`). A user reads and sets only their own, as
   `acting_for.sub`. A `required` kind is sent whatever the preference says.
7. `NTF-07` · **The drain limits each recipient, never an address**: per
   `(recipient, kind)`, 10 an hour, and per recipient across kinds, 60 an
   hour, by default. A row over the limit waits for the next clear window
   and is never dropped (`ARCH-22b`, `ARCH-22c`).
8. `NTF-08` · **The notification drain delivers, and every row ends in a
   recorded outcome.** A scheduled job (`ARCH-23`) runs `deliver_notifications`
   under the app's service principal, by default once a minute. Per row it
   checks expiry, preference and limit, resolves the address, renders, and
   sends under the row's key. Outcomes:
   - `sent`;
   - `indeterminate`: the result went unobserved; retried only under the
     same key (`ERR-12`);
   - `quarantined`: the provider refused the content (`400`, `413`, `422`);
     kept, re-driven only by an operator;
   - `suppressed`: the recipient opted out;
   - `undeliverable`: the kernel holds no address;
   - `expired`: past `expires_at`, never sent late;
   - `failed`: still unsent at the retry horizon, 24 hours by default.

   **8a.** A path failure (network, `429`, `5xx`) leaves the row owed for a
   later run with backoff; one recipient's failure never holds another's row.
   The staging domain reads its notification's status through the
   notifications domain's capability, never its table.

   **8b.** A row an agent invocation staged carries its `envelope_id`.
   Before sending it, the drain runs the dispatch check (`CAP-30b`) through
   the app's envelope port; a failed check moves the row to `held`, which
   is re-checked and sent or handed off as a held effect is.

   **8c.** **The kernel drains its own.** Each kernel tick's
   `drain_kernel_notifications` step sends `kernel.notifications` rows, a
   lapsed act's handoff among them, through the optional `message_provider`
   and the kernel's own address lookup, with these outcomes, and logs
   `kernel_notification_drain_tick` with counts. With no `message_provider`
   the step is skipped and logged, and the backlog alert fires.
9. `NTF-09` · **Rows are kept 30 days after their outcome**, then pruned in
   bounded batches read by index. A subject's erasure (`DATA-20`)
   hard-deletes their notification rows and preferences.
10. `NTF-10` · **Audit and logs name the notification, never its content.**
    The staging row's `extra` counts the kinds it staged (`AUD-06e`). The
    drain audits once per run with counts (`CONN-07`, `CONN-16`). Each
    outcome logs `notification_<outcome>` with the notification id, kind,
    recipient `sub` and both `correlation_id`s; each run logs
    `notification_drain_finished` with its oldest owed row's age and the
    quarantine and undeliverable backlogs. No row or line carries an address,
    a subject line or a body (`OBS-09`, `AUD-09`).
11. `NTF-11` · **Local and test send to a capture provider.** No real
    address is reached, and the kernel lookup is a seeded double. A real send
    from a tenant-connected local environment waits for the director's word
    (`SEC-20g`). Tests may shorten the periods and limits.

## Timing

What a held window owes the drain is `ARCH-22a`'s. A job whose failure leaves a user's work
undone notifies the subject it captured at enqueue, once each time it
crosses its failure threshold. The tolerances above (the drain period,
the limits, the retry horizon, the retention) may move by a factor of two,
recorded as a decision; a notification reaches the provider within two drain
periods at p95 while the provider is up.
