# Architecture guide

> Tier 2 guide · companion to `contracts/architecture.md` · Status: stable
> Governs: a structural decision: a new dependency, infrastructure primitive,
> pattern, or app

Why the structural rules are shaped the way they are. The rules live in the
contracts; this file cites them by ID. The premise and principles are
`PHILOSOPHY.md`.

## AI is the routine author and reader

The argument is `PHILOSOPHY.md` "AI is the routine author and reader"; the
rules it gives:

- **`ARCH-13`.** Two valid answers is the worst state: an agent picks one at
  random and justifies it convincingly.
- **`ARCH-04`.** The compiler and the schema validator are the review that
  always runs.
- **`ARCH-14`.** The agent reads *what*; it cannot read which threat a check
  guards, and its instinct is to delete code that looks unused.

## The layered architecture

`STACK.md` has the diagram and the picks. The essential property: **a surface
reaches the domain only by invoking a capability.** No path runs from an HTTP
handler to a repository. That one constraint gives parity among the surfaces
that share the app's model and confirmation (`MCP-15`), one authorization gate, one audit path, the agent catalog, routes and CLI generated
from the registry, and a public surface reviewable as one diff: the registry
snapshot (`CAP-14`). Otherwise each is a policy enforced by
review, at a success rate that declines with fatigue.

## The kernel

`contracts/architecture.md` "The kernel" says what `apps/kernel/` owns. Build
stages: `guides/kernel-runsheet.md`.

**One app, not four services.** Separate services multiply deploys, databases,
secrets and rotations; an agent cuts the authoring cost, not the coordination
cost. One app ships a change to authorization and audit as one merge and one
rollback unit. Split only on measured pressure (§"What we explicitly defer").

**Why a kernel at all.** Without one, each app registers with the identity
provider and drifts, each becomes its own token issuer so revocation means
remembering several places, and a correlation id crossing two apps has nowhere
shared to land. Those costs are observed; the rest of a full kernel vision
(organizational modeling, an event bus, a lifecycle manager) stays deferred
because nothing equivalent is.

**Buy authentication, build the authorization server.** "Identity" is two
jobs. *Who is this human?* is bought: every company served already runs a
provider enforcing single sign-on and MFA, and building it means storing human
credentials, the largest defect surface in web software. *Which app may this
principal reach, with which scopes, under whose delegation?* is built: no
vendor sells the registry, the audit envelope and the delegation chain as one
thing, and that they are one thing is the platform's value. The shared word
makes people err both ways, cutting the authorization server because "identity
is solved" or building authentication because "we already build identity"
(`guides/security.md` "One identity provider").

**Runtime touchpoints stay off the request path.** An app talks to the kernel
to verify JWTs against JWKS, post audit envelopes, publish its registry on
deploy, obtain a service token for an outbound call it chose to make, and read
the freeze state. None is a synchronous round trip an ordinary request pays:
JWKS is a cached key set and the freeze is read through a bounded cache
(`AUTHZ-08`), so a kernel outage degrades the kill switch's
freshness instead of becoming a platform-wide outage. The kernel is on the hot
path for login and deploy only, and drifting onto the request path is an
architectural regression.

**The outbox keeps audit off the request path** (`AUD-10`). The price is a
central log that lags by the drain interval, and a stalled drain is invisible
from the console, so the app watches the age of its oldest undelivered row
and its quarantine backlog.

## What counts as an app, and what counts as a domain

`ARCH-02` defines an app. A domain is a coherent operational area
owned by one business function: relationship management, reporting, workflow
tracking, an ingest pipeline, an agent-callable workflow. Each app's README
names what it does, which domains it holds, and
any deliberate divergence from this guide.

**A second domain is a schema in an existing app**, until its blast radius
stops matching its neighbours' (the extraction trigger in
`contracts/architecture.md` "Hardening triggers"). The kernel stays
single-domain because identity, signing keys and the audit log share a blast
radius with no business domain.

**Before adding either, run the filter** (`contracts/architecture.md` "Before
adding a new app"). The cheapest software is the software not written; a
vendor that genuinely fits is far cheaper than software that drifts; and a
structural mistake is paid for forever, a question once.

**One monorepo** (`ARCH-03`). Deploy, database and auth boundaries are per
app; a repository boundary buys nothing at this scale and costs atomic
cross-app refactors.

**PostgreSQL is not an adapter choice** (`ARCH-06`). The doctrine depends on
schemas, roles, transaction-local settings, row-level security and `FOR UPDATE
SKIP LOCKED`; another engine is an amendment.

## Shared packages

`packages/` holds what earns extraction (`ARCH-10`): "we'll extract it at
three" is how three subtly different definitions appear.

What each package holds: `README.md` "Packages".

An adopter adds packages on the same trigger (shared primitives, domain nouns
two apps use, connector code a second app needs), consumed by workspace
reference with no publishing or version pinning, so a change reaches every
consumer in one proposal.

Before asking for a dependency word on an external provider, read
`guides/platform-adapters.md` "Optional providers": a provider evaluated there
carries its terms, and the word is per context (`WF-08`).

## Inter-app communication

`SEC-13`, `IDN-01`. A stable public identifier (`ARCH-07`) decouples
cross-app lookups from coordination.

**No database shortcut** (`DATA-01`). A second domain is a schema in the same
app (`ARCH-02`), so the read a cross-app role would serve is already local. A
read that still wants a shortcut is evidence about the boundary: the two
domains belong in one app, or app A should expose a capability. Inside the app
`CAP-02`'s path is the one with the gate and the audit row.

**What holds the in-app boundary, and its limits.** The runtime cannot see the
grants behind the handle it asks for, and an implementation ignoring its
arguments returns an all-domain handle. `no-cross-domain-import`
and `no-cross-domain-dependency` cannot classify a flat layer tree or an alias
naming no domain path (`guides/enforcement.md`). A layer is not a proof.

## Background work

`ARCH-23`. Start with a
Postgres job table and the platform scheduler (`FOR UPDATE SKIP LOCKED`):
durable, queryable, transactional with the business write. Move to a hosted
queue on its trigger (`contracts/architecture.md` "Hardening triggers").

`ARCH-24`: a cron that stops is noticed; a queue that silently swallows
failures is not.

`ARCH-22k`: a run has a budget (`ARCH-22e`), so a queue taken oldest first
lets one user's bulk action fill every run while everyone else's work
waits. Turns by user bound each user's wait by the number of users with work
due, not by the size of the largest backlog. The rule fixes the selection
order only; a shared runner that implements it waits until a second app's
workload shows what varies between apps.

## What we explicitly defer

Every deferral names a reverse trigger. Adopting one speculatively is
forbidden; keeping the shortcut after its trigger fires is a defect. "We might
need it eventually" is not a trigger.

| Pattern | Why deferred | Reverse when |
| --- | --- | --- |
| **Microservices / per-feature splits** | Operational mass, no benefit; an app is already the service boundary. | The extraction trigger fires (`contracts/architecture.md` "Hardening triggers"). |
| **Own container orchestration** | The host already runs, scales and monitors the workload. | A need no managed platform meets. |
| **Multi-service kernel** | No operational pressure (§"The kernel"). | Measured pressure on one concern: release cadence, audit volume, an identity runtime. |
| **Attribute-based access control, a policy engine, a central relationship service** | Every within-app requirement a small company meets is a relationship the domain already stores (`AUTHZ-10`–`AUTHZ-13`). | A rule that must change at runtime with no deploy, a second tenant with different rules over the same code, or a relationship that crosses apps. |
| **App lifecycle manager** | Git plus the deploy platform already is one. | Never, realistically. |
| **Polyglot runtimes** | One language is a strength for agent authorship; hosted APIs cover machine learning. | A workload impossible in the primary language. |
| **Service mesh / mTLS sidecars** | Public HTTPS, bearer JWT and an edge proxy suffice and are more observable. | A compliance regime requires it in writing. |
| **Read replicas, sharding, CQRS** | One indexed Postgres outlasts any internal workload. | The signal `guides/scale.md` gives each: a replica when read capabilities hold the primary's CPU above 70% after the instance is sized (M3); a separate read store when a cross-app trend question or scan-heavy reports evict the request path's cache (M4); sharding when one writer's limits remain after a domain is extracted (M6). |
| **Event sourcing** | One indexed Postgres outlasts any internal workload. | Measured, sustained pressure. |
| **External cache as dogma** | An in-process cache is fine where it has a correct cold path (`ARCH-21`). | Cross-instance coherence is required. |
| **A reranking leg** | Fusing the keyword and vector legs by rank position answers the golden set. | The set holds cases both legs retrieve and no weight orders. |
| **A connector leg** | Records are projected at write; a call to another system per search adds latency, spend and a failure mode. | A source the app may not copy, or one that changes faster than ingest projects it. |
| **A resource type for per-user facts and episode summaries** | It stores text the app derives, which is `learning` with its own controls. | Users restate the same context across sessions, measured. |
| **Query rewriting** | One extraction call already reads the request; rewriting adds a model call to every search. | Golden-set misses traced to the request's wording, not to what is indexed. |
| **A model-maintained wiki** | Model-written pages copy records and go stale unseen; a pack is assembled from records at the ask. | A repeated question whose answer spans more records than a pack holds. |
| **GraphQL / RPC-only transports** | Client-driven query shaping is not an internal-tool need, and both cost the agent surface. | An external consumer requires it contractually. |

## The hardening path

A shortcut is admitted to `contracts/architecture.md` "Hardening triggers" only
if **all three** hold:

1. **The day-one cost is real**, expensive enough that paying it before you
   know you need the thing is a bad trade.
2. **The retrofit is cheap**: additive, behind a preserved seam, with no data
   migration and no coordinated credential change.
3. **You might never need it.** If you certainly will, deferring is scheduling
   a defect.

A shortcut failing any test is a defect with a date and belongs in "Day one,
non-negotiable". Most fail test 1 or 3: with the contracts written, the
expensive decisions are paid for, and what remains is hours of setup whose
retrofit is a migration under pressure. With no human reading every change, a
gate that lags is decay at full speed. Examples:

- **Committed migrations** (`DATA-03`): one file per change, against
  baselining a live database and losing the history on the day you need it.
- **The full gate**: agent authorship cannot treat contract enforcement as a
  later concern; the registry snapshot test lands with app #1's first
  capability (`CAP-14`, `ADOPTION.md` "Week 2+").
- **The monorepo**: a few lines of workspace config now, against moving git
  history and rebuilding CI while starting app #2.
- **The database role split** (`DATA-05`): one `role-split.sql` now,
  against a coordinated credential rotation across every environment later.

**The list is a list of permissions.** An agent under pressure reads a table
of sanctioned shortcuts as one. Keep it short, and apply the three tests in
writing when adding a row.

## The capability contract: rationale

Rules: `contracts/capability.md`.

### Why a registry and not a service layer

A disciplined service layer gets most of the way, and formalizing one into this
shape is the migration. The registry is data, so the platform projects
surfaces from it and diffs the public surface mechanically (`CAP-14`). A
service layer is a convention; a registry is a fact a test can read.

### Defaults

A descriptor states what only its author knows and `define()` derives the
rest. Every default derives from a declared field, is resolved once, and is
written to the snapshot, so a moved default is a reviewable line. Each fails
closed:

- **`CAP-17`.** The annotation that says an operation reaches outside or is
  hard to reverse also says how much damage it does per minute. A rate limit is the half of the kill switch that works
  unattended, while revocation waits for a human (`DATA-17`). The bucket is per
  acting principal: platform-wide, one busy job starves every caller; per
  address, internal callers share egress.
- **The create's concurrency opt-out** (`CAP-22`). A create has no prior
  version. Anything else declares its stance, because a lost update moves no
  snapshot and fails no gate; the opt-out exists because an unresolvable `409`
  can be worse than last-write-wins.
- **`audit_action` from `resource_type`'s domain** (`CAP-09`). One app serves
  many domains and the envelope already carries `app`; the tool name keeps the
  app because an agent host addresses a deployed service.
- **Surfaces** (`CAP-15`, `CAP-25`). The descriptor states the fact and the
  surface follows (§"The agent surface contract: rationale", `MCP-15`), so an
  author never keeps a surface list in step with what a capability does, and
  the matrix shows the fact behind every cell.
- **`failure_states` empty, `rest.success` from the method, lifecycle
  `active`.** The ordinary case for each.

### Fields the descriptor does not have, and why

- **No `long_running` flag** (`CAP-08`): `ARCH-21` forbids the durable
  resident execution that would give it meaning.
- **No `"natural"` or `"none"` value** (`CAP-23`): neither would change what
  the pipeline does.
- **One schema library** (`CAP-06`): Zod projects every constraint the
  platform uses; a second one is two dependencies and a second schema
  language.
- **No preconditions or postconditions** (`CAP-21`) **and no risk tier**
  (`CAP-25`): a declared rule nothing executes, or a field derivable from
  `data_class` and `side_effects`, restates something else and goes stale.
- **No per-operation major version** (`CAP-24`): two live handlers through
  runtime, adapters and catalog cost more than deprecate-and-replace, which is
  a major version with worse ergonomics and no compatibility check: the
  accepted cost.
- **No `Deprecation` or `Sunset` header** (`CAP-24`): both carry a date (RFC
  9745, RFC 8594) and the descriptor has none; adding them needs a mandatory
  `sunset` field.

### Why input objects are closed

A typo'd filter that quietly returns everything is a data-exposure bug
(`API-12`), and `z.object()` strips an unknown key rather than refusing it. A
refinement rejecting unknown keys vanishes from `z.toJSONSchema()`, leaving the
tool schema and snapshot weaker than the validator; `z.strictObject()` refuses
and projects as `additionalProperties: false`. Outputs stay open: a new column
never turns a working read into a `500`.

### Spend caps

An agent with a standing credential can spend money in a loop with no attacker
and no bug, only a retry, so the cap is mandatory (`CAP-18`). Provider-reported usage is the only count; an
estimate over input length misses the output and the retry. The ledger is
written at step 7b too, because `DATA-14` moves a model call into a
post-commit effect; without that every cap bounds nothing. A ledger failure
there is logged, not raised: raising reports an error for work that happened
and invites a re-send. The per-principal ceiling is a shared bucket, which
`CAP-17` refuses only platform-wide; this one holds one principal's own spend.

### The pipeline's order

Admission runs after authorization because limits are per principal: step 3
must know whose bucket it is, and a caller who fails step 2 must not drain
somebody else's. The freeze is read at invocation, not carried in a token,
because a switch whose latency is the token lifetime is not a kill switch. The
batch bound is the one `429` a wait does not fix, so its detail says to split.
Deduplication placement is in §"The API contract: rationale" (`API-13`).
Lettered steps (`4a`, `7b`) keep the numbered labels other rules cite stable.

### Granularity

Each split test (`CAP-20`) names something declared once per capability, so
an operation failing one is one declaration standing in for two. The rule removes capabilities and scopes:
six field setters with six scopes collapse into one named intent.

## The data contract: rationale

Rules: `contracts/data.md`. `DATA-01` is in §"Inter-app communication";
`DATA-03` and `DATA-05`'s day-one timing are in §"The hardening path".

- **Forward-only (`DATA-04`).** A down migration is a script nobody tested on
  real data, run when you are least able to reason.
- **Per-invocation handles (`DATA-05`).** A handle chosen at startup holds
  every domain's grants for every request, and a read-only declaration on a
  writable handle is an honour system.
- **Migration direction and expand/contract (`DATA-06`, `DATA-07`).**
  Deploying before an additive migration queries a missing column; migrating
  before a removal breaks running code; an in-place rename breaks every
  instance still on the old version for the length of the deploy.
- **Column choices (`DATA-09`, `DATA-10`, `DATA-13`).** The default `ON
  DELETE` is almost never the intended one. An unindexed filter fast at a
  thousand rows is an outage at a million, and the input schema names the
  columns. A database enum value takes DDL and locks; a check constraint is a
  cheap migration typed identically.
- **No external call inside the transaction (`DATA-14`).** The transaction
  would hold a pooled connection and a row lock for a vendor's timeout, and a
  rollback undoes the row but not the email. A result rides only `sent` (a
  failed call produced nothing, an unobserved one a guess) and commits with the
  outcome so a crash cannot separate them. A key that changes on retry is a
  second charge. Runbooks and reconciliation schedules are not preconditions
  (`DATA-14`).
- **Dry runs (`DATA-16`).** A copy of production is production data with
  weaker credentials, and a standing one goes stale; a fresh synthetic
  database proves the script's logic and holds nothing to leak.
- **Production access (`DATA-17`).** The work is done through agents, and a
  rule forbidding the normal case gets worked around quietly. Git, deployment
  and job records are the history; a separate register drifts from them.
  Standing access that cannot be revoked in one action is a permanent grant.
- **Backups and retention (`DATA-18`, `DATA-19`).** Recovery objectives chosen
  before an incident are chosen; during one they are whatever the
  configuration gives. "Retention later" becomes "we cannot answer a deletion
  request".
- **Erasure (`DATA-20`).** The audit log cannot be deleted from (`AUD-02`) and
  holds no record text (`AUD-16`), so a hard delete removes the last copy.
- **Row-level security (`DATA-21`).** `SET LOCAL` dies with the transaction,
  so it survives transaction-mode pooling and never leaks into the next
  request. The migration owner is exempt by ownership, one more reason its
  credential never reaches the app. Policies run per row, hence the index
  requirement.

## The API contract: rationale

Rules: `contracts/api.md`.

- **`API-04`.** Plural nouns plus methods, with domain actions as exceptions,
  pushes toward create/read/update/delete per resource and so a scope and
  audit action per resource per verb (`CAP-20`). An intent's last segment names
  what the request acts on and leaves the method to say what it does.
- **`API-09`.** The correlation id joins logs, errors and audit rows. The cap
  stops a caller pinning an unbounded string onto every row and log line while
  leaving room beyond the ids the platform mints.
- **`API-11`.** A top-level array cannot gain a field without breaking every
  consumer, and several agent-protocol validators reject one.
- **`API-12`.** Paging is server-side, so sorting must be too; closed inputs
  are §"The capability contract: rationale".
- **`API-13`, a pipeline stage.** A key-to-response map in the HTTP adapter is
  business logic in a surface (`CAP-02`) and deduplicates one surface, while
  agents, jobs and the CLI are what retry unwatched. Keying on the acting
  principal stops a guessed key reading another's response; hashing input and
  effective principal stops a reused key replaying a different question's
  answer. The claim commits first so the concurrent request sees it;
  completion commits with the business transaction so a crash cannot lose it.
  The lease frees a dead holder's key; the claim token stops a superseded
  holder overwriting the new claim. After validation, a malformed request
  never burns a key.
- **`API-17`.** Internal callers share egress addresses, so per-IP limits
  punish the wrong callers. A `503` from an unreadable control plane has no
  other signal; its retry hint is the soonest the answer can differ, the
  freeze cache bound (`AUTHZ-08`), a floor rather than a prediction.
- **`API-19`.** The path is what a proxy routes on, a log records and a person
  reads from a ticket; a body field outranking it would let `PATCH
  /v1/firms/frm_7` act on `frm_9`. A collision is resolved, not refused,
  because clients echo the URL's id in the body. Schema-driven coercion keeps
  one strict input schema across REST and the CLI; without it an author
  loosens the schema to accept strings, and tightening it later is breaking.

## The agent surface contract: rationale

Rules: `contracts/mcp.md`.

- **`MCP-02`.** Several agent hosts enforce `^[a-zA-Z0-9_-]{1,64}$`, and agents
  memoize names. A tool name is not the audit action: one app serves many
  domains, and the append-only log would split history at a rename.
- **`MCP-03`.** An unannotated tool gets the spec defaults and looks like a
  hard delete, so hosts ask for approval on every call and people stop
  reading the prompts. Honest annotations keep the host's approval rare and
  meaningful: it is the confirmation for a destructive or outward act a
  present person asked for (`CAP-15`). `openWorldHint` marks ingested text as an injection
  vector without costing a read its read-only status.
- **`MCP-06`, `MCP-17`.** A bare `401` is a dead end: the client cannot find
  the authorization server. A hand-written metadata copy drifts from the issuer
  it names.
- **`MCP-07`.** Registering every tool and filtering at call time publishes a
  map of the app to a principal who cannot use most of it. Visibility is not
  resolved at list time: a relationship lookup per capability per list buys an
  advisory answer (`AUTHZ-10`).
- **`MCP-08`.** The SDK's own argument validation refuses before the callback,
  as a protocol error with no audit row.
- **`MCP-10`, `MCP-11`.** A tool returning every matching body multiplies an
  attacker's odds of landing a payload; a write echoing another tool's output
  is the injection path closing its own loop.
- **`MCP-15`.** An app surface and the host surface differ in who holds the
  model and who holds the confirmation. The host already has a model: a tool
  that calls the app's own puts a second one in the loop, which changes the
  answer the user was shown, couples the host surface to the app's spend
  (`CAP-18`), and, where the result is learned from, records the host's text
  as the user's preference, style or voice. The confirmation splits the same
  way: a session-attested click exists only on an app surface, a tool
  approval only in a host.
- **`MCP-16`.** A loopback server is reachable from every open page; ignoring
  `Origin` lets a page the user is merely viewing drive it.
- **`MCP-21`.** The specification deprecates dynamic registration for client
  metadata documents.
- **`MCP-22`.** An agent reads `-32601` as "that tool does not exist" and
  switches tools; an expected failure mapped to `internal_error` gets retried
  though it cannot succeed. The SDK's parser answers both body failures
  `-32700` with no envelope, hence `parseMcpBody`.
- **Versioning.** Agent clients cache tool lists and cannot move in lockstep,
  so the agent surface keeps deprecate-and-replace.
