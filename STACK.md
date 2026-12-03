# The stack

> The recommended architecture and technology picks, with the reasoning, the
> alternates considered, and the tradeoffs accepted. The rules are
> `contracts/architecture.md`; the central primitive is
> `contracts/capability.md`.

Where a choice is close, the alternate and the tiebreaker are named. Where it
is not close, this says so.

---

## The mistake this stack exists to avoid

In a fused full-stack UI application, with server actions as the main way a
screen changes data, the unit of business logic is a UI event handler. Every
other caller of that operation (another app's REST call, an agent tool, a
nightly job, a CLI backfill) re-implements it or reaches around it, with
authorization, audit and validation applied unevenly. A written parity rule
enforced by review is the symptom.

Adding an API layer to a UI-first app produces a third parallel surface. The
fix is to invert: the operation is the unit, declared once, and every surface
is generated from that declaration.

---

## The target shape

```text
┌──────────────────────────────────────────────────────────────────────┐
│  SURFACES: generated from the registry, zero business logic          │
│        REST /v1/*        MCP /mcp        Jobs        CLI              │
│            ▲                                                          │
│     Web UI (SPA + BFF) is a client of REST                            │
└────────────────────────────────┬─────────────────────────────────────┘
                                 │  typed, in-process invocation
┌────────────────────────────────▼─────────────────────────────────────┐
│  CAPABILITY LAYER: the app's public API                              │
│  One capability = one named operation, declared once:                │
│    name · schemas · required scope · side effects · audit action     │
│  Every invocation runs the same pipeline: authenticate → authorize   │
│    → admit → validate in → deduplicate → execute → validate out      │
│    → audit and commit → dispatch staged effects → shape              │
└────────────────────────────────┬─────────────────────────────────────┘
┌────────────────────────────────▼─────────────────────────────────────┐
│  DOMAIN: entities, invariants, business rules. Pure: no HTTP, no     │
│  framework, no request object.                                       │
└────────────────────────────────┬─────────────────────────────────────┘
┌────────────────────────────────▼─────────────────────────────────────┐
│  PERSISTENCE: one Postgres per app, parameterised SQL, forward-only  │
│  migrations.                                                         │
└──────────────────────────────────────────────────────────────────────┘
```

A surface reaches the domain only by invoking a capability, and the UI never
reaches the database (`ARCH-01`). The pipeline's exact steps are
`contracts/capability.md` "The pipeline".

| Surface | What it is |
| --- | --- |
| **REST** | One generic adapter (`surfaces/rest.ts`): walks the registry, mounts each capability at its declared route, coerces HTTP in and out. |
| **MCP** | One generic adapter (`surfaces/mcp.ts`): emits tool descriptors from the registry and dispatches `tools/call`. No per-tool code. |
| **Jobs** | One generic adapter (`surfaces/job.ts`): cron and queue consumers invoke capabilities under a delegated identity. A job is a caller, never an implementation. |
| **CLI** | One generic adapter (`surfaces/cli.ts`): argv in, JSON out, for backfills and incident response. |
| **Web UI** | Your app's SPA, a client of the REST surface. Holds no business rules; deployed as static assets. |

---

## The picks

| Layer | Pick | Why |
| --- | --- | --- |
| **Language** | TypeScript, `strict` | The largest typed-language training corpus; types catch hallucinations at author time. |
| **Schema / validation** | Zod | One declaration gives static types, runtime validation and JSON Schema. The capability primitive depends on that. |
| **HTTP runtime** | Hono | Small, built on Web `Request`/`Response`, runs unmodified on serverless runtimes, no decorators or DI. See §"On the HTTP framework". |
| **Agent protocol** | MCP, generated from the descriptors | `contracts/mcp.md`. |
| **Database** | PostgreSQL | Relational store, queue, full-text search and job table in one engine. The driver is host-specific (§"Serverless is a constraint"); the SQL is not. |
| **Query layer** | Parameterised SQL (`ARCH-06`); Drizzle is a permitted choice | An ORM that hides SQL hides it from the agent too. |
| **Migrations** | SQL files, committed, reviewed, forward-only | `contracts/data.md`. |
| **Identity** | Your OIDC IdP → **kernel** → kernel-signed JWTs | Authentication is bought; the authorization server is built. The IdP answers "who is this human?" and no human credential is stored anywhere on the platform (`IDN-10`). The kernel answers which app, which scopes, how long and whose delegation, because nothing sells the registry, audit envelope and delegation chain as one thing. `contracts/jwt-claims.md`. |
| **UI** | React SPA (Vite) + TanStack Query + a thin BFF | §"The UI decision". |
| **Background work** | Postgres job table, drained by a scheduled trigger | `FOR UPDATE SKIP LOCKED`, transactional with the business write, portable across serverless hosts. Move to the host's queue on a named trigger. |
| **Object storage** | S3-compatible | Universal; never a proprietary blob API in domain code. |
| **Token crypto** | `jose` (WebCrypto) | Identical on every runtime; a Node-only JWT library pins you to one host. |
| **Testing** | Vitest, capability contract tests, registry snapshot | §"Testing". |
| **Observability** | One structured JSON logger (runtime-pg's `createLogger`) over a closed event catalog, keyed by `correlation_id`, plus error tracking and five alerts | What must be logged, the line's shape, and what pages a human: `contracts/observability.md`. The `correlation_id` join across logs, errors and audit (`contracts/errors.md`). |
| **Package management** | pnpm workspaces, one monorepo | Atomic cross-app refactors and one lockfile across the adopter's apps. The core arrives as the published `@yourfriendaaron/*` packages, pinned exactly at one version (`ADOPTION.md` "Install the packages and write what your tree holds"). |

### Deliberately not chosen

| Not this | Why not |
| --- | --- |
| **A full-stack UI framework as the app** | §"The mistake this stack exists to avoid". Fine as an API consumer; wrong as the home of business logic. |
| **NestJS** | Decorators and DI: an agent generates plausible wiring that silently does nothing. |
| **tRPC** | TypeScript-only, with no language-neutral description; agents are first-class callers here. |
| **GraphQL** | Client-driven query shaping internal tools do not need, at the cost of a per-field authorization surface. |
| **Encore and similar frameworks** | API-first, but a lock-in of framework and infra provisioning. The capability pattern gives the benefit in code you own. |
| **Prisma** | Its own schema language and a runtime that hides SQL. |
| **Redis, Kafka, NATS, a service mesh** | Deferred with reverse triggers (`contracts/guides/architecture.md`). |
| **Microservices** | The app is already the service boundary. |
| **A self-hosted identity provider** | A sized server with its own database (`ARCH-21` forbids it); token exchange belongs to the kernel (`IDN-04`); the client's tenant already enforces policy. |
| **An identity provider built into the kernel** | Password storage, resets and recovery for something every client already has. The kernel is an authorization server only. |

---

## Serverless is a constraint

**No app may require a machine you size** (`ARCH-21`). For bursty,
tens-of-users traffic, any sizing guess is wrong in both directions;
serverless removes the question.

| Constraint | Consequence |
| --- | --- |
| No persistent process | Background work is a scheduled drain, never a resident worker loop. |
| Bounded CPU and wall time | Enqueue and return a handle (`MCP-14`). Record your host's limits in the adapter. |
| No local filesystem | Uploads stream to object storage. |
| In-memory cache is a bonus | An isolate may or may not be reused; anything that breaks on a cold isolate is a bug. |
| No raw TCP assumptions | The database driver is chosen per host. |
| Migrations run in CI | Never at runtime; the migration role's credentials never reach the app. |

Your code is portable; your bindings are not. The Hono app, every capability,
the domain, the schema and migrations, `jose`, the job table and the
structured logs are fixed across hosts. The entry adapter, the Postgres driver
and pooling, the scheduler, the bucket binding and where logs land are chosen
per host and recorded in `contracts/guides/platform-adapters.md` (`ARCH-19`).

**The database is where "serverless" is most often a lie.** Many managed
Postgres offerings still make you pick an instance size. Prefer one that
scales to zero or autoscales, and record what you chose and its idle cost in
the adapter.

**On a container host,** `ARCH-21` still holds, but the platform no longer
enforces it: state held between requests works until a second replica starts.
Write that into the adapter, where an agent reads it. Two container-only
decisions get missed: a warm replica (a fixed monthly cost that removes the
cold start) and scheduler time zones (cron usually evaluates in UTC, so a
local-time job drifts with daylight saving unless it checks the wall clock).

---

## On the HTTP framework

Hono is a small web framework on the Web platform: a handler takes a `Request`
and returns a `Response`, so it runs on Workers, Deno, Bun, Node and Lambda.
It has no decorators, no DI container and no file-system routing.

**Agents barely touch it.** The framework contact surface is the generic
adapters in `src/surfaces/`, written once and frozen. Day to day an agent
writes descriptors and pure domain functions, which never import the
framework, so swapping Hono touches only those files.

**The weakness is corpus size.** An agent will reach for Express idioms
(`res.json()`, `req.body`, `next()`). Three things contain it: the wrong idiom
is a type error, not a runtime surprise; the surface files carry a
do-not-improvise header (`ARCH-14`) and the `no-foreign-framework-idiom` lint
rule refuses Express shapes there (`contracts/guides/enforcement.md`); and the
Web-standard types they mostly use have a far larger corpus than any
framework.

**Its strength is that there is nothing to hallucinate into**: no unregistered
decorator, no provider that resolves to undefined. Middleware ordering is
designed out, because authorization, validation and audit order live in the
capability pipeline.

**What the serverless constraint eliminated:** Express (Node-only, weak async
errors), Fastify (Node-centric) and NestJS (decorators and DI). The remaining
alternative is no framework: an app has only a few real routes, and a
hand-rolled router is small. It is not chosen because routing, decoding,
`HEAD`/`OPTIONS`, body parsing and the error boundary hide silent edge cases;
if you would rather own them, only the surface files change.

---

## If an app calls a language model

A model call sits behind a capability and audits as its row (`CAP-09`); a
model client is not a connector. Six things are not obvious:

- **Cache writes dominate when calls are spread out.** The cached prefix
  expires on an idle timer, so break-even depends on the gap between calls,
  not their count. A few dozen calls spread over a day write the cache nearly
  every time. Keep the prefix small, order it from what changes least to
  what changes most, put a breakpoint at the end of each run that changes at
  its own pace (fixed instructions and tools, a user's standing facts, the
  open page), because a read lands only where an earlier request wrote a
  breakpoint, and measure the gap distribution first
  (`contracts/guides/agent.md` "One cache breakpoint per run of change").
- **Count model calls before tuning one.** An agent turn's latency is close
  to its model calls times one call's time to first token, so calls per task
  is the budget's first measure (`contracts/guides/agent.md` "The budget
  counts model calls").
- **Filter deterministically before you pay a model.** Automated senders,
  invitations and bulk mail are recognisable by rule, for free.
- **Read through to the system of record instead of copying it.** A copy costs
  a sync job, a staleness window, a second deletion surface and a second leak
  surface. Copy only when a measured retrieval gain pays for all four.
- **Put no source text in the audit log** (`AUD-16`). Record what was
  retrieved by identifier, order, score and hash, plus the prompt template
  version and model id. The exception path is `contracts/guides/security.md`
  "Data classification and retention".
- **A slot is reserved for a fast "system one" decision model**, a small,
  low-latency model for routing and yes-or-no calls beside the main one; the
  vendor is deliberately left open, and the adopter's platform adapter names it.

The agent surface is where `DATA-20` matters most. A
hard delete is destructive, which is a legitimate reason to omit a surface
(`CAP-15`), and a tool exposed without annotations gets the
`destructiveHint: true` default (`MCP-03`), which pushes hosts to per-call
approval and users to approve reflexively. Where erasure is required, split
the two: the agent-facing capability soft deletes, and a separate erasure
capability hard deletes and omits `mcp`. Record the split in the app's
security addendum.

---

## The UI decision

**A React SPA built with Vite, a client of the REST surface, served as static
assets, with a thin BFF for the session.** The BFF lives in the same runtime as
the API and does three things: completes the OIDC login with the kernel, holds
the refresh token in an encrypted `httpOnly` cookie, and attaches a fresh
kernel access token to each proxied API call. **The browser never holds a
token.**

**Why not server-side rendering.** SSR buys first paint, SEO and progressive
enhancement. An internal tool is authenticated, `noindex` (`SEC-16`) and used
by the same few dozen people on a warm cache, so those are worth little, and a
rendering layer next to the data is where an agent will write business logic.
The network boundary is the enforcement. The accepted cost is a slower cold
first paint and a growing bundle, managed with route-level code splitting. A
genuinely public surface (a customer portal, a share link) wants SSR and
becomes its own small app, also an API consumer.

### The component layer and the design system

| Layer | Choice |
| --- | --- |
| Components | Carbon React (`@carbon/react`), Carbon v11; no in-house components except recorded gaps |
| Design system | IBM Carbon v11, adopted wholesale: components, tokens, theming, grid, icons |
| Styling | `@carbon/styles` (Dart Sass) and `--cds-*` custom properties; no second styling system |
| Typeface | IBM Plex, self-hosted, SIL OFL |
| Agent disclosure | Carbon for AI: `AILabel` and its explainability popover |
| Telemetry | None |

Nobody on this platform designs UX, so the design system ships the whole
opinion under redistributable licenses (Apache 2.0; IBM Plex under SIL OFL).
The tradeoffs: component internals live outside the repository, so a wrong
component is an upgrade rather than an edit; the toolchain gains Dart Sass;
and an agent reads Carbon's documentation instead of local source. The visual
feedback loop (`contracts/guides/design-system-runsheet.md` stage 7) carries
that weight.

**The design stack phones home to no one.** Three mechanisms: never allow
`@ibm/telemetry-js`'s postinstall in the pnpm build-script approval
(`allowBuilds`); export `IBM_TELEMETRY_DISABLED=true` wherever installs run;
and disable Storybook telemetry in config (`disableTelemetry: true`) and in the
environment (`STORYBOOK_DISABLE_TELEMETRY=1`). The rules are `DSN-01`,
`DSN-11` to `DSN-14`.

---

## Repository and deployment shape

```text
acme-os/
├── AGENTS.md                       ← the one always-loaded instruction file
├── ADOPTION-MANIFEST.md            ← what is adopted, and every departure
├── doctrine-local/                 ← the adopter's threat model, platform adapter, departures and deviations
├── apps/
│   ├── kernel/                     ← identity · authz · audit · registry
│   │   ├── src/domain/<domain>/    ← the kernel holds ONE domain
│   │   ├── src/capabilities/<domain>/
│   │   ├── src/surfaces/           ← app-level projections of the registry
│   │   ├── src/db/<domain>/        ← schema.ts (DATA-02)
│   │   ├── src/db/migrations/      ← SQL migrations, role-split.sql
│   │   └── ui/                     ← operator console (SPA)
│   └── <app>/                      ← identical shape, every app
│       ├── src/domain/<domain>/    ← one directory per domain
│       ├── src/capabilities/<domain>/
│       ├── src/connectors/<domain>/ ← only where a domain reaches a vendor
│       ├── src/db/<domain>/        ← one schema, one runtime role, per domain
│       ├── src/surfaces/
│       └── ui/
├── packages/                       ← shared packages the adopter authors, if any
└── node_modules/@yourfriendaaron/  ← the core, installed at one exact version
    ├── capability/                 ★ descriptor, registry, pipeline, surface adapters
    ├── conformance/                ← lint rules, wire-shape schemas, layer boundaries
    ├── contracts/                  ← the doctrine set, the templates and the check-docs bin
    ├── design-system/              ← Carbon peer floor, themes, gap components, pixel check
    ├── dev-stack/                  ← development only: the local stack's one command, stand-in identity provider and seed runner
    └── runtime-pg/                 ← PostgreSQL ports, unit of work, audit outbox, migrations
```

**The deployment unit is the app; the unit of business meaning is the domain**
(`ARCH-02`). A second domain is a schema in an existing app, not a second app.
Apps never import each other's source or query each other's database
(`ARCH-15`, `DATA-01`). The reasoning is
`contracts/guides/architecture.md` "What counts as an app, and what counts as a domain";
everything host-specific lives in `contracts/guides/platform-adapters.md`.

---

## Testing

In descending order of value per line:

1. **Registry snapshot** (`CAP-14`). Serialize every descriptor and commit it,
   so any change to the public surface is a reviewable diff: a widened scope,
   a vanished output field. Write it with app #1's first capability.
2. **Domain unit tests.** The domain is pure: no server, no HTTP, no mocks.
3. **Capability contract tests.** Invoke with a constructed `AuthzContext`;
   assert the happy, denial and validation paths. Never disable auth to make a
   test easier (`contracts/guides/security.md` "Forbidden patterns").
4. **Surface smoke tests.** A handful; the surfaces are generic.

Skip end-to-end UI tests until a real regression justifies one. Per-story
visual baselines are different: one component rendered alone against a fixed
viewport, cheap enough to run on every story. `pnpm run test:visual` runs
them against the pinned Playwright image's browser (`scripts/pinned-browser.mjs`)
and fails closed without it;
`packages/design-system/test/visual-baselines.test.ts` is the browser-free half.

---

## Migrating an existing fused app

Invert it in place, app by app, behind the same kernel:

1. **Extract the domain** into pure functions with no request object.
2. **Introduce the capability layer.** The existing UI handlers call
   capabilities.
3. **Generate the surfaces** (REST, MCP, jobs, CLI) from the registry and
   delete the hand-written agent tools. The parity rule stops being needed.
4. **Split the UI out** when convenient. Steps 1 to 3 deliver nearly all the
   benefit.

Each step is independently valuable and revertible.
