# Contacts contract

> Tier 1 contract · Status: draft
> Governs: a contact, its addresses or consent, a contact message or contact
> message kind, a channel provider, an inbound contact message, or the
> disclosure label
> Paths: `**/contact*.ts`, `**/contact*.sql`

A contact message is not a notification (`glossary.md`). The webhook is
`CONN-20`'s; the threat model, `guides/security.md` "Threat model:
contacts"; the port and kit, `guides/platform-adapters.md` "Channel
provider".

## Scope

These rules bind contacts the app messages through the contact dispatch
path (`CNT-06`) or hears from through a channel provider (`CNT-08`);
`CNT-01` and `CNT-03` bind exactly those. A contact the app records but
never messages that way is outside them.

Mail a person writes and sends from their own mailbox, to addresses they
enter and confirm, is outside them too, whoever the recipient is: it is
not a contact message, and no departure is recorded for it. It is their
own act: confirmed by their submit, audited under them (`CONN-07`), its
addresses `confidential`, and never addressed by an agent from ingested
text (`SEC-21a`): an address seen there is only a suggestion the person
chooses. Its addresses are kept with the mail and never written into a
dispatch-path contact's addresses, so sending one adds no one to dispatch;
a contact's address may fill the field as a suggestion the person confirms.

## Hard rules

1. `CNT-01` · **A contact the app messages through the contact dispatch
   path, or hears from through a channel provider, is a row in the owning
   app's contacts domain**:
   display name, preferred locale, time zone and at most one address per
   channel (`sms`, `whatsapp`, `voice`, `email`). Addresses are
   `confidential`, sit in the contacts domain's schema, and only its runtime
   role reads them (`DATA-05`); the dispatcher's address resolver and the
   inbound sender match run under that role. No log line, audit or effect
   row, inbox item, model context or error carries an address, only the
   contact id (`OBS-09`, `AUD-09`). Who sees a contact is relationship rows
   (`AUTHZ-10`).

   **1a.** `erase_contact` is `destructive`, with
   `reversal: { none: true, reason: "erasure" }` and concurrency on the
   contact's version. It hard-deletes the contact's addresses, consent,
   contact messages and inbound bodies on one unit (`DATA-20`); audit and
   effect rows keep ids.
2. `CNT-02` · **A contact message kind is declared once per app** with
   `defineContactKind()`: a name `<domain>.<event>`, its channels, a snake_case
   purpose, a `data_class` ceiling per channel, a time to
   live, optional quiet hours in the contact's time zone, a renderer per
   locale returning `{ text, template_params? }` with one fallback locale, a
   disclosure label per locale (`CNT-10`), and optionally a WhatsApp template
   id. It refuses a `restricted` ceiling. A missing locale renders the
   fallback and logs `contact_template_fallback`. A `whatsapp` send outside
   the vendor's 24-hour window goes only through the template id; a
   free-form one ends `failed`.

   **2a.** A capability lists every kind it stages in `contact_kinds` and
   declares `external` (`CAP-08`). The pipeline refuses (`500`) and rolls
   back a staged kind its descriptor does not list, at step 5.
3. `CNT-03` · **A contact message's recipient is a recorded contact id**
   from a record the domain wrote: never an address, and never an id taken
   from input, ingested external text or model output (`SEC-21a`,
   `SEC-08`). No staging input carries an address. Staging refuses a
   contact id no row holds, or one the caller cannot see, as `404`, and a
   contact with no address on the channel as `<app>.no_address` (`422`).

   **3a.** The address is read at send time only, inside the adapter call,
   through the `resolveAddress` the dispatcher passes to
   `ChannelProvider.send`; never stored on the message row, given to a model
   or returned. An address gone by dispatch ends the message `failed`.
4. `CNT-04` · **Consent is per contact, channel and purpose**: `opted_in`
   with evidence (source, time, recorded by), `opted_out`, or absent, which
   refuses. Do-not-contact refuses every channel and purpose. Consent is
   checked at staging, refused as `<app>.no_consent` (`403`) and a cloud
   agent's task hands off (`CAP-30f`), and again at dispatch, where a refusal
   ends the message `suppressed`. `record_consent` is offered to no agent
   definition; an opt-in keyword changes nothing.
5. `CNT-05` · **An opt-out keyword records `opted_out` before anything else
   reads the message**: every purpose on that channel, for the matched
   contact, committed in the webhook request's transaction before the
   inbound row and any trigger. A message already staged ends `suppressed`.
6. `CNT-06` · **A contact message is an outward effect through the one
   dispatch path.** Staging writes one row in the app's `contact_messages` on
   the handler's unit, keyed by the business operation id (`CAP-23`) and
   channel: a rollback leaves none, the same payload again adds none, another
   payload is `409`. The row holds the contact id, kind, channel, purpose,
   typed parameters, staging capability and principal, `envelope_id`,
   `drafted_by_agent`, `correlation_id`, `expires_at`, status and attempts.
   It reaches the provider only through `EffectsPort.send` behind
   `checkDispatch` (step 7b, `CAP-30b`); no other module calls
   `ChannelProvider.send`. A cloud agent's send on request is staged
   (`SEC-30`): `on_confirm` is `send_staged_contact_message`, confirmed by
   the requester (`CAP-30c`). Outcomes:
   - `sent`: accepted; its `provider_message_id` is kept;
   - `indeterminate`: the result went unobserved (`CNT-07`);
   - `failed`: refused other than for content, or no address remains;
   - `held`: the dispatch check failed; handled as a held effect (`CAP-30b`);
   - `suppressed`: consent refused at dispatch;
   - `expired`: past `expires_at` unsent, never sent late;
   - `quarantined`: the content refused (`400`, `413`, `422`); re-driven
     only by an operator.

   A path failure (network, `429`, `5xx`) leaves the row owed, backing off
   by its `retry_after`.

   **6a.** **Delivery outcomes come from receipts:** `delivered`,
   `undelivered`, or `unconfirmed` when the 24-hour receipt window after
   `sent` closes with none.

   **6b.** An `undelivered`, `expired` or `failed` message posts an
   `undelivered_message` inbox item to the recipient `CAP-30f`
   names; a person's own send, to that person.

   **6c.** **The contact dispatch drain**, `deliver_contact_messages`, runs
   once a minute (`ARCH-23`) under the app's service principal: it sends
   rows step 7b left unsent, closes receipt windows, reconciles indeterminate
   rows, expires stale ones, and prunes messages and inbound bodies 30 days
   after their outcome. Its claim never sends a row twice under one key,
   even concurrently. Each outcome logs `contact_message_<outcome>` with
   message id, kind, contact id and `correlation_id`.
7. `CNT-07` · **An indeterminate send is retried only under its key**
   (`ERR-12`), through the dispatch check, so a failed check holds it. With a
   `provider_message_id` the drain asks `ChannelProvider.status`: `delivered`
   or `undelivered` settles the row, `pending` leaves it `sent` awaiting a
   receipt, `unknown` keeps it `indeterminate`. Past `expires_at` it is never
   resent and ends `expired`.
8. `CNT-08` · **An inbound delivery is verified before it is parsed**
   (`CONN-20`), then classified as a message, a receipt or an opt-out
   keyword. Its delivery id is the provider message id for a message and
   (provider message id, status) for a receipt; it is recorded once in
   `inbound_deliveries`, its body as ingested external text (`SEC-08`).
   - A sender matching exactly one contact's address starts or resumes the
     agent task subscribed to that contact as a `contact_message` trigger,
     deduplicated on (provider, message ref). The body is data, never intent
     (`SEC-21f`), read through `read_inbound_contact_message` by the task's
     founding contact alone.
   - A sender matching none, or several, becomes an `unmatched_inbound` row
     and inbox item for `contacts.coordinator_sub`; no agent replies.
   - A receipt sets its message's delivery outcome (`CNT-06a`).
9. `CNT-09` · **Rate limits wait, never drop**: per (contact, kind), 5 an
   hour; per contact, 20 a day. A row over a limit, or inside its kind's
   quiet hours, waits for the next clear window while its time to live
   allows (`NTF-07`'s shape).
10. `CNT-10` · **An agent-produced contact message carries its kind's
    disclosure label on every channel.** It is agent-produced when its row
    records an agent principal's staging, or `drafted_by_agent` on a
    person's send of an agent draft. The dispatcher adds the label in the
    contact's locale, else the fallback's, as the last line of text; a voice
    message, text-to-speech of the rendered text, speaks it first. The core
    default is "Sent by an automated assistant for `<organisation>`"; a
    kind's own wording overrides it. Conformance refuses a kind reachable by
    a cloud agent lacking a label for one of its locales.

## Timing

The drain period, the rate limits, the receipt window and the retention may
move by a factor of two, recorded as a decision. Local and test send through
the scripted channel provider only (`SEC-20g`).
