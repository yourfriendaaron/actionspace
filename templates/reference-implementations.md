# Executable reference implementations

Start with a small example that runs, not a complete sample app. These files
are teaching code, not a deployment scaffold. The executable examples live
inside `packages/capability/src/` so the existing `ci` typecheck, lint, and
test steps cover them without a separate template build system.

## Invoice approval: a domain decision through the real pipeline

Read in this order:

1. [Capability](../packages/capability/src/examples/invoice-approval/capability.ts):
   the approval descriptor with strict input, projected output, registered on the
   example's own registry by `app.ts`, and a handler calling the domain. No alternate invoker or
   surface handler. Beside it, `request_invoice_summary` declares `inference`
   and names no `surfaces`, so the derivation keeps it off `mcp` (`CAP-15`).
2. [Domain](../packages/capability/src/examples/invoice-approval/domain.ts):
   approve a submitted invoice; reject a draft, a missing invoice, or a stale
   version; recognize a retry of the same approval; queue a summary for the
   worker that runs the model.
3. [Persistence boundary](../packages/capability/src/examples/invoice-approval/persistence.ts):
   the invocation handle's three required operations. This is an **interface,
   not a database implementation**. Its conditional write must compare and
   increment the version atomically.
4. [Executable tests](../packages/capability/test/invoice-approval.test.ts):
   the real invoker and CLI adapter, with synthetic principals and a
   copy-on-write transaction/outbox double. Tests observe committed business
   state and audit rows, not merely calls to `commit()` and `rollback()`.
5. [Stored files](../packages/capability/src/examples/invoice-approval/files.ts):
   a PDF attached to an invoice, end to end under `DATA-23`, `SEC-23` and
   `SEC-29`, with the scan as an after-commit effect and its drain in
   [`scanning.ts`](../packages/capability/src/examples/invoice-approval/scanning.ts).
   Its [live test](../packages/capability/test/live/invoice-approval.test.ts)
   composes runtime-pg's files table and the S3-compatible adapter against
   the live tier's store, with a fake scanner.

### Boundaries of the example

- The model has draft, submitted, and terminal approved states. Natural retry
  identity is `(invoice, submitted version, effective approver)`. Another
  version or approver is a conflict. An in-flight competing write can return
  conflict; a later retry can recognize the committed approval. Adding notes,
  reopening, payment, or fiscal-period policy requires revisiting the model.
- The effective user owns the approval; the audit row separately identifies
  the acting service. A retry still goes through scope authorization and audit.
- [`packages/capability/src/example.ts`](../packages/capability/src/example.ts)
  is the minimal descriptor `contracts/capability.md` prints on its first page,
  proved by `test/example.test.ts`. It stubs the repository and is not this
  executable model's implementation.
- No database driver, SQL schema, migrations, database roles, RLS, or real
  concurrent-connection test is supplied. In-memory tests cannot prove them.
- In an adopting app, place the three concerns in
  `src/capabilities/billing/`, `src/domain/billing/`, and `src/db/billing/`.
  Import the runtime via `@yourfriendaaron/capability`, implement the persistence
  interface in the app's domain-bound transaction, and
  stage the audit outbox row in that same transaction. Do not deploy the test
  double. This package-local layout does not exercise app-layer path rules.

## PostgreSQL schemas and migrations: one engine, one schema per domain

Read in this order:

1. [Billing schema](../packages/capability/src/examples/postgresql-app/db/billing/schema.ts)
   and [purchasing schema](../packages/capability/src/examples/postgresql-app/db/purchasing/schema.ts):
   two domains, one file each, Drizzle over `pgSchema`. The other domain's
   identifier is opaque text — never a cross-schema foreign key.
2. [Generated migration](../packages/capability/src/examples/postgresql-app/migrations/0000_initial.sql)
   and the [custom `updated_at` migration](../packages/capability/src/examples/postgresql-app/migrations/0001_maintain_updated_at.sql):
   committed SQL, forward-only, with database-maintained timestamps via one
   trigger function per domain schema. Regenerate with
   `pnpm --filter @yourfriendaaron/capability run generate:reference-db`.
3. [Role split](../packages/capability/src/examples/postgresql-app/role-split.sql):
   per-domain runtime and read-only roles with DML over their own tables only,
   and runtime-pg's control-table grants (`controlTableGrants`): an INSERT-only
   outbox for the invocation and domain roles, a drain credential confined to
   the outbox, and a prune role. No runtime role holds DDL or a grant on
   another domain.
4. [Executable tests](../packages/capability/test/postgresql-reference.test.ts):
   static checks pinning the shape above to the files an adopter copies, and
   [a live test](../packages/capability/test/live/postgresql-reference-roles.test.ts)
   applying them through the runner and proving each role's grants.

RLS and trigger semantics still need integration tests in the adopting app.

## Cross-domain composition: `ctx.invoke` is the only arrow

Read the [billing capability that composes a purchasing
read](../packages/capability/src/examples/cross-domain-composition/capabilities/billing/issue-invoice.ts)
beside the [purchasing capability it invokes](../packages/capability/src/examples/cross-domain-composition/capabilities/purchasing/read-purchase-order.ts),
their [domain](../packages/capability/src/examples/cross-domain-composition/domain/billing/invoice.ts)
and [persistence](../packages/capability/src/examples/cross-domain-composition/db/billing/persistence.ts)
modules, and the [executable
tests](../packages/capability/test/cross-domain-composition.test.ts).

The discipline: billing imports purchasing's registered capability and calls
`ctx.invoke(readPurchaseOrder, …)`. The nested call re-runs the complete
pipeline with its own scope gate, purchasing-bound read-only handle, output
validation, and audit row, under the same verified principal, correlation id,
and originating surface. No shared transaction crosses the domain boundary;
if the composed write must be atomic with the read's business effect, that is
one capability in one domain, not a composition. A nested denial rolls the
composing write back and both rows land in the audit log.

In an adopting app, place these under `src/capabilities/<domain>/`,
`src/domain/<domain>/`, and `src/db/<domain>/`. The `no-cross-domain-import`
lint rule permits exactly the import this example draws: one domain's file
importing another domain's registered capability.

## Cross-domain briefing: one search over three domains

An app whose search domain answers across its three other domains (`CAP-20`),
over an invented seed. Read in this order:

1. [Migrations](../packages/capability/src/examples/cross-domain-briefing/migrations/0000_initial.sql):
   the investors, contacts and clinical schemas, with row-level security on
   every contacts table (`DATA-21`), then the
   [search migration](../packages/capability/src/examples/cross-domain-briefing/migrations/0001_search.sql),
   committed exactly as `renderSearchMigration` renders it.
2. [Role split](../packages/capability/src/examples/cross-domain-briefing/role-split.sql):
   both roles per domain, `controlTableGrants`, and `searchTableGrants` with
   the relations named. The search runtime role reads the relationship
   columns of contacts and nothing else of a domain.
   [`db/roles.ts`](../packages/capability/src/examples/cross-domain-briefing/db/roles.ts)
   names the role each unit assumes; search reads as its runtime role.
3. [Visibility registry](../packages/capability/src/examples/cross-domain-briefing/authz/visibility.ts):
   the book that governs a person and the draft its owner alone sees, where
   each relation lives, and the relation store over those tables
   (`AUTHZ-11`).
4. A resource type declared once beside the writes that keep its search entry
   true: [firm](../packages/capability/src/examples/cross-domain-briefing/capabilities/investors/firm.ts),
   [person](../packages/capability/src/examples/cross-domain-briefing/capabilities/contacts/person.ts)
   under its [book](../packages/capability/src/examples/cross-domain-briefing/capabilities/contacts/book.ts),
   and [site](../packages/capability/src/examples/cross-domain-briefing/capabilities/clinical/site.ts).
   Each write calls `project`, `markDeleted` or `remove` on its own unit. An
   [enquiry](../packages/capability/src/examples/cross-domain-briefing/capabilities/investors/enquiry.ts)
   is the type that declares `external_text`: an email a sender outside the
   app wrote in (`SEC-08`).
5. [Search](../packages/capability/src/examples/cross-domain-briefing/capabilities/search/search.ts),
   the one `defineSearch` call, the [registry](../packages/capability/src/examples/cross-domain-briefing/app.ts)
   that takes both search ports, and the
   [REST mounting](../packages/capability/src/examples/cross-domain-briefing/surfaces/rest.ts).
6. [Briefing types, playbooks and the pack capability](../packages/capability/src/examples/cross-domain-briefing/capabilities/search/pack.ts):
   the closed list of briefing types, one playbook each (the key kinds it
   starts from, the domains in scope, a token budget per section and one for
   the enquiries' cards, which never rank as the record a request names), and
   `assemble_pack`, which runs a playbook as its caller with no model call.
   A playbook's calls are read from the registry: each domain's
   [lists and link capability](../packages/capability/src/examples/cross-domain-briefing/capabilities/investors/firm-lists.ts)
   joins by declaring a key-kind filter or a given record, and each resource
   type's `packCards` beside its declaration renders a listed record as the
   card search returns.
7. [The briefings domain](../packages/capability/src/examples/cross-domain-briefing/capabilities/briefings/briefing.ts):
   `stage_draft` and `send_draft` (`defineDrafts`) over the app's
   [draft store](../packages/capability/src/examples/cross-domain-briefing/db/briefings/drafts.ts),
   and `write_briefing` (`defineBriefing`), defined where the composition
   root binds both model ports and the budget ledger. A draft is seen
   by its owner alone: the same registration and a policy on its table.
   [`erase_drafts`](../packages/capability/src/examples/cross-domain-briefing/capabilities/briefings/draft-erasure.ts)
   is the hard delete `erase_person` invokes, on a unit that commits first,
   for every owner's draft that cites the person or answers their address
   (`DATA-20`). The stored idempotency response of the `record_person` that
   made the person is not reached: the
   [prune job](../packages/capability/src/examples/cross-domain-briefing/jobs/prune-idempotency.ts)
   removes it at the end of its retention, and
   `ERASED_RESPONSE_WINDOW_SECONDS` is the window the app's deletion
   procedure states, 26 hours 10 minutes. A clinical site is
   `restricted` and reaches no prompt; its
   [sponsor](../packages/capability/src/examples/cross-domain-briefing/capabilities/clinical/sponsor.ts)
   is the clinical card a draft cites.
8. [Seed](../packages/capability/src/examples/cross-domain-briefing/seed.ts):
   loaded through the write capabilities, never into a table.
9. [Executable tests](../packages/capability/test/cross-domain-briefing.test.ts),
   the [journeys on a real server](../packages/capability/test/live/cross-domain-briefing.test.ts)
   (a firm's name answered from three domains, no clinical card without the
   clinical read scope, a removed membership hiding its cards on the next
   call, a pack for an investor's email over REST and MCP: each call
   audited as the user, a failing call named as a gap, a planted record id
   never looked up, and the briefing journeys with scripted model ports: a
   staged draft citing three domains for two model calls, one for a sender
   on record, no transaction held while a model answers, the spend cap, a
   citation outside the pack, a send only its owner confirms, an erased
   person gone from every draft, and their keyed create's stored response
   gone once the prune has run) and the [conformance checks](../packages/conformance/test/cross-domain-briefing.test.ts)
   the app is held to, `briefingTypesVerdict` and `playbookCallsVerdict`
   among them.

The package cannot import `@yourfriendaaron/runtime-pg`, so the registry takes
the search ports and the live test binds them. In an adopting app
`src/server.ts` binds `createPgSearchProjection` and `createPgSearch` directly.
With no embedder bound, search answers from the keyword leg alone and is a
read. The live test also binds the deterministic test embedder
(`createTestEmbedder`), the vector leg and the embedding fill, whose scheduled
job is `jobs/fill-embeddings.ts`: search then finds a record by a paraphrase,
and a clinical site, which is `restricted` and records no decision to embed
it, stays findable by keyword alone.

## Calendar connector: delegated OAuth stays app-local

Read the package-local
[connector module](../packages/capability/src/examples/calendar-connector/acme-calendar.ts)
beside its
[executable tests](../packages/capability/test/calendar-connector.test.ts).
It demonstrates the `CONN-02` boundary in one file: authenticated-user entry,
short-lived PKCE state tied to the kernel subject, code exchange,
encrypted-at-rest token rows, refresh, vendor error mapping, and
`getDelegatedToken(userSub)`, which only code in the connectors directory
names (`CONN-05a`): a capability calls a connector operation, and the
operation makes the vendor call. The vendor call is a `fetch` seam and the
tests retain no real secret.

In an adopting app place the module at
`apps/<app>/src/connectors/<domain>/acme-calendar.ts`. Supply its client secret
through the typed config accessor, its token and OAuth-attempt stores from that
domain's schema and runtime role, and a real authenticated-encryption adapter.
The interfaces and sealed-string test cipher do not prove key management,
database grants, or encryption strength. The calling capability, not the
connector, provides the `CONN-07` audit envelope through the fixed pipeline.

## Agent admission: an act vouched for by a recorded fact

`SEC-21` is held by adopter code, not by a package here. The inbox assistant
is its executable example. Read in this order:

1. [Admission check](../packages/capability/src/examples/inbox-assistant/admission.ts):
   the pure decision of which proposed acts run, which wait for a
   confirmation and which are refused (`SEC-21a` to `SEC-21c`). Its facts are
   the ids the conversation displayed this turn or the one before, the
   directory, and the user's own message.
2. [Domain](../packages/capability/src/examples/inbox-assistant/domain.ts):
   a turn records the ids it displays before the model reads anything, wraps
   every sender, subject, body and reply (`SEC-08`), admits each proposal,
   and stages one confirmation that lists exactly what would change and
   lapses on the user's next message.
3. [Capabilities](../packages/capability/src/examples/inbox-assistant/capability.ts)
   and [model port](../packages/capability/src/examples/inbox-assistant/model.ts):
   each act runs through `archive_message` or `forward_message` by
   `ctx.invoke`, with its own scope check and audit row; `confirm_acts` is
   `confirmed_by: "app"`; the model's reply is read through a closed shape.
4. [Executable tests](../packages/capability/test/inbox-assistant.test.ts):
   `SEC-21d` through the real invoker with a scripted model port: varied
   phrasing and other languages, a planted instruction, ids the app did not
   record, and wrapped output. The
   [README](../packages/capability/src/examples/inbox-assistant/README.md)
   draws the parts, a turn and the decision.

The example does not show calls a turn held past its move bound. Those stay
open to the next turn only, which admits exactly those calls whatever words
the user's assent takes.

## Timing relations: held windows and tick-driven jobs

Adopter code holds `ARCH-22`; `runJob` and `runSteps` log `OBS-05g`. No
example here scaffolds it: `ARCH-22a` and `ARCH-22d` belong in one timing
module with its own test, and `ARCH-22b` and `ARCH-22c` in the schedule and
its sweep, with a test of the plan.

## Not demonstrated

Visibility and row-level security appear in the cross-domain briefing alone,
because search checks them: under the reference threat model no app activates
resource visibility (`AUTHZ-10`), and no other example scaffolds it. The full
gate is the `ci` check; the focused checks are
`pnpm exec vitest run packages/capability/test/cross-domain-composition.test.ts packages/capability/test/postgresql-reference.test.ts packages/capability/test/cross-domain-briefing.test.ts`.
