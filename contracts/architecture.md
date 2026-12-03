# Architecture contract

> Tier 1 contract · Status: stable
> Governs: a new app, domain, dependency, queue, cache or infrastructure
> primitive; an app's declaration, or a shared file that lists apps
> (`ARCH-26`); a scheduled job, `tick`, or held window (`ARCH-21`, `ARCH-22`)
> Paths: `**/jobs/**`, `package.json`

Rationale: `guides/architecture.md`.

## The kernel

`apps/kernel/` is an ordinary, single-domain app (`ARCH-02`) that alone owns:

| Concern                 | What lives there |
| ----------------------- | ---------------- |
| **Identity**            | The only OIDC relying party. Mints asymmetric kernel-signed JWTs, publishes JWKS, runs token exchange for delegation. |
| **Authorization**       | Per-(user × app) role and scope grants; apps gate on JWT `scopes` (`AUTHZ-03`) with no request-time kernel call. |
| **Audit log**           | Append-only write API for every app's envelopes. |
| **Capability registry** | Apps publish descriptors on deploy; the kernel serves a per-user filtered catalog and the platform API index. |

Plus an operator console over all four. It never holds app domain data,
proxies traffic, acts as an event bus, orchestrates workloads, or terminates
ingress for others.

## Hard rules

1. `ARCH-01` · **Surfaces → capabilities → domain → persistence, strictly
   downward.** No arrow skips a layer or points back up: no surface reaches
   past the capability layer, and no business logic lives in a surface
   (`capability.md`). Below the surfaces every arrow stays inside one domain
   (`CAP-02`).
2. `ARCH-02` · **One app = one API service + one database + one UI bundle + one
   hostname, serving many domains.** Each domain owns one schema and its roles
   (`DATA-05`), and its own directory in `src/capabilities/<domain>/`,
   `src/domain/<domain>/`, `src/db/<domain>/`, plus `src/connectors/<domain>/`
   if it reaches a third party. Surfaces and the interface stay app-level
   (`ARCH-13`). **A second domain is a schema in an existing app, never a
   second app**, until the extraction trigger ("Hardening triggers", "One
   deployed app for every domain") fires; never split per feature, never run
   two apps on one database.
3. `ARCH-03` · **All apps live in `apps/<name>/` in one monorepo.**
4. `ARCH-04` · [advice] **TypeScript strict; Zod at every boundary.** No `any` on an
   exported symbol, no untyped external input, no untyped remote response.
5. `ARCH-05` · **The domain layer is pure:** no HTTP types, framework imports,
   request object, or environment reads; testable with no server running.
6. `ARCH-06` · **Persistence is PostgreSQL, reached by parameterised SQL.**
   Every value reaches a statement as a parameter (`SEC-06`). A name
   PostgreSQL cannot parameterise (schema, table, column, role) reaches a
   statement only through `assertIdentifier` or `assertTableName` from
   `@yourfriendaaron/runtime-pg`. PostgreSQL is fixed;
   provider, driver, pooler and transport are adapter choices (`ARCH-19`).
7. `ARCH-07` · **Use an industry-standard external identifier as the primary
   key where one exists** (a national provider number, an ISO code).
10. `ARCH-10` · **Shared types live in `packages/`.** When a second app
    references a shared entity, it moves to a package in that change.
13. `ARCH-13` · [advice] **One canonical place for each concern** (auth gate,
    configuration, crypto, database, capabilities, surfaces), the same in every
    app. A new class of thing gets a new top-level place.
14. `ARCH-14` · [advice] **Code that looks deletable but is not says so, and why**, in a
    comment. Trip-wire comments on security-sensitive files are the canonical
    case. A trip-wire says why the code matters and never adds an ask-list
    act.
15. `ARCH-15` · **No cross-app source imports.** Cross-app code goes through
    `packages/`, cross-app data over HTTP. Extract to a package, or duplicate
    with a comment on the intended divergence.
26. `ARCH-26` · **An app's identifier appears only under `apps/<app>/`.
    Shared code (the kernel, infrastructure, scripts, root config and root
    tests) learns which apps exist, and everything per app it needs, by
    reading each app's declaration, never by naming an app.** The
    declaration is `apps/<app>/app.json`, one per directory under `apps/`,
    the kernel's included: data, never an importable module (`ARCH-15`).
    Adding an app is a new directory under `apps/` and no edit outside it;
    a list of apps, a per-app table or a per-app block in a shared file is
    derived from the declarations when it runs, never written down. The
    kernel's directory is shared code; the kernel's identifier is the core's
    own word and stays free to use. Prose
    (`docs/`, `doctrine-local/`), the lockfile, `.beads/` and generated
    indexes may name an app; any other shared file that must is allowed by
    its path, with its reason.
18. `ARCH-18` · **A third-party service holding a user's delegated grant is
    reached through a connector** (`connectors.md`; never an identity provider,
    `CONN-04a`).
19. `ARCH-19` · [advice] **Vendor specifics live in `guides/platform-adapters.md` and
    `guides/agent-harness.md`, nowhere else in `contracts/`.** A rule states
    the requirement; the adapter states how a vendor meets it.
21. `ARCH-21` · **Every app runs on a serverless runtime.** No persistent
    process, local filesystem (temporary files included), sized machine, or
    SSH access. Background work is a scheduled drain; no long-running work
    inside a request; uploads stream to object storage (`DATA-23`); an
    in-memory cache has a correct cold path; migrations run in CI, never at
    runtime. The host may keep one replica warm, and the database pool one
    connection between calls, kept alive below the host's idle cutoff, its
    login credential cached until a margin before expiry
    (`guides/platform-adapters.md` "Database host"); the driver owns that
    connection and runs no app timer, so it is no long-lived socket under 21a.

    **21a.** **Nothing in an app's `src/` outlives the call that started it:** no
    interval, module-level timer, endless loop, scheduler, queue worker,
    worker thread, child process, watcher, long-lived socket or `LISTEN`.

    **21b.** **Every outbound call has an explicit deadline inside its
    caller's budget:** an identity endpoint, a database connect, another
    app, a vendor API, the model. It is retried at most once, on no answer,
    `429` or `5xx`, after any `Retry-After`, and only while the budget
    allows; a non-idempotent method, only where the target deduplicates the
    repeat. Each failed attempt logs `outbound_call_failed` with the method
    and a fixed target name, never the address (`OBS-09`). A shared
    credential cache never hands a caller a pending fetch without a
    deadline. HTTP goes through
    `fetchWithDeadline` from `@yourfriendaaron/capability`, a shared
    credential through its `createSingleFlightToken`. Lint:
    `fetch-with-deadline`.

    **21c.** **The agent-task worker is the one exception.** An app's agent
    tasks run as Temporal workflows in its own worker deployment, beside a
    self-hosted Temporal Server on separate databases of its Postgres
    instance. The worker serves no request and reaches business effects
    only through capabilities (`ARCH-23`, `IDN-14`). A task waits without
    holding compute or a lock and resumes after a crash or deploy at its
    last completed step. Every workflow-body change passes a replay check
    against recorded histories in CI. A history holds ids only: after
    `transcript-store-v1` (`patched()`), an entry holds kind, round,
    transcript id, tool name, operation id, act outcome, error code, wait
    seconds and fixed handoff reasons. Model turns and tool results are rows
    in the app's transcript store, with the task's read set as lineage
    (`DATA-25`); a row an erasure removed renders `[removed by erasure]`,
    and committed histories replay unchanged. Business records, tasks and effects
    stay with the app; identity, grants, envelopes and the ledger with the
    kernel.

    **21d.** **A full pool answers `503 service_unavailable` with
    `Retry-After` and logs `pool_exhausted`, never `500`.**
22. `ARCH-22` · **A window a scheduled job closes, and a job that calls a
    rate-limited capability, declare their timing relations, and a test holds
    them.** The scheduler is the host calling `tick` (`ARCH-21`), so its period
    is a schedule, not a promise. **Jitter** is the
    platform's lateness or earliness on one call: consecutive runs are closer
    together than the period by up to the jitter, and further apart by as much.
    **One missed run** is a skipped execution or a cold start that eats one
    whole period.

    **22a.** **A held or staged window states the scheduler it depends on.** A
    pull-back, a transmit or scheduling grace, a prepared card's expiry, a
    staged effect's recovery horizon, a lease: anything a scheduled job closes
    names that job's period and jitter. The window covers the period, plus the
    jitter, plus one missed run, so one late or skipped run never turns a
    pending act into a lost or expired one. A window that acts for a user
    when it closes, or ends their chance to act, also names the notification
    kind that tells them, and covers the notification drain's period, jitter
    and missed run plus their stated reaction time (`NTF-08`).

    **22b.** **A scheduled job plans its runs clear of a rate limit it can hit.**
    A job that invokes a capability under a per-principal limit (`CAP-17`)
    holds each run back until the limit's window plus a stated margin has
    passed since its last attempt. The margin is at least the jitter: "one
    pass per tick" is not "one period apart". The work stays owed and runs at
    the first clear tick.

    **22c.** [advice] **A refusal by the job's own limiter defers the run.** The job
    treats `rate_limited` from a limit it shares with no one else as "run at
    the next tick": no failure, no error-level line, no retry interval of the
    kind a failure takes. A refusal by an upstream or shared quota is a failure.

    **22d.** **Each relation is a named constant relation that a test asserts.**
    The period, jitter, windows, graces, limits and margins are exported
    constants (derived from the schedule declaration where one exists), and
    one app test fails when a change to any of them breaks a relation in
    `ARCH-22a`, `ARCH-22b`, `ARCH-22e` or `ARCH-22g`.

    **22e.** **A confirmed batch acts in the confirming request only up to a
    named bound, and drains beyond it.** The inline bound is a constant whose
    worst case fits the request's time limit. A larger batch's confirmation
    commits and answers at once, and the batch drains in scheduled runs: each
    run starts no new item past a run budget, and the budget plus one item's
    worst case fits the tick step's allowance. Each item records its own
    outcome, and the user sees each item's progress until every one settles.

    **22f.** **A throttle leaves the item owed.** An effect the provider
    refused with a throttle it proved it never acted on is never recorded
    `failed` (`DATA-14`): its row is released, due again after
    `Retry-After`, and the next run or the recovery sweep sends it. In-run
    retries are bounded and stay inside the run budget.

    **22g.** **Recovery never races an item's own delivery.** An item whose
    delivery is scheduled or running is held from the recovery sweep until
    that delivery's worst case has passed, and a run takes only items whose
    hold outlasts its own worst case. Claims are compare-and-set, so an
    overlap never acts twice.

    **22h.** **A job's environment equals its app's, outside a declared
    allowlist.** The job binds each name the app binds to the same plain
    value or secret reference, and no other name; the allowlist gives each
    exception a reason. The comparison never reads a secret's value
    (`SEC-02`). An app test holds it (`templates/job-parity.test.ts`) and
    the deploy reads it back on the host.

    **22i.** **A job's timeout exceeds its measured cold start with a
    margin.** The cold start is measured on the host, not assumed; the
    timeout covers it, the run's budget and a stated margin.

    **22j.** **A job that calls a model bounds what it selects.** It selects
    from a declared window of new arrivals, filtering before it limits; a
    backfill calls no model. Items exhausted in a known outage are
    re-armed by an audited capability, never a production database write.

    **22k.** **A run takes due items in turns by the user each acts for
    (`IDN-07`), oldest first within each.**

    **22l.** **Two runs of one job never claim the same subject at once:**
    a run leases each subject (`claimSubject`, `templates/job-claim.test.ts`).
23. `ARCH-23` · **A job is a caller of capabilities, never an implementation
    of one:** it obtains a delegated token, invokes, and records the outcome.
24. `ARCH-24` · **The jobs table holds failure state from its first
    migration:** attempt count, last error, failed-at.
25. `ARCH-25` · **An environment's connections fit its database server:**
    pool max times replicas, summed over its apps and jobs, stays within
    80% of the server's user-connection ceiling
    (`templates/connection-budget.test.ts`).

## Forbidden patterns

Adopting any of these needs an amendment to `guides/architecture.md` first:

- A host-specific API called from domain or capability code; bindings are
  injected at the composition root.
- Polyglot production runtimes.
- Microservices, service mesh, sidecars, mTLS infrastructure, or an agent-tool
  aggregator.
- Read replicas, sharding, CQRS, or event sourcing as the default storage model.
- An event bus as a runtime dependency; any cross-app transport but HTTP (REST
  or the agent protocol).
- Custom DSLs, meta-frameworks, or ORMs that hide SQL.
- Attribute-based access control, a policy language, or a central relationship
  service on the request path.
- Banning in-process caches or requiring an external cache for everything.

## Day one, non-negotiable

These exist before app #1's first commit: committed migrations
(`DATA-03`); the app owner and per-domain role split (`DATA-05`); the monorepo
workspace (`ARCH-03`); `packages/` with the capability runtime and wire
contracts; the jobs table (`ARCH-24`); the full gate
(`CAP-14`, `guides/enforcement.md`);
kernel-issued tokens for every programmatic call (`SEC-13`); an audit stance on
every capability (`CAP-09`); and synthetic seed data, generated and committed,
so routine work never reaches for production data (`DATA-17`).

## Hardening triggers

Do not reverse one without its trigger; do not
keep it once the trigger fires.

| Shortcut                     | Reverse when |
| ---------------------------- | ------------ |
| One deployed app for every domain | A domain holds a `restricted` data class no other domain in the app holds; or needs a hostname exposed to a party the rest is not; or a release of it is rolled back twice for a change in another domain. Extract that domain. |
| Flat authorization           | The first genuine differential within-app access requirement: amend the threat model, then activate visibility in the `AUTHZ-10`–`AUTHZ-13` shape. Never attributes. |
| No hosted queue product      | The jobs table's scheduled drain cannot keep up, or delayed delivery is needed at scale. |
| No analytics store           | The first cross-app trend question. |
| No event bus                 | Three or more apps need cross-app reactivity HTTP cannot serve. |
| No push channel              | A journey needs data inside 5 s. |
| One database, no scaling machinery | A measured signal in `guides/scale.md` fires: take that ladder's next rung, in order. |
| Per-app connector code       | A second app connects to the same third-party service: extract a package. |

Not a shortcut: quarterly deletion is a calendar entry scheduled on day one.

## Before adding a new app

Stop at the first yes: don't build it; buy it; a module in an existing domain;
a new domain in an existing app (`ARCH-02`); and only then a new app, when the
extraction trigger fires or it holds the kernel's concerns — after reading
`guides/new-app-runsheet.md`, before any code change.
