# Connectors contract

> Tier 1 contract · Status: stable
> Governs: a connector, vendor OAuth, delegated third-party token, webhook, or
> service integration
> Paths: `**/src/connectors/**`

No `CONN` rule binds a model client (`glossary.md`); a model call audits as
its capability's own row (`CAP-09`). Rationale and
the threat model:
`guides/platform-adapters.md` "Why connectors are shaped this way".

## Hard rules

1. `CONN-01` · **The kernel is never a connector** and never mints, holds or
   brokers a third-party token.
2. `CONN-02` · **One connector module per third-party service and per domain**,
   at `apps/<app>/src/connectors/<domain>/<service>.ts`. It owns the OAuth
   dance, refresh, error mapping, and a `getDelegatedToken(userSub)` accessor;
   nothing else in the app talks to the vendor's auth. Two domains reaching one
   vendor get two modules, consent flows and token sets; one domain reaches
   another's connector only by invoking its capability (`CAP-02`).
3. `CONN-03` · **Connector tokens sit in a table in the owning domain's
   schema**, shared with no other domain or app, not identity-bearing.
   `SEC-24` encrypts them.

   **3a.** The table is in a named schema, never `public`, with no
   `id_token` and at least
   `(user_sub, provider, access_token, refresh_token, scope, expires_at, updated_at)`.

   **3b.** **A refused grant erases nothing.** An `invalid_grant` answer to
   a refresh marks the connection reconnect-needed and keeps its rows and
   the domain's data; erasure happens only through the `DATA-19` deletion
   procedure. A refresh writes compare-and-set on the row it read (its
   `updated_at`), so two concurrent refreshes cannot overwrite each other's
   token set; the loser rereads. A transient failure (no answer, `429`,
   `5xx`) keeps the token set unchanged.
4. `CONN-04` · **The user is signed in through the kernel before any connector
   flow starts.** A consent screen is reached from a session.
   - **4a.** **A connector never yields identity** and never creates a
     session; success is "tokens stored".
5. `CONN-05` · **Connector tokens never leave the app that obtained them.** A
   second app needing the same access stands up its own connector.
   - **5a.** `getDelegatedToken` is named only under `src/connectors/**`.
6. `CONN-06` · [advice] **Connector and service-integration code is
   security-sensitive** (`security.md` "Security-sensitive paths") and carries top-of-file `// SECURITY:`
   comments.
7. `CONN-07` · **Every connector use audits** through its capability
   (`CAP-09`), under the caller's kernel subject: the user interactively, the
   delegated or service principal in the background. A user-initiated action
   audits every time, a failure as `result: error` with its code. A routine
   background run (scheduled sync, webhook batch, notification drain) audits
   once per run, on success and failure, with per-item counts in its logs
   (`OBS-05g`); one that
   only reads may take `audit: "none"` on `AUD-05`'s terms. Every failed
   provider call logs `connector_call_failed` (`OBS-05f`).
8. `CONN-08` · **Each (app × service) connector has its own registration with
   the third party.** A service integration's registration is `CONN-15`'s.
11. `CONN-11` · **Every vendor permission is inventoried, narrowed, and proven
    narrowed**, for connectors and service integrations alike:
    - The registration is dedicated to integrations (`CONN-08`, `CONN-15`),
      never the identity-provider registration the kernel signs in with.
    - The permission inventory lists each permission, what narrows it, and
      what uses it. Adding one is one change: grant at the vendor, narrow, add
      the row. One table, in the adopter's `ADOPTION-MANIFEST.md` "Vendor
      permission inventory".
    - A negative test proves each narrowing: the same token gets `403` outside
      its grant. A narrowing with no passing negative test is recorded as
      un-narrowed.
    - A service integration's grant the vendor cannot narrow, or that the
      director records a decision not to narrow, may stand un-narrowed as a
      recorded exception: its inventory row then carries its full reach, the
      compensating application-layer control, and the basis for the exception.
    - Never request a tenant-wide write permission; one the vendor cannot narrow
      is not requested at all, and that exception never covers it.

    Worked example:
    `guides/platform-adapters.md` "Integration registrations and their permissions".
18. `CONN-18` · **An outbound request shape is proven against the vendor,
    not against itself.** A test that pins a connector's request asserts it
    against the vendor's documented example and names that page's URL in
    the test. An undocumented behaviour a gate depends on gets an agent-run
    probe against the real vendor, in the `WF-25` style, before the gate
    opens; it is never handed to the director as clicks. A waived probe is a
    departure.
19. `CONN-19` · **A provider reached under a mandate implements
    `reconcile(idempotency_key)`** on its `EffectsPort`, answering `sent`,
    `failed` or `unknown` for the effect that key names, and passes the
    core's reconcile kit. The effect row stores its reconcile window
    (default 24 hours); the app's reconciliation drain (`ARCH-22`) asks
    again hourly within it while the answer is `unknown`, then settles or
    releases the effect's reservation (`DATA-14`). One unresolved past its
    window posts a `reconcile_unresolved` inbox item to the grantor, logged
    `agent_reconcile_unresolved`. The app's `reconcile_effect` capability,
    under `<app>:effects.reconcile`, runs it.
20. `CONN-20` · **A provider's inbound reaches an app only through its
    verified webhook**, `/webhooks/<provider>`, one literal row per provider
    in the app's README "Non-capability paths" table (`SEC-01a`). The route
    is a thin handler invoking `record_inbound_delivery` under the app's
    service principal.
    - **20a.** **Verified before parsed.** The adapter's `verifyInbound`
      checks the vendor's signature over the raw body and the configured
      public URL (the configured origin behind `trustedProxyHops`, never a
      request header) before anything parses the body. Where the vendor
      signs a timestamp, a delivery more than 5 minutes from the server's
      clock is refused. Where it signs none, dedupe on the delivery id within
      the 30-day retention of `inbound_deliveries` is the only replay guard,
      so nothing an inbound delivery triggers may be unsafe to repeat. The
      delivery id comes only from signed material, never an unsigned header.
    - **20b.** **Recorded once.** A refused delivery answers `401`, records
      nothing and logs `webhook_refused` with the provider and reason, never
      the body; a source address appears only as its limiter key. A verified
      delivery is recorded once, unique on (provider, delivery id); a
      duplicate answers `200` and records nothing. What a recorded delivery
      does is `CNT-08`.
    - **20c.** **Limited per source and in total** (`CAP-17`): 1,200
      deliveries a minute per provider, and 20 refusals a minute per source
      address, then `429` with `Retry-After`.
22. `CONN-22` · **Money moves only through the payment port**,
    `PaymentProvider` in `packages/capability`, registered under provider
    name `payments`. Only a capability declaring `money_movement` reaches
    it (`CAP-34`). One adapter per vendor, taking `fetch`, passes
    `runPaymentProviderKit`. Its optional `on_warning` callback names the
    port's promises the adapter breaks that no check of the kit fails.
    - **22a.** **The operations:** `createPaymentLink` (amount, currency,
      typed description, an expiry no later than the mandate's `not_after`;
      single-use), `cancelCollection` (an open link), `pay` (a payout to a
      payee's instrument reference on its rail), `refund` (payment id,
      amount), `status` and `reconcile`. Each returns `{ outcome: "accepted"
      | "refused" | "retryable", ... }` and never throws on a vendor answer.
      Every call and retry carries the business operation id as its
      idempotency key (`CAP-31a`, `DATA-14`) and the payable record as
      `record_ref` in vendor metadata.
    - **22b.** **Amounts** are integer minor units with an ISO 4217 code
      (`DATA-12`), the exponent from `Intl.NumberFormat`, reserved as minor
      units times 1,000,000 micro-units. A refund takes its payment's
      currency; a vendor total in another currency refuses settlement and
      hands off.
    - **22c.** **Declared:** rails (`card_link`, `bank`), currencies, fee
      ceilings `{ rail, currency, fixed_minor, basis_points }`, outcome
      windows and the remittance maximum.
    - **22d.** **Outcomes are polled.** `status` maps every vendor state to
      one of seven money states (`pending`, `succeeded`, `failed`,
      `expired`, `refunded`, `partially_refunded`, `disputed`); `reconcile`
      answers `sent`, `failed` or `unknown` (`CONN-19`). An outcome
      unresolved past its window (a card link's expiry plus 1 hour, a bank
      payout's 3 days) posts a `payment_outcome_overdue` inbox item to the
      grantor.
    - **22e.** **Card and account details never enter the app**: a card is
      taken only on the vendor-hosted page a payment link opens, and no
      card, account or wallet number reaches a log, audit row, error, span or
      the model's context.
23. `CONN-23` · **A vendor not-found on a current-form id is terminal:**
    the work owed for it closes as `gone`, never retried or recorded
    `failed` (the reconcile kit's vendor-gone case).
24. `CONN-24` · **Local rows key on the vendor's stable id.** Each
    connector adapter declares whether its ids survive a move; a row keys on
    the one that does, never on an id that changes when the item moves.

## Shared code

The extraction trigger is `architecture.md` "Hardening triggers". The package
is `packages/connector-<service>/` (the OAuth dance, refresh and schema); each
app keeps a thin adapter.

## Service integrations

12. `CONN-12` · [advice] A service integration is an app acting as the platform
    itself (a shared mailbox, a directory lookup), with no user to delegate
    for. It uses client credentials and application permissions only: no user
    consent, session or per-user token. Needing a user's access makes it a
    connector. A message provider the notification drain sends through is
    one (`NTF-08`), with its `CONN-11` inventory row
    (`guides/platform-adapters.md` "Message provider").
13. `CONN-13` · A service integration keeps no token at rest: cache
    application tokens in memory and re-fetch on expiry. The only stored
    secret is the client secret, in the config accessor.
15. `CONN-15` · [advice] A service integration for a shared platform resource has one
    dedicated registration shared across apps, never the kernel's.
16. `CONN-16` · [advice] A service integration's audit folds into the triggering user
    action; a standalone scheduled run emits its own envelope.
17. `CONN-17` · An inbound system mailbox processes internal senders only:
    gate on the sender's domain as the first check per message, before any
    attachment fetch, and silently drop anything external (no parse, no state
    change, no bounce). A contact channel's inbound, verified at its webhook
    (`CONN-20`), is excepted: `CNT-08` governs it.
