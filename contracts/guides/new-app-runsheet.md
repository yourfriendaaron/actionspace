# New app runsheet

> Tier 2 guide · Status: stable
> Governs: creating an app or changing its host, once the new-app filter
> passes; read end to end

## Who does what

| Step | Who |
| --- | --- |
| Confirm this should be an app at all | Director |
| Provision hosting project and database | Director |
| Approve before first deploy: the commit that sets `production.deploy` to `true` | Director |
| Create the developer credentials and loopback callbacks at the tenant | Whoever the engagement page names |
| Sign in at the tenant | A person, never the agent |
| Everything else | Agent |

## Before you start

### Should this be an app, or a domain in an app that exists?

Run the filter (`contracts/architecture.md` "Before adding a new app"; the
`new-app` skill walks it). A new domain in an existing app is the ordinary
answer and needs none of this runsheet.

### Open the contracts

Before scaffolding, open the `architecture`, `data`, `capability`,
`identity`, `jwt-claims`, `audit` and `security` contracts.

### The day-one list is already true

Everything in `contracts/architecture.md` "Day one, non-negotiable" exists
before this app's first commit; fix a gap first.

## The declaration

The app's first file is `apps/<app>/app.json`, copied from
`templates/app.template.json` (`ARCH-26`). Everything shared learns of the app
from it: the kernel's definitions, grants and cold start
(`@yourfriendaaron/kernel/declared-apps`), each environment's manifest
entries, the local stack (`appStackCommands`), infrastructure, CI and the
conformance test, each through `discoverApps`
(`@yourfriendaaron/capability/app-declarations`, which loads only `zod`).
Every production consumer (infrastructure, the production manifest, the
migrate, the deploy plan) takes an app only when `declaredIn(app,
"production")` (`@yourfriendaaron/kernel/declared-apps`) holds. Adding the
app edits no file outside its directory. The kernel reads the declarations
when it runs, so its deployed artifact carries `apps/*/app.json` with each
app's kernel parts and capability snapshot.

| Field | Holds |
| --- | --- |
| `name` | The app identifier, equal to the directory's name: lowercase words joined by single hyphens, at most 40 characters. `kernel` is the kernel's declaration's name and no app's. |
| `kind` | `app`; the kernel's declaration alone is `kernel`. |
| `label` | The app as a title names it. |
| `local.port` | Its `https` loopback port; no other app's. |
| `local.stack` | Optional: a module in the app's directory whose `appStack(machine, app)` returns its start commands. |
| `production.origin` | Its `https` origin (`JWT-18`), its host no other app's and with no trailing dot. |
| `production.deploy` | Required. `false` keeps the app out of production infrastructure, the production manifest, the production migrate and the deploy plan while it runs locally; the kernel's is `true`. |
| `agent` | Optional: its agent surface (`contracts/mcp.md`). `path` (`/mcp`) is a second resource of the app in every manifest; `connector` makes `<app>-connector` its approved agent connector (`IDN-04`), its manifest client listed in each environment `connector.redirectUris` names (`local`, `production`). The kernel's declaration carries none. The connector's committed list is `connectorScopes` in the app's kernel parts. |
| `database` | Its database's name, `^[a-z][a-z0-9_]*$` and at most 63 characters; no other app's. |
| `dependsOn` | Optional: the apps it starts after. The kernel is implicit. |
| `extensions` | Optional: the adopter's own per-app fields, read by the adopter's shared code. |
| `$schema` | Optional: the JSON Schema an editor validates the file against; discovery ignores it. |

The new app's declaration says `"deploy": false` until the director approves
its first deploy ("First deploy"). The conformance test refuses a missing or
invalid declaration and a shared file naming the app; a shared file that must
name one is allowed by its path with its reason
(`RepositoryOptions.appNames`).

## Decisions, written down first

- **App identifier**: short, lowercase, permanent; it is in scopes, tool
  names, audit actions and the audience. It is the directory's name and the
  declaration's `name`.
- **Hostname** `<app>.acme.com` (`JWT-18`), the declaration's
  `production.origin`, and the **business owner**. Each environment's
  manifest entries for the app (base URL, resource, its client) are derived
  from the declaration (`declaredManifestEntries`), local and production;
  whatever else differs between the two is read from the manifest or from
  `src/config.ts` (`WF-21`). Prove it through a real client against local
  (`guides/environments.md` "Connecting a real external client", "Day-one
  checklist").
- **Domains** (usually one) and their **nouns** (three to seven each).
- **Roles** (typically admin / user / viewer) and capability-named **scopes**
  (`jwt-claims.md` "Scope naming"). The app is grant-only: every role comes
  from an administrator, and its `SECURITY.md` says "None declared." under
  "Automatic grants", unless the director names an automatic grant
  (`authz.md` "Automatic grants: the declaration").
- **Local port**, the declaration's `local.port`; discovery refuses one
  another app holds. The app serves `https` on loopback at it from its first
  commit, so local validates as production does.
- **The local tenant: `SEC-20`.** Read from the engagement page which tenant
  local connects to, which accounts sign in, and who creates the developer
  credentials and loopback callbacks. A connector that signs in at
  the tenant has its `https` loopback callback on the provider registration
  before its first line of code.
- **Ingest surfaces**, each a prompt-injection surface (`guides/security.md`
  "Prompt injection").

Write them into `apps/<app>/README.md` (`templates/app-README.template.md`) as
the first commit. Scopes and threat-model answers come from
`ADOPTION-MANIFEST.md` "The first dozen scopes" and "The threat model", never
from the app itself.

## Infrastructure (director)

1. **Hosting project** rooted at `apps/<app>/`, serving the declaration's
   `production.origin`.
2. **Database** named by the declaration's `database`, this app's alone.
   Check the compute sizing now.

Infrastructure written as code creates both for each declaration whose
`production.deploy` is not `false`, read through `discoverApps`; it lists no
app. Connection details go in the secret store, never the repo.

## Database role split

The rule is `DATA-05`. Copy
`packages/capability/src/examples/postgresql-app/role-split.sql` to
`src/db/migrations/role-split.sql` and rename its `example` prefix;
`applyMigrations` (`@yourfriendaaron/runtime-pg`) is the runner.

- `<app>_migration_owner` takes ownership of every schema, table and function
  in the file (`ALTER ... OWNER TO`), so the runner assumes it for later
  migrations.
- Per domain, `<app>_<domain>_runtime` and `<app>_<domain>_reader`, each with
  `USAGE` on its own schema. Add each new table's grant to this file.
- The runtime-pg control tables (`runtime` schema): paste
  `controlTableGrants` for `<app>_app_invocation`, every domain runtime role,
  `<app>_outbox_drain` and `<app>_runtime_prune` (`packages/runtime-pg/README.md`
  "Grants"), and pin it with a test as the reference does.
- `REVOKE ALL ON SCHEMA public FROM PUBLIC`.
- Logins and passwords are the host's
  (`platform-adapters.md` "Database host"), not here. The app's login is
  granted `<app>_app_invocation` and each domain runtime and read-only role it
  assumes (`WITH INHERIT FALSE` on PostgreSQL 16+); the drain and prune jobs
  log in separately.
- For the live tier (`DATA-05b`), global setup builds the template with
  `prepareTemplateDatabase` over runtime-pg's and the app's migrations;
  code under test gets the `runtime` side of `createRuntimeRoleDatabase`
  (`@yourfriendaaron/runtime-pg/test-support`), setup the `seed` side. The
  conformance test runs `checkGrantSufficiency` with each `src/` file's
  roles.

## Kernel registration

1. **Write the app's kernel parts** in its directory: its scopes, roles,
   machine scopes and, with an agent connector, its `connectorScopes` (its
   own scopes only), a `KernelAppParts` without its name. The kernel's
   composition builds the definitions and grants from every declaration
   (`declaredKernelApps`), so the app needs no line in the kernel; a role's
   `scopes` default to the app's group.
2. **Run the reconcile**, which writes the definitions and grants it built.
3. **Redirect URIs** are derived, production and local, from the
   declaration's origin and `local.port` (`declaredManifestEntries`); the
   local one is `https` on loopback at that port, or sign-in fails like a
   provider fault.
4. **Create and bind the app's service principal** with the cold start
   (`bind_service_app`), the app named on its command line and refused unless
   declared for the environment (`declaredColdStart`). The principal holds
   the machine scopes its kernel parts list, as `declaredKernelApps` bounded
   them, so those parts list at least `kernel:audit.write` and
   `kernel:audit.settle`.
5. **Grant yourself the app's admin role**, or you cannot open it.

## Scaffolding

```text
apps/<app>/
├── app.json                    # the declaration (ARCH-26)
├── src/
│   ├── domain/<domain>/        # pure
│   ├── capabilities/<domain>/  # one file per resource
│   ├── surfaces/               # app-level generic adapters
│   ├── db/<domain>/schema.ts   # DATA-02
│   ├── db/migrations/          # SQL, role-split.sql
│   ├── connectors/<domain>/    # only with an integration (CONN-02)
│   ├── config.ts               # typed accessor, secret inventory
│   └── server.ts               # composition root
├── brand/  ui/  test/  README.md  OPERATIONS.md
└── SECURITY.md                 # data class, ingest, blast radius
```

What the apps share (hosting, the local stack, CI, the deploy) reads the
declarations and needs no copy. Copy only the app's own infrastructure files
(its `local.stack` module, `config.ts`, `server.ts`), from an existing app or
`templates/reference-implementations.md`: never domain code, a schema or a
capability. A single-domain app still gets the domain directory (`CAP-04`).
**Rename every reference** to the source app: a leftover identifier in a scope,
an audit action or an audience fails like an authorization bug.

The scaffold carries the app's local environment (`WF-22`):

- **The one local command starts this app.** Its start commands and health
  probe are its `local.stack` module's, which the stack definition expands
  with every other declaration (`packages/dev-stack/README.md` "Apps from
  their declarations"). `server.ts` listens on loopback over `https` at
  `local.port` under the local manifest.
- **The local-only guard** is in each suite helper script `SEC-20` names,
  from the commit that adds the script (`guides/enforcement.md` "What nothing
  enforces").
- **An environment indicator** on every page, rendered from server-side
  configuration that reads as production when unset, so production shows
  none.
- **A wipe** of the app's local database, which refuses unless the manifest is
  local and the database server is on loopback.
- **A live-tier test runs the one command** on its own ports, databases and
  secret file and reaches this app's health endpoint, so the stack cannot
  rot.

## First acceptance: a local boot against the tenant

The app's first acceptance, before its schema or any capability, is a local
boot (`WF-22`): the one command boots the real kernel and this app under the
local manifest, connected to the tenant, and every check below passes
without a person. Who runs them is `WF-23`.

1. **The riskiest unknown first, in a slice of its own**: whatever the tenant
   must accept from this app, usually a callback or a connector's consent
   request. Nothing is built on it until it passes.
2. Mount the kit: `createWebSession` (`IDN-09b`) signs in through the local
   kernel to the tenant with the registered client and the `https` loopback
   callback.
3. Copy the journey template to `test/sign-in-journey.test.ts`; it passes
   against the local kernel.
4. Scheduled work runs its steps cleanly with no connected user.

What remains is the first run's human part, done once and listed in the
README's "Running locally": a person signs in at
the tenant and consents, takes the app's admin role ("Kernel registration"),
and sets anything the app makes human-only. The command never waits on these;
it names the one that is missing. `WF-24` follows the first sign-in.

## Schema and first migration

Model the domain before writing a column. Then follow `contracts/data.md`,
`IDN-08` and `IDN-08a` for the local `user` table and `DATA-10` for indexes. Generate the
baseline migration and read the SQL before running it.

## Capabilities before surfaces

Descriptor first, then handler (`CAP-13`). Commit the registry snapshot, the
surface matrix beside it and their test
(`templates/capability-snapshot.test.ts`, `ADOPTION.md` "Week 2+", `CAP-15`).

### The change read

Every app is live by default: its pages learn what changed through
`list_changes` (`CAP-29`). Once the domain's list capabilities are
registered:

1. **Wire the store.** Render the change-marks migration and its grants and
   bind `createPgChangeMarks` as the pipeline's `ports.changeMarks`
   (`packages/runtime-pg/README.md` "Change marks"), and schedule
   `pruneChangeMarks` ("Pruning" there).
2. **Register `defineListChanges`** with that store as `changes` and one
   `watch` entry per listable type the app's pages show, each naming its
   list capability's `required_scope` (`packages/capability/src/changes.ts`).
   The README names the capability and its `CAP-15` letter.
3. **Leave a type unwatched** when the time it changes is itself sensitive
   to a reader its records are hidden from: omit it from `watch`, so the
   change read never answers for it and its pages refresh only on their own
   reads, and name it in `SECURITY.md` (`guides/security.md` "Threat model:
   displays and the change signal").
4. **Send the build headers.** `mountRest` takes `build: { stamp, compat }`,
   the `AUD-06c` stamp and the registry's level (`API-20`). The page handler
   passes the same stamp to `renderShellHtml` as `build`, which writes it as
   the root's `data-build`; the live layer reads it there as the bundle's
   build ("Interface", "Live pages").

## Making the app searchable

For an app whose users search across its records (`CAP-20`, `DATA-05a`;
`runtime-pg`'s README "Search"). In order:

- **Resource types.** Declare each searchable type with its read scope and
  visibility. Search is its own domain: a schema, a runtime role the search
  capability runs as, and a reader role nothing runs as.
- **Renderers.** Each type renders its card from the record, and every write
  on the type projects or removes its entry in the same unit.
- **Shared keys.** Declare the key kinds a record carries: an email typed as
  text matches only as a shared key, and an exact key ranks its record first.
- **Text-search configuration.** Fixed when the migration is rendered.
  `simple` stems nothing; a language configuration stems that language.
- **Migration and grants.** Render the search migration and
  `searchTableGrants` into files by hand: list each domain's resource types by
  role and every table a visibility policy reads. `role-split.sql` hands the
  migration owner the two read views and the update trigger function.
- **The embedder decision.** With none bound, search is keyword only and no
  text leaves the app. Binding one fixes the width in the migration, adds the
  fill job and its scope, and is recorded in `SECURITY.md` and in
  `platform-adapters.md` "Database host". Bind one when golden-set cases the
  keyword leg misses share no word with their target, and an agent searching
  again in its later rounds does not find them; stay keyword only otherwise.
- **The golden set.** Copy `templates/golden-set.ts` and its test, write the
  cases before tuning, seed lookalikes beside them, and run it in the live
  tier in each mode the app ships.

## Configuration

Every runtime value gets a getter in `src/config.ts` (`SEC-04`), validated at
startup where possible and listed in the README per environment.

### Wire the logger and alerts

`contracts/observability.md`, before the first deploy:

1. Build one logger in `src/server.ts` with runtime-pg's
   `createLogger({ app, build })`, `build` being the `AUD-06c` stamp, and pass
   it to every port and surface that takes one: the pipeline, `mountRest`,
   `mcpHttpHandler`, `runCli`, `runJob`, the kernel verifier and the outbox drain
   (`OBS-01`).
2. Run every entry point (server, worker, migrate) under `runMain`, with
   `event: "migrate_failed"` for the migration runner (`OBS-05c`–`OBS-05e`).
3. Write `src/log-events.ts` and copy `templates/log-events.test.ts` into
   `test/` (`OBS-02`). Log connector failures as `connector_call_failed` (`OBS-05f`) and
   run multi-step jobs through `runSteps` (`OBS-05g`).
4. A test per must-log path the app adds, with `captureLogger` and a canary
   (`OBS-10`): its sign-in callback, session refresh and code exchange first.
   The surfaces write one `auth_failed` per refused request; a route of the
   app's own that catches an `InvalidToken` itself writes that one line with
   `logAuthFailure(logger, { surface, correlation_id, err })` from
   `@yourfriendaaron/capability`, never its own `auth_failed` call (`OBS-05b`).
5. Set up the `OBS-11` alerts (`guides/security.md` "Alerting").

## First deploy

The director approves the app's first deploy, and the approval is the commit
that sets the declaration's `production.deploy` to `true` (or removes it).
That commit adds the app to production infrastructure, the production
manifest and the deploy plan; then:

1. Run migrations, passing `owner: "<app>_migration_owner"`: runtime-pg's control
   tables (`RUNTIME_PG_MIGRATIONS`, ledger key `<app>-runtime`,
   `roleSplit: false`), then the app's own, which re-applies `role-split.sql`.
   That re-apply is the role reconcile: on every deploy, before the new code
   serves, under the migration login holding `<app>_migration_owner`, never
   the runtime login.
2. Deploy.
3. The health endpoint responds and reveals nothing.
4. Sign-in works end to end.
5. The registry publication hook ran: check the kernel console.
6. A real action writes an audit row that reaches the kernel.
7. The `noindex` header is present **in production**, not only on previews.
8. Probe the framework's and host's default routes unauthenticated
   (`guides/security.md` "Routes the framework and host serve by default"):
   fill a paths file from `guides/platform-adapters.md` "Hosting platform" and
   run `node templates/probe-default-routes.mjs <production base URL> <paths file>`.
9. On the system's first deployed app, the adopter's half of
   `guides/security.md` "Dependencies" is in place (`SEC-19`).
10. Sign in with a token the app must refuse (expired, or for another
    audience): the host's log search shows one `auth_failed` with its `reason`
    for that `correlation_id`, and the authentication-failure alert reaches its
    human once its threshold is crossed.

## Deploy

Every later deploy (`WF-17`) holds these outcomes:

1. **Only the tip of `main` deploys:** the deploy refuses any other commit.
2. **Jobs roll after the app's revision reads Running.**
3. **Each job matches its app:** copy `templates/job-parity.test.ts` into
   `test/` and fill in `src/deploy-env.ts` (`ARCH-22h`); fill the adapter's
   "Cold-start latency" row before setting a job's timeout (`ARCH-22i`).
4. **Grants read back by principal object id**, never display name, which
   a recreated principal can reuse.
5. **A secret rotation ends at a new revision confirmed Running**, every
   job rolled onto it.
6. **Composition roots build vendor clients lazily**, so a job starts
   without a secret it never needs and a missing one fails its call by name.
7. **A slice adding a job ships an idempotent provisioning script** that
   creates or updates it from names alone (name, cadence, image, env names,
   secret references), rehearsed locally with dev-stack's `runSchedules`.
8. **Copy two template tests into `test/`:**
   `templates/deploy-principal.test.ts` (`DATA-28`) and
   `templates/connection-budget.test.ts` (`ARCH-25`).

## Interface

Last: every capability already has its REST route. Follow
`contracts/design.md` and design every `DSN-09` state.
`packages/design-system/` must exist first
(`guides/design-system-runsheet.md`).

The app runtime is the packages', never the app's: the server listens
through `listen` (`@yourfriendaaron/capability/node-server`), serves its
page with `renderShellHtml`, any other server-rendered page's links
with `uiAssetPaths`, and `/assets/*` with `uiAsset`
(`@yourfriendaaron/capability/ui-shell`), all reading the build in
`uiDistDir` (the hashed entry, stylesheet and on-demand chunks), builds
`ui/` with `buildAppUi` (`@yourfriendaaron/design-system/build`) and mounts
it with `mountApp` (`@yourfriendaaron/design-system/app`), whose router, API
client and screen states every screen imports. The app supplies only its
product name, zone, routes, screens and words.

A read every page load makes before it can show anything (the app's own
setup or bootstrap `GET`) rides in the page instead of costing a round
trip: the page handler computes that answer under the request's session and
passes it to `renderShellHtml` as `bootData`, keyed by the URL the client
requests (`{ "/v1/setup": setup }`), and the client's first `GET` of it
through `browserApiClient` is answered from the page. Put there only what
the signed-in person could fetch from that URL themselves, computed on each
request and never kept across requests or sessions, and answer the page
`Cache-Control: private, no-store` (`API-18a`), since a stored page shows
its boot data again on a later navigation. A test signs in two people and
checks each page's boot data equals that person's own `GET` of the URL.

### Live pages

The app's tree mounts the live layer (`DSN-18`,
`packages/design-system/GUIDE.md` "`./live`: the data-layer seam") with the
types "The change read" watches as `resourceTypes` and the app's
compatibility level. The bundle's build is the page's `data-build`, the
stamp "The change read" step 4 passes `renderShellHtml`; the layer reads it
with no `build` option and refuses to start on a page without one:

- **A TanStack Query app** wraps its routes in `LiveProvider` with its
  `QueryClient`; each query key starts with its `resource_type`.
- **Any other data layer** adapts its cache to the `LiveQueryClient` slice,
  builds the client with `createLiveClient` and mounts it with
  `LiveClientProvider`, so the same hooks work.
- **Requests go through the layer's `fetch`** (`useLiveFetch` or
  `client.fetch`), which sends `Actionspace-Client-Build` and
  `Actionspace-Client-Compat` (`API-20`); forms join draft rescue
  (`useDraft`).
- **The host meets `DSN-18a`**, set up as `guides/platform-adapters.md`
  "Hosting platform" gives for it.

### Favicons and the frame

- **Frame:** `AppHeader` (`guides/design-system-runsheet.md` Stage 3).
- **Favicons:** commit `brand/favicon.svg` (the tile, Stage 3 there) and
  `brand/favicon.ico`, link both in `<head>`, serve each at its exact path
  before the session middleware, cached `immutable`, and list both as
  non-capability paths (`SEC-01a`).
- **Test:** each answers `200` with no cookie, its media type and that
  cache header.

## Changing an app's host

A mismatch among the `JWT-18` values fails every audience check as a generic
auth error *after* a successful token exchange. Moving the kernel moves its
issuer and every app's kernel base URL; in-flight tokens force a re-login, so
no dual-issuer machinery.
Vendor steps for 1, 2 and 6:
`guides/platform-adapters.md` "Changing a host: DNS and hosting steps".

1. DNS for the new subdomain.
2. Hosting domain and TLS.
3. The declaration's `production.origin`, and with it the app's kernel record
   (base URL, redirect URIs), as a production change on the director's
   instruction (`DATA-17c`).
4. The identity provider's redirect URI (kernel only).
5. Per-app environment values (audience; issuer and kernel base URL when the
   kernel moved), then redeploy.
6. Re-subscribe every webhook whose notification URL is fixed at creation.
7. Tell users to re-add MCP connectors at the new URL.

**Verify** on the new host: sign-in round trip; the launcher; a cross-app or MCP
call accepted (`iss`, `aud`); a connector send or read; `noindex`; the
default-route probe ("First deploy").

**Rollback:** the environment values and the base URL are the switch; leftover
DNS records and attached domains do no harm.

**Renaming the app's identifier** is a contract-governed migration:
its directory and declaration rename, every scope prefix renames (`jwt-claims.md` "Renaming a scope"), every MCP tool
name changes (`MCP-02`, `mcp.md` "Versioning"), and audit history splits at the
rename.

## Closing checklist

- [ ] §"Should this be an app, or a domain in an app that exists?" answered
      "app"; the declaration valid and the conformance test green with no
      edit outside `apps/<app>/`
- [ ] §"First acceptance: a local boot against the tenant" passed before the
      first feature; the live test that runs the one command is required
- [ ] Role split in the first migration; control tables applied
- [ ] Kernel parts written and the reconcile run; service principal scoped
- [ ] User table meets `IDN-08`
- [ ] Indexes in place; migrations generated, never pushed
- [ ] No capability touched a surface file; snapshot committed; gate green
- [ ] Live by default: `list_changes` registered over the wired store, each
      unwatched type named in `SECURITY.md`, the live layer mounted and the
      host meeting `DSN-18a` (§"The change read", §"Live pages")
- [ ] A searchable app: golden set green in the live tier, embedder decision
      recorded
- [ ] All configuration through the typed accessor
- [ ] One logger wired everywhere, entry points under `runMain`, app events
      catalogued; the `OBS-11` alerts route to a named human
      (§"Wire the logger and alerts")
- [ ] Every §"First deploy" check passed on production; the §"Deploy"
      workflow runs both guards; every §"Interface" state and favicon
      exists
- [ ] README and SECURITY.md written, each open gap against an active rule a
      bead (`PLAN-01`); `ADOPTION-MANIFEST.md` "Steps completed" marks the app
      done
