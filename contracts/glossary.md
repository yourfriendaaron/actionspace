# Glossary

> Status: draft
> Governs: what a doctrine term means, or choosing the word for a concept

Each term has this one meaning everywhere in the doctrine.

**accountable**: the one person answerable for a piece of work, whoever its
executor is; never a cloud agent.
Not: assignee, owner, responsible.

**agent definition**: the versioned file that declares a cloud agent: purpose,
model, instructions, capabilities, triggers, authority modes, limits and
evals.
Not: agent config, blueprint, persona.

**agent ledger**: the kernel's one record of reservations and settlements of
agent spend, atomic across every bucket a reservation touches.
Not: budget table, wallet, meter.

**agent sandbox**: the isolated runtime where code a cloud agent writes runs,
with no credentials, declared egress and named secrets substituted only at
egress.
Not: sandbox (`SEC-28`'s, for the coding agent), container.

**agent task**: one durable unit of a cloud agent's work, from its trigger to
completion or handoff, under one authority mode; it may wait for days.
Not: session, run, job, workflow.

**agent turn**: one user message to an app's own agent and everything it
sets off: the context assembly, each model call (a round), each tool call and
the reply (`MCP-25`).
Not: chat, session, run, conversation.

**app**: one deployment unit (one API service, one database, one UI bundle,
one hostname) serving many domains.
Not: service, microservice, project.

**ask list**: the one list of what an agent holds back for a human, in
`WF-08`.
Not: approval list, escalation list, gated actions.

**assurance profile**: the level a mandate holds outward acts to: strict
(recorded targets, typed slots) or policy (declared rules and checks).
Not: risk level, trust tier.

**authority envelope**: the server-verified record of what a cloud agent may
do in one agent task; it travels with every call and only narrows.
Not: context, claims, permissions.

**authority mode**: where an agent task's authority comes from: on request (a
person's, within their access), mandated (a mandate) or own account.
Not: autonomy level, permission mode.

**briefing type**: one member of an app's closed list of request kinds.

**business operation**: one intended outward act, identified once so it takes
effect at most once whatever executes it.
Not: action, attempt, idempotency key.

**candidate packs**: an unmerged change packed one tarball per package, for
the adopter it is built for to try (`WF-29b`).
Not: release candidate, prerelease, preview.

**capability**: one named, typed, scoped, audited operation: the unit of
business logic, declared once and run through the one pipeline.
Not: endpoint, tool, action, handler, use case.

**card**: the short text a domain renders from one record: what search
indexes and what a caller reads.
Not: snippet, summary, preview.

**channel**: one way to reach a contact, sms, whatsapp, voice or email, with
one recorded address per contact.
Not: medium, transport, provider.

**cloud agent**: a kernel principal of its own kind doing model-driven work
through the capabilities people call, with a sponsor; not the coding agent
that builds the system.
Not: agent, bot, assistant, digital worker.

**confirmation**: the act by which a person completes an operation the app
will not complete alone: a session-attested click on an app surface, or the
host's tool approval. It is neither authorization nor the director's word
(`WF-08`).
Not: approval, consent, authorization.

**confirmer**: the person whose confirmation a staged act waits for; never the
cloud agent that staged it.
Not: approver, reviewer, signer.

**connector**: one domain's integration with a third-party service that holds
a delegated capability on a user's behalf (a mailbox, a chat workspace, a
calendar). A model client is not one.
Not: integration, adapter, client, plugin.

**consent**: a contact's recorded answer, per channel and purpose: opted in
with evidence, opted out, or absent, which refuses.
Not: permission, preference, subscription.

**contact**: a person outside the kernel the organisation records and may
message or hear from, identified per channel.
Not: guest, external user, customer.

**contact message**: a message an app sends a contact over a channel, staged
as an outward effect and dispatched under the contact's consent.
Not: notification, outreach, SMS.

**contact message kind**: one declared sort of contact message: channels,
purpose, data-class ceiling, time to live and renderers.
Not: template, message type.

**context index**: a user's likely targets (coming events, recent threads,
open deals) that an app's own agent reads at context assembly into its prompt
prefix, so it stages without a lookup round (`MCP-30`).
Not: cache, digest, summary.

**dashboard**: a set of panels declared in an app's code, each one metric
shown as a stat tile, chart or table over a preset period, that a person
opens as one page and an agent reads through `describe_dashboard`. Never
composed by a user at run time.
Not: report, board, workspace, view.

**departure**: an adopter's recorded decision that differs from a core rule,
citing the rule's id and kept in the one home the checker reads.
Not: exception, waiver, deviation, override, ADR.

**derived erasure**: a domain's `erase_derived`, the capability that takes
away what was made from an erased record (`DATA-20a`).
Not: cascade delete, cleanup job.

**developer credentials file**: where a tenant-connected local environment's
secrets sit on a developer's machine; the file `SEC-20a` binds.
Not: local secret file, developer values, env file.

**disclosure label**: the statement, carried by agent-produced text a
contact reads or hears, that an automated agent produced it.
Not: watermark, AI badge.

**display**: a shared screen an admin enrolls at the kernel as a `service`
principal and grants app roles like a person; it holds only the read scopes
those roles give, never writes, and has no local user row.
Not: kiosk, screen, device.

**do-not-contact**: a contact-wide refusal of every channel and purpose.
Not: blocklist, suppression.

**document template**: code in a domain that renders a document from typed,
escaped slots filled from recorded fields, and marked slots for agent text.
Not: mail merge, form.

**domain**: one business area inside an app, owning one schema, its database
roles and the prefix of its audit actions (`ARCH-02`).
Not: app, module, service, bounded context, feature.

**embedder**: the port that turns text into a vector, bound per app to a
model client or a local model.

**erasure path**: a capability that removes a record for good (`DATA-20`).
Not: purge, delete endpoint.

**execution profile**: what a harness reaches beyond the capability pipeline:
tools, network, credential destinations, storage, retention.
Not: sandbox config, runtime policy.

**eval case**: one seeded world, its triggers and the outcomes expected of an
agent definition.
Not: test case, fixture.

**eval runner**: the in-process driver that runs eval cases round by round on
simulated time with tools answered from the case's world.
Not: harness, simulator.

**executor**: whoever carries out a piece of work: a person or a cloud agent.
Not: assignee, worker, delegate.

**external agent**: another organisation's cloud agent, or an MCP client
running with no person approving its calls (a scheduled, triggered or
cloud-hosted run), admitted as its own principal.
Not: partner agent, remote agent.

**file reference**: the id, `fref_` and 32 hex digits, that names one file
taken in through file intake until a record holds it (`MCP-33`).
Not: file id, attachment id, upload id, stored file.

**fleet**: a named list of active cloud agents of one agent definition that
one mandate covers, fixed when the mandate is signed.
Not: pool, swarm, group.

**four-eyes**: a capability's declaration that its staged act takes a
confirmer other than the requester.
Not: dual control, two-person rule.

**generated document**: a stored file a document template rendered, with
lineage to its sources; generating it is never outward.
Not: export, report.

**grantor**: the person who signs a mandate or grants a cloud agent authority,
holding at least what is granted.
Not: owner, sponsor, delegator.

**handoff**: a cloud agent passing work to a named person with the ask,
findings, why it stopped and the step it recommends.
Not: escalation, transfer, ticket.

**harness**: the loop that runs a cloud agent's model and offered tools,
behind one interface; the native one is the app's own agent loop.
Not: runtime, framework, agent engine.

**host**: the MCP client application a person runs and watches (Claude
Desktop, claude.ai, Claude Code in a terminal), holding the model and asking
that person to approve each tool call that is not read-only. A call through a
host is the person's own act, made in their presence; the host's approval is
its confirmation. A client running with no person approving its calls is not
a host. The app takes a client as a host by its registration; it cannot see
the approval, and a person who turns approval off owns what the host then
does.
Not: client, agent, assistant, server.

**inbox**: a person's one list of what cloud agents wait on them for, each
item with a deadline.
Not: queue, approvals list, task list.

**ingested external text**: any text whose words the app neither recorded as
its own fact nor received as the user's own typed input: third-party content
and model output, which stays external when copied from a draft.
Not: user content, untrusted input, external data, content.

**interaction**: one question an app's agent puts to a person, such as which
of two messages they meant, kept by the server with the answers it allows
until one comes back or a newer message replaces it.
Not: prompt, form, dialog, card.

**interaction surface**: what the person sees and answers: A2UI 1.0
messages the server composes from an interaction or a staged act and the
app's own records, within its catalog (`DSN-30`). Not a
surface of the registry.
Not: widget, card, UI, screen.

**kernel**: the one app that integrates with the identity provider. It mints
the tokens every other app verifies and owns grants, the audit log and the
capability registry; it is not a service mesh, an event bus or a proxy.
Not: gateway, auth service, platform, core.

**key kind**: one declared sort of shared key with its normaliser (email,
email domain, registry id, place, product code). An app adds kinds by
declaration.

**learning**: a write of text the app itself derives: an inferred preference,
style or voice. The test is where the words came from, not the kind of
record: text a caller supplies, typed by a user or sent in a host's
arguments, stored as given, is a plain write. A draft staged for its user's
confirmation is not learning.
Not: preference write, personalisation, memory, training.

**lineage**: the records a derived record was made from, recorded by the
runtime and followed by an erasure to remove it.
Not: provenance, citations, sources.

**link capability**: a list capability that returns the records related to a
given record or shared key.
Not: join, traversal.

**list capability**: a capability that returns many records rather than one
(`API-10`, `DATA-10`).
Not: query, index, collection endpoint.

**local stand-in**: an adopter's own code that does what a core piece
should, kept until a release ships that piece and the stand-in's tests pass
against it (`SCOPE-01`).
Not: shim, polyfill, seeded stand-in.

**maintainer**: the optional person who configures and operates a cloud agent,
separate from its sponsor.
Not: owner, admin, operator.

**mandatable capability**: a capability that declares a mandate_policy (a
bounds schema, a deterministic evaluator returning within or outside and the
amounts to reserve, and a bounds comparison); only these run mandated.
Not: autonomous capability, pre-approved action.

**mandate**: a signed, immutable, expiring grant of standing authority to one
cloud agent or a fleet, with typed bounds; revoked and replaced, never edited.
Not: policy, standing order, allowance.

**metric**: a read capability returning an aggregate over the records the
asker may see: a value, or a capped series by time bucket and one declared
dimension. It is not a list capability.
Not: measure, KPI, report, query.

**metric subscription**: a user's standing request to be told about one
metric, on a schedule or when it crosses a threshold.
Not: alert, digest, watch.

**mitigation authority**: the cleanup acts a mandate authorises up front for
an act it covers, run on that act's target under a version check and
surviving pause and expiry.
Not: rollback, compensation, undo.

**model client**: the app's integration with a model provider under the app's
own credential, acting on no user's delegated grant. It is not a connector.
Not: connector, integration.

**model probe**: a test that runs an app's real prompt and offered tools
against the real model, its key reaching that one test process alone.
Not: live test, eval, benchmark.

**notification**: the system telling a user that something concerns them,
delivered outside any request of theirs. A message passes between users and
an alert pages an operator (`OBS-11`); neither is a notification.
Not: message, alert, notice, email.

**notification kind**: one declared sort of notification an app stages, listed
by each capability that stages it.
Not: notification type, template, event, category.

**orchestrator**: an agent task that starts worker tasks.
Not: parent agent, supervisor.

**pack**: the ordered, capped set of cards a playbook hands to the model.
Not: context, results.

**parking list**: the one place per epic that holds, one line each, what a
build noticed outside its bead and below the ship floor. It is read between
outcomes and never blocks the epic.
Not: backlog, follow-ups, todo list, deferred beads.

**parity**: the property that surfaces sharing the app's model and the app's
confirmation offer the same capabilities by construction, never by
per-surface code. The host's surface differs because the host holds the model
and the approval.
Not: feature parity, equivalence, same tools everywhere.

**payable record**: the app record a money movement's amount, currency and
counterparty are read from, and on which it is keyed so it moves at most once.
Not: invoice (alone), bill, source document.

**payee**: a party an app may pay, recorded by a person with a rail, a
currency, a vendor-held instrument reference and a details hash; the only
destination a payout reaches.
Not: beneficiary, recipient, vendor.

**payment link**: a single-use, expiring vendor-hosted page through which a
payer pays one fixed amount to the app.
Not: invoice, checkout, payment request.

**payout**: money an app sends to a payee through the payment port, at most
once per payable record; final, with no refund.
Not: transfer, disbursement, payment (alone).

**people directory**: an adopter's optional lookup of people by name, for the invite field.
Not: address book, user search.

**playbook**: the declared plan that answers one briefing type.
Not: workflow, chain, agent plan.

**presigned link**: a store URL signed for one object and one method with a
bounded lifetime, issued only by a capability. Whoever holds it can use it.
Not: signed URL, share link, download URL.

**quality eval**: a measured run of an agent definition's eval cases against
declared thresholds.
Not: test, benchmark.

**ranking leg**: one ordered candidate list that search fuses.
Not: retriever.

**ref**: a short token an app's own agent's model reads and writes in place of
one long external id, to spend few output tokens; only the model sees one
(`MCP-28`).
Not: alias, handle, short id.

**requester**: the person whose request starts an on-request agent task,
whose authority bounds it and who is accountable for it.
Not: asker, initiator, owner.

**search**: the one capability per app that returns ranked search entries
across its domains (`CAP-20`), and the domain that owns it. A list capability
is never called a search.
Not: query, lookup, find.

**search entry**: one row of an app's search table: the indexed text of one
record, or of one chunk of a long one.
Not: document, index row.

**seeded stand-in**: the kind of local environment that reaches no tenant:
whoever signs in and whatever it holds was made by the seed. `WF-22` sets
it out.
Not: fake stack, mock environment, imitation.

**shared key**: a pair of key kind and normalised value a record declares,
equal for the same real-world thing in every domain.
Not: foreign key, external id.

**ship floor**: the severity a spec's Standing decisions say blocks shipping.
A finding below it is fixed in place or parked; a security or data defect and
a broken journey are always above it.
Not: release bar, blocker threshold, quality gate.

**sign-in file**: cookies and origin storage captured after a sign-in, so the
one freshly launched test browser it is written for opens one app already
signed in (`WF-23`).
Not: auth file, storage state, session file, cookie jar.

**sponsor**: the person answerable for a cloud agent's purpose and lifecycle;
sponsorship grants no authority.
Not: owner, manager, creator.

**stable release**: the semver packages each merge to `main` publishes under
npm tag `latest`.
Not: GA, production release.

**staged act**: an act the app recorded for confirmation, by its user or, for
a four-eyes capability, by its named confirmer, and holds open until it is
confirmed or withdrawn or it lapses, shown as the list of exactly what would
change. One may hold a batch. A host's call is never staged (`MCP-15`).
Not: card, pending action, proposal, draft.

**stored file**: a metadata row in the owning domain's files table plus the
object in the store that holds its bytes, governed by the record it belongs
to.
Not: attachment, upload, blob.

**surface**: one projection of the capability registry to a kind of caller:
REST, MCP, the app's own UI adapter, jobs, CLI. A browser UI without its own
adapter is a client of REST, not a surface.
Not: endpoint, channel, interface, frontend, transport.

**system metadata**: facts the app itself generated or validated: its ids, its
timestamps, a value checked against a closed set. Anything the sender or the
content declares is not until validated against a closed set, a
sender-declared attachment content type included.
Not: headers, envelope fields, message metadata.

**tenant-connected**: of a local environment, wired to an actual tenant
rather than to invented people and content (`WF-22`, `SEC-20`).
Not: real-tenant, live local, production-like.

**transcript store**: the owning app's rows of an agent task's model turns
and tool results, which its workflow history names by id only.
Not: chat log, history.

**trigger**: a recorded, deduplicated event that starts or resumes an agent
task.
Not: event, hook, signal.

**upload ticket**: a short-lived secret that lets a host's code sandbox send
one declared file to the app, once (`SEC-29a`).
Not: presigned link, upload link, upload token, upload URL.

**walk**: a read-only browser test titled `@walk` in an app's browser tier
that proves one pass item before any item is driven by hand (`WF-23`).
Not: smoke test, script, recorded flow.

**worker task**: an agent task an orchestrator starts under an envelope
narrowed from the orchestrator's.
Not: sub-agent, child agent, subtask.
