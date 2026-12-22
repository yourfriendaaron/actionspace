# Platform adapters

> Tier 2 guide · Status: template
> Governs: the vendor commands for the forge, hosting, database host, identity
> provider, message provider, model provider, agent sandbox provider, payment
> provider, or CI

**With `guides/agent-harness.md`, the only file in `contracts/` that names a
vendor** (`ARCH-19`): it states how your tools meet the requirements, so a
vendor change is a diff to this file. "Git forge" to "Local development" are
the adopter's platform; "Vendor-specific traps" records this repository's own
tooling, and `guides/agent-harness.md` its agent harness. An adopter's own
copy, keeping these headings, stands in for this file
(`ADOPTION.md` "Write your platform adapter").

---

## Git forge

This table describes **the forge this repository lives on**. A delivered
build's forge is a separate decision; when it differs, fork this section.

| Requirement | Your tool |
| --- | --- |
| Hosting, CLI | _e.g. GitHub and `gh` / GitLab and `glab`_ |
| Change-proposal vocabulary | _"pull request" or "merge request"; the contracts say "merge proposal"_ |
| Default branch | `main` |
| Open a pull request | `gh pr create --base main --fill`, then `gh pr merge --auto --merge` (`WF-10`) |
| Read check status | `gh pr view <n> --json baseRefName,headRefName,headRefOid,statusCheckRollup`; informational, since the merge authority is server-side |
| Inspect merge status | `gh pr view <n> --json mergeable,mergeStateStatus` |
| Bring a pull request up to date | `gh pr update-branch <n>` (a merge of `main` on the forge); a conflict is merged locally on the branch |
| Automatic head-branch deletion | On |
| Deploy | _the command that starts the deploy by hand in the adopter repository_ (`WF-17`) |
| Required status checks | Read back from the forge's API, never assumed from a plan page or a CI file. Some forges sell it and refuse the API on your plan |
| Account note | _If the account handle differs from the git author name, say so here_ |

**This repository's protection, read back from the forge,** is what `WF-10`
and `WF-18` require, and also: required approvals
zero (`WF-10`), merge commits only, auto-merge allowed, head branches deleted
on merge.

**What it stops, and what it cannot.** Every merge path (auto-merge, a raw
command, the web UI) meets the same server-side protection, so a red gate
cannot merge. It stops accidents and an agent's mistakes, not an attacker
holding the credentials, who can open and merge a proposal.

**Revisit trigger:** the read-back stops matching this section, or the account
loses the plan that offers protection on a private repository.

---

## Hosting platform

`ARCH-21` binds here: a row that reads "we picked a box size" means the wrong
host.

| Requirement | Your platform |
| --- | --- |
| Runtime | _e.g. Cloudflare Workers / Vercel Functions / Deno Deploy / Lambda_ |
| Entry adapter | _which file exports the host's handler_ |
| One project per app, root `apps/<name>/` | _how projects map to apps; build command_ |
| **CPU / wall-time limit** | _the current numbers; every capability finishes inside them or is enqueued_ |
| **Request / response size cap** | _the number; it bounds page size and upload strategy_ |
| **Node compatibility** | _which built-ins, behind which flag_ |
| Secret binding; **guarded secret store** | _how secrets reach the typed config accessor, and how a changed secret reaches a running process (a new revision, or a re-read); the guarded write (value on stdin, never an argument) and read (names only); the `SecretStoreWriter` the kernel's model credentials page writes through (lists names, labels and console links, writes a value by name, never reads one back) and the `SecretStoreReader` an app's model credential reader re-reads_ |
| Scheduled triggers; queue | _mechanism and syntax; the queue product once its trigger fires_ |
| Object storage (`DATA-23`, `SEC-29`) | _S3-compatible endpoint; one bucket per app; its credential narrowed to that bucket, and the negative test proving another bucket refuses it; CORS for the app's origin only, allowing `Content-Type` and `If-None-Match` on PUT; versioning on, noncurrent versions expiring after 7 days; whether it enforces a signed `Content-Length` and `Content-Type` on a presigned PUT and honours signed response overrides on a presigned GET, or the recorded departure (its files served only as attachment types); whether a signed `If-None-Match: *` makes it refuse a presigned PUT with 412 while the key holds an object (Amazon S3, Cloudflare R2 and SeaweedFS do), or the recorded departure (confirm records the ETag; a download refuses another)_ |
| Malware scanner | _the provider and its agreement, how a verdict arrives (a webhook is an ingest surface, `SEC-26`); or "none", with the reason each domain records in its scan stance (`SEC-23`)_ |
| Static UI hosting | _how the SPA bundle is served_ |
| **HTML revalidated, old assets kept** (`DSN-18a`) | _the setting that makes the browser and edge revalidate the HTML entry, and how previous builds' hashed assets stay served 24 hours; see below_ |
| Builds on non-default branch pushes | _off; previews are pulled (`WF-17`)_ |
| Preview on demand; addressing | `<command>` _how a preview is addressed; a build canary, not an environment (`WF-20`)_ |
| Production deploy trigger | _the deploy started by hand (`WF-17a`); the host's deploy-on-push off_ |
| **Identity-aware access proxy** | _which proxy fronts every app hostname, and who owns its console (`guides/security.md` "Network and ingress")_ |
| **Origin lock** | _how the origin refuses traffic that bypassed the proxy, and when that was last checked end to end_ |
| Logs and traces | _where they land; how to query by correlation id; each `OBS-11` alert, the events it keys on (`guides/security.md` "Alerting"), and the named human it pages_ |
| Rollback | `<command or procedure>` |
| **Default routes to probe** | _every path the framework and host serve that the app never declared (`guides/security.md` "Routes the framework and host serve by default", `templates/probe-default-routes.mjs`); see §"Vendor-specific traps"_ |
| Cold-start latency | _measured: what people notice on a tool nobody keeps warm_ |
| **Minimum replicas** (`ARCH-21`) | _0 or 1, weighed against the measured cold start and the idle cost_ |

**Meeting `DSN-18a`.** The HTML entry, the SPA fallback included, carries
`Cache-Control: no-cache`; on a host that serves the bundle directly, hashed
assets carry `public, max-age=31536000, immutable`, while an app whose own
server serves them keeps `uiAsset`'s `private` answer (`IDN-09b`); a deploy
adds the new build's assets beside the old ones and prunes only those that
neither the current build nor any build deployed in the last 24 hours
references. Exclude the assets path from any SPA fallback, so a missing chunk
is a 404, not HTML.

- **Azure Static Web Apps.** Set `no-cache` in `globalHeaders`, since
  `navigationFallback` responses take the global headers, not a route's; give
  `/assets/*` the immutable header in `routes` and list it in
  `navigationFallback.exclude`. Microsoft documents no retention of files a
  later upload omits, and its maintainers say they are removed after some
  time, so each upload carries the previous builds' hashed assets forward,
  or the assets are served from Blob storage.
- **Azure Blob static website behind Front Door.** Set each blob's
  Cache-Control on upload (`azcopy copy --cache-control`). Front Door never
  caches a `no-cache`, `no-store` or `private` response, whatever its rule
  set says. `azcopy copy` deletes nothing; `azcopy sync` with
  `--delete-destination=true` removes the old assets.
- **AWS S3 behind CloudFront.** Upload with `aws s3 sync --cache-control` (the
  HTML and the assets in separate calls) and never `--delete` on deploy. The
  cache policy needs a minimum TTL of 0, such as the managed
  `UseOriginCacheControlHeaders`: `CachingOptimized`'s 1 s minimum caches a
  `no-cache` response for that second. A custom error response serving
  `/index.html` caches it for its Error Caching Minimum TTL (10 s by default),
  so set it to 0; an S3 origin's errors still cache for 1 s. S3 answers a
  missing key with 403 unless the distribution may list the bucket, and a
  403 caches only under the origin's `max-age`, so map the fallback from 404
  and grant `s3:ListBucket` to the origin access control. An S3 lifecycle
  rule expires by object age, and `sync` leaves an unchanged asset's age as
  it was, so it cannot prune alone.
- **Vercel.** A static file's default
  `public, max-age=0, must-revalidate` already revalidates the HTML; add no
  `headers` rule that caches it. Old assets stay reachable only through Skew
  Protection (Pro and Enterprise), its Maximum Age raised to 24 hours or more
  (Pro defaults to 12) within Deployment Retention. A Vite SPA carries the
  deployment id itself: Routing Middleware sets the `__vdpl` cookie with
  `Path=/` on each document load. A browser's tabs share the cookie, so one
  tab opening the new build points an older tab at it too (`DSN-18` recovers
  that tab). Files under `/_vercel/immutable/` in Build Output API output,
  content-addressed and listed in `.vercel/output/immutable.json`, are
  shared across deployments and keep resolving after a later deployment
  drops them, with or without Skew Protection; Vercel states no retention
  limit for them.

**Previews fail at sign-in, and that is expected** (`WF-20`): a per-branch
hostname is not a registered redirect URI. Record your provider's exact
failure here.

**Host-specific APIs stop at the composition root.** Bindings (database
handle, bucket, queue, secret store) are resolved in `server.ts` and passed
down as plain interfaces; no capability, domain function or repository imports
anything host-shaped, so a host migration takes days, not a rewrite.

---

## Database host

| Requirement | Your host |
| --- | --- |
| Engine and version | PostgreSQL 18 or later (the floor: `uuidv7()` defaults and the catalog's `contype = 'n'` rows); _the version your host runs_ |
| Host, one database per app | _no instance-size decision (below); how instances map to apps_ |
| **Driver** | _HTTP / WebSocket serverless driver, or a pooler before a socket; the main host-specific choice in the stack_ |
| **Connection pooling** | _the pooler and its ceiling_ |
| **User-connection ceiling** (`ARCH-25`) | _the server's limit for app logins, after reserved and superuser slots_ |
| **Warm pool** (`ARCH-21`) | _the host's idle connection cutoff; the pool minimum (at most 1) and its keepalive, below that cutoff_ |
| **Token database login** (`ARCH-21b`) | _the token fetch deadline, inside the connect timeout; one fetch in flight (`createSingleFlightToken`); the cache margin before expiry_ |
| **Extensions** | pgvector 0.8 or later and `pg_trgm`, both required by the search migration; _the installed versions, the schema each is in, and who may run `CREATE EXTENSION`_ |
| Migration owner (DDL) | _name; confirm its credentials reach CI only_ |
| Per-domain runtime and read-only roles | _names; how logins are provisioned for them_ |
| Managed SQL path (`DATA-17e`) | _the host's path per database, how the director's own session calls it, and the one action that turns it off_ |
| Role-split script | `apps/<name>/src/db/migrations/role-split.sql` (`guides/new-app-runsheet.md` "Database role split") |
| Fresh local database for destructive dry runs | _create, migrate and seed command_ (`DATA-15`, `DATA-16`) |
| Backups | _cadence, retention, restore procedure_ |
| **Recovery point objective** | _what the backup interval actually gives_ (`DATA-18`) |
| **Recovery time objective** | _the measured restore time from the quarterly restore test_ |
| Idle cost | _what it costs when nobody uses it_ |

### Database credential adapters

`@yourfriendaaron/kernel` takes one as the `credential` of the composition's
`database`; no URL reaches a log (`SEC-05`).

| Adapter | Entry point | Configuration | Behaviour |
| --- | --- | --- | --- |
| Static password | `adapters/static-credential/credential`: `createStaticCredential()` | The URL carries the password | Presented unchanged; rotation is a new URL and restart (`SEC-18`) |
| Azure managed identity | `adapters/azure-managed-identity/credential`: `createManagedIdentityCredential({ endpoint, header, resource? })` | The identity endpoint and header; `resource` defaults to the public cloud's PostgreSQL audience; a URL with no password; `poolWarmth` set to `POOL_WARMTH` | One token cached until five minutes before expiry, one fetch in flight, two bounded attempts (`ARCH-21b`) |

**No instance-size decision** is the default (`STACK.md` "Serverless is a
constraint"). Where the host makes you pick a size, record it and its idle cost above.

**A pooler is not optional**: many short-lived instances exhaust the
connection limit first.

**Search varies by host in three places**, one row per database host:

| Host | Keyword binding | Vector index | Usual embedder |
| --- | --- | --- | --- |
| This repository's test server: PostgreSQL 18.6, pgvector 0.8 | `tsvector` in the `simple` configuration, with `pg_trgm` on the title | HNSW by cosine distance to a width of 2,000; the exact read above it | none bound; a test embedder in the live tier |
| _your production host_ | _the text-search configuration, and the schema `pg_trgm` is in_ | _the pgvector version; HNSW, or the exact read where the width passes 2,000_ | _the model, its width and the agreement its provider is under, or "none"_ |

The vector leg sets `hnsw.iterative_scan`, `hnsw.max_scan_tuples` and
`hnsw.scan_mem_multiplier` for its own transaction, so the app's role must be
allowed to set them and the pooler must keep a transaction on one connection.
A search stays inside the caller's permitted set on every plan; measure its
p95 on the production host with a caller who sees a hundredth of the entries
before binding an embedder (`runtime-pg`'s `vector-measure` live test).

### Scaling rungs

One row per rung of `guides/scale.md` that a product or a version decides;
a rung not listed needs only core PostgreSQL.

| Rung | Implementation, minimum version, hosts | This repository's test server | Your host |
| --- | --- | --- | --- |
| Measure, M1 | `pg_stat_statements`, `pg_buffercache`, `pg_prewarm` (contrib, every managed host) | PostgreSQL 18.6, all three available | _instance class, RAM, measured hit ratio_ |
| M2 pooler | a transaction-mode pooler: PgBouncer (protocol prepared statements from 1.21), Supavisor, RDS Proxy, or the host's built-in one | none: direct connections | _product, mode, ceiling, prepared statements on or off, the direct connection migrations use_ |
| M3 replica | a physical streaming standby, on every managed host | none | _endpoint, lag alert and fall back, or "not taken"_ |
| M4 analytics | logical decoding into a columnar store, or batch export | none | _product, or "not taken"_ |
| M6 sharding | Citus, row or schema sharding | none | _"not taken"_ |
| T4 rebuild | `REINDEX CONCURRENTLY` (PostgreSQL 12); `pg_repack` for a table | `REINDEX` only | _whether `pg_repack` is offered_ |
| T6 partitions | `DETACH PARTITION … CONCURRENTLY` (PostgreSQL 14); `pg_partman` 5, maintenance run from the app's tick | core only | _`pg_partman` version, or "not taken"_ |
| T7 archive | `COPY` or `pg_dump` to write-once object storage; `pg_parquet` | core only | _the store and its write-once setting_ |
| K2 trigram order | `pg_trgm` GiST: `<->` and `<<->` | `pg_trgm` 1.6 | _the schema it is in_ |
| K3 ranked text | RUM (Supabase, self-hosted); `pg_textsearch` (Tiger, Cloud SQL); `pg_search` (self-hosted, AGPL) | none | _extension and version, or "not taken"_ |
| V0 graph index | pgvector HNSW with iterative scans (0.8.0); HNSW vacuum repairs from 0.8.4. RDS, Azure and AlloyDB offer 0.8.2, Cloud SQL 0.8.5, Neon 0.8.0 | pgvector 0.8.7 | _version; under 0.8.4 is a known risk_ |
| V1 half precision | pgvector `halfvec` (0.7.0); HNSW to a width of 4,000 | available | _available or not_ |
| V3 binary quantization | pgvector `bit` and `binary_quantize` (0.7.0, faster from 0.8.1); HNSW to 64,000 bits | available | _available or not_ |
| V5 disk-resident | pgvectorscale (Tiger, DigitalOcean), `pg_diskann` (Azure), ScaNN (AlloyDB), VectorChord | none | _extension and version, or "not taken"_ |

---

## Identity provider

| Requirement | Your IdP |
| --- | --- |
| Provider, tenant | _e.g. Entra / Okta / Google Workspace / Auth0; the tenant identifier_ |
| Console owner | _who can change how people sign in: a named person, not a team_ |
| Protocol | OIDC |
| Registered application | **One: the kernel's.** No app registers individually |
| Redirect URIs | _the kernel's, per environment, matched exactly (`JWT-16`): production, and local with its fixed-port loopback address, or a seeded stand-in's tunnel address (`WF-21`)_ |
| Environment manifests | _the path of each environment's manifest and the secret store its secret names resolve in (`guides/environments.md` "The environment manifest")_ |
| Local sign-in stand-in | _for a seeded stand-in: the stand-in, and the manifest field enabling it for `local` only (`guides/environments.md` "The local real stack")_ |
| Local tenant | _for a tenant-connected local environment: the tenant local signs in at (the client's own, or a test tenant), its console owner, where each machine's redirect address is listed, and how a developer credential is created with its expiry, read back and deleted (`guides/environments.md` "Test identities and data")_ |
| Tunnel | _for a seeded stand-in alone: the tunnel product for a client needing HTTPS, and where its hostname is set machine-locally (`guides/environments.md` "Connecting a real external client")_ |
| Requested scopes | _narrow: profile and offline access, typically_ |
| Signing algorithm | _pinned_ |
| Conditional access and MFA | _what the tenant enforces; phishing-resistant factors only (a hardware or platform authenticator, never an SMS code)_ |
| Client registration | _pre-registered clients, or metadata documents from allowlisted origins (`ClientMetadataConfig.origins`: per origin, one entry per app with its resource, audience and scopes, and optionally the exact `client_ids` it admits); open dynamic registration off (`MCP-21`)_ |
| Provider-specific calls | _none, or each one a departure (`doctrine-local/departures.md`)_ |
| Revocation | _how an account is disabled, and how long until it takes effect end to end, cached claims included; the account directory the composition names (`accountDirectory`, `IDN-09c`) and the permission its service identity holds, or none and the admin step that ends a leaver's access_ |
| Readback | _the sign-in proving a rotated client secret reached the running kernel; one refresh through the running kernel with the account directory on, proving its permission and tenant before people depend on it; the service principal reading back its grants; a connector principal replaced, never widened_ |
| Last access review | _date, and who_ |

### Identity-provider adapters

`@yourfriendaaron/kernel` has no built-in provider (`IDN-10`); one adapter,
passed to `createSignIn`, supplies the verifier.

| Adapter | Entry point | Configuration | Verifies |
| --- | --- | --- | --- |
| Microsoft Entra ID | `adapters/entra/verify`: `createEntraVerifier` | `tenants` (`id`, optional `issuer`), `audience` (the kernel's client id), `allowedEmailDomain`, optional `stableSubject`, `jwksUri`, `jwksCooldownMs` | The tenant's v2.0 issuer per token; RS256; JWKS refetched on an unknown `kid`; person keyed on `(tid, oid)` (`oid` alone for one tenant); `#EXT#` guests and other email domains refused |
| Google Workspace | `adapters/google/verify`: `createGoogleVerifier` | `audience` (the kernel's client id), `hostedDomain` | Both issuer spellings; keyed on `sub`; `hd` checked server side; email verified |

The account directory (`IDN-09c`) is a second, optional adapter, passed as
the composition's `accountDirectory`; without one a leaver keeps refreshing
until their access is removed (`remove_all_access`); signing them out
everywhere (`end_person_sessions`) ends their sessions but keeps their roles,
so the provider must also refuse their next sign-in. Which adapters prove
the fresh login `IDN-10a` asks for: the Entra adapter declares
`freshLogin`; add `auth_time` as an
optional ID token claim of the kernel's app registration, since a v2.0
token carries none by default. The Google adapter does not, since Google
documents no forced re-login and sends `auth_time` only on request behind
an admin setting; a person signed out there signs straight back in on a
device still signed in to Google.

| Adapter | Entry point | Configuration | Answers |
| --- | --- | --- | --- |
| Microsoft Entra ID | `adapters/entra/accounts`: `createEntraAccountDirectory`, with `managedIdentityGraphToken` for the token | `tenants` (the tenant ids the verifier accepts), `graphToken` (a Graph application token per tenant), `logger`; `stableSubject` when the verifier's is not the default | Graph `GET /v1.0/users/{oid}?$select=accountEnabled` as the service identity, which needs the application permission `User.Read.All`; `false` is disabled, `404` `Request_ResourceNotFound` deleted; any other answer is no answer, and a managed identity's token for another tenant is refused. `ownersOfAddress` (alias lookup, `identityAssertion.aliasDomains`): `GET /v1.0/users?$filter=proxyAddresses/any(x:x eq 'smtp:<address>')&$top=2` with no `ConsistencyLevel`, keeping only users that hold the address as an `smtp:` entry |

The console owner, the MFA policy and the review date are controls this
repository cannot audit from code: the platform stores no human credential, so
the defence against threat 1
(`guides/security.md` "Threat model: write yours first") lives in that
console. An unnamed owner is an unreviewed control; a blank date looks reviewed. Under the reference threat model, IdP revocation plus the kernel's grants
**is** the access control.

### Integration registrations and their permissions

**`CONN-11` worked on Microsoft Graph, one SharePoint site.**

- `Sites.Selected` plus a per-site grant is the narrowest combination
  SharePoint's file-conversion endpoint honors.
- `Files.SelectedOperations.Selected` looks tighter, but returns `403` against
  a site-level grant even when consented and present in the token.
- Never request `Files.ReadWrite.All` or `Sites.ReadWrite.All`: both are
  tenant-wide writes.

| Registration | Permission | Narrowed by | Negative test | Used by |
| --- | --- | --- | --- | --- |
| the integration's own app registration (`CONN-11`) | `Sites.Selected` (application) | per-site grant on the one site | `403` on `/sites/root/drive/root/children` | `docs.convert_file` |

### Changing a host: DNS and hosting steps

The vendor-neutral order is
`guides/new-app-runsheet.md` "Changing an app's host". Record how your vendors
do its first two steps and the webhook step:

| Step | How, on your platform |
| --- | --- |
| DNS record for the new subdomain | _record type, where managed, propagation observed_ |
| Attach the domain to the hosting project, issue TLS | _command or console path; issuance time_ |
| Identity-aware proxy fronting the new hostname | _where it is added_ |
| Webhook subscriptions whose notification URL is fixed at creation | _which vendors; the re-subscribe command_ |

### Why connectors are shaped this way

Rules: `contracts/connectors.md`.

- **Separate from identity.** OAuth-shaped flows blur authentication (kernel),
  in-platform authorization (kernel) and third-party delegation (the third
  party). "Sign in with vendor" hands identity to whichever vendor the app
  needed first.
- **Per-domain modules (`CONN-02`).** A connector's tokens are rows in one
  domain's schema, reachable only by its role (`DATA-01`, `DATA-05`), so the
  module belongs to that domain.
- **Per-(app × service) registrations (`CONN-08`).** Token isolation is the
  point; the extra consent prompt is the cost.
- **Background-run audit (`CONN-07`).** One row per webhook item buries the
  human-action rows; the run is the state-changing action (`AUD-03`).
- **Service integrations (`CONN-11`, `CONN-15`, `CONN-17`).** Application permissions are broad by
  default ("send mail" usually means "as anyone"). An unverified narrowing is
  an assumption. Per-app registrations buy no isolation when every app acts as
  one identity. Silently dropping external mail gives a sender no oracle about
  the automation. The inventory makes the most-shared credential's blast
  radius readable at a glance.
- **The threat model.** The platform threat model says nothing about external
  services. The third party decides what a token grants and may revoke it; a
  leaked connector token compromises the user's third-party account, not
  platform identity.

---

## Message provider

Rules: `contracts/notifications.md`.

| Requirement | Your provider |
| --- | --- |
| Vendor | _e.g. Microsoft Graph / Amazon SES / Postmark_ |
| Sender identity | _one address; SPF, DKIM and DMARC_ |
| Idempotency support | _its idempotency header, else a message id from the row's key_ |
| Permission and its narrowing | _the row below_ |
| Console owner | _a named person_ |
| Local capture | _the local and test capture provider_ |

| Registration | Permission | Narrowed by | Negative test | Used by |
| --- | --- | --- | --- | --- |
| the shared registration (`CONN-15`) | `Mail.Send` through Exchange RBAC for Applications, none consented in Entra | a management scope holding one shared mailbox; proven on a real tenant | a token with no Graph roles sends as the scoped mailbox (`202`); as another, `403 ErrorAccessDenied` | `deliver_notifications` |

---

## Channel provider

Rules: `contracts/contacts.md`, `CONN-20`. The port, `ChannelProvider` in
`packages/capability`; one adapter per vendor, taking `fetch`:

- `send({ contact_id, channel, kind, rendered, template_id? },
  idempotency_key, { resolveAddress })` → a `MessageSendResult`, `sent`
  carrying `provider_message_id`.
- `status(provider_message_id)` → `delivered`, `undelivered`, `pending` or
  `unknown`.
- `verifyInbound(request)`, then `parseInbound(request)` → messages,
  receipts, opt-outs.
- `channels` and `name`.

Local and test use `createScriptedChannelProvider` (captured sends,
scripted outcomes, signed inbound, no network). Every adapter passes
`runChannelProviderKit({ build(fetch), exchanges, secrets })` from
`@yourfriendaaron/capability/testing`, proving: `400`, `413`, `422`
refused; `429`, `5xx`, network down unavailable with `retry_after`; no
answer a timeout; one key per retry; tampered, stale or replayed inbound
refused before parsing; receipts and opt-outs normalised; no address or
body in a log, thrown message or error.

| Requirement | Your provider |
| --- | --- |
| Vendor | _e.g. Twilio (SMS, voice), Meta's WhatsApp Cloud API_ |
| Numbers | _each number; WhatsApp verification and templates_ |
| Inbound signing | _the signature scheme, and whether it signs a timestamp_ |
| Idempotency support | _its idempotency header, else a message id from the row's key_ |
| Console owner | _a named person_ |
| Bills | _per-message price and who pays_ |

---

## Model provider

- **Provider, model**: _e.g. Anthropic Messages API; pinned model id_.
- **Cache breakpoints per request**: _the maximum `MCP-29`'s check holds: four
  `cache_control` markers on Anthropic_.
- **Cache lifetime**: _the prefix's TTL, e.g. Anthropic's `ttl: "1h"`_.

---

## Agent sandbox provider

Rules: `SEC-31`. The port, `AgentSandbox`:
`run({ code, files, ceiling, wall_clock_s, egress: { host, secret? }[] })` →
`{ stdout, stderr, files, exit, egress_refusals }`, output capped at 1 MiB.
Every adapter passes the sandbox kit in `packages/conformance`.

| Requirement | Your provider |
| --- | --- |
| Vendor | _a hosted sandbox service, or the client's own isolation_ |
| Isolation | _per run; no credential or network beyond declared egress_ |
| Secret substitution | _where a named secret is inserted, towards its declared host only_ |
| Ceiling and wall clock | _how compute is capped and a run stopped at its deadline_ |
| Account and bill | _the account, its console owner, its compute bill_ |
| Local | _the core's in-memory stand-in_ |

---

## Payment provider

Rules: `CONN-22`, `CAP-34`, `SEC-34`. The port is `PaymentProvider` in
`packages/capability`, registered as `payments`; one adapter per vendor,
taking `fetch`.

Local and test use `createScriptedPaymentProvider` (scripted vendor
outcomes, `movesPerKey` and `movesPerRecord`, no network). Every adapter
passes `runPaymentProviderKit({ create(fetch), exchanges })` from
`@yourfriendaaron/capability/testing` over one JSON file of recorded
exchanges, `{ case, request: { method, url, body }, response: { status,
body } }[]`, headers and secrets redacted, proving: `400`, `422` refused;
`429`, `5xx`, no answer retryable; one key per retry, refused with another
payload; `record_ref` carried; integer minor units, code and exponent; an
unsupported currency or rail, or a refund above the remainder, refused;
partial refunds summing exactly; every vendor state mapped; no account
number logged, thrown or returned.
Pass the optional `on_warning` as well to hear the cases no check fails
(`PAYMENT_KIT_WARNINGS`), such as an unanswered refund reported refused or a
payout retried under a new key; a warning never changes the kit's `ok`.

| Requirement | Your provider |
| --- | --- |
| Vendor | _e.g. Stripe; a bank payout API_ |
| Rails and currencies | _`card_link`, `bank`; its currencies_ |
| Fees | _the fee ceiling per rail and currency_ |
| Idempotency and metadata | _its idempotency header; the field holding `record_ref`_ |
| Outcome windows | _link expiry; payout settlement time_ |
| Console owner | _a named person; the kit's test account_ |

---

## CI

| Requirement | Your CI |
| --- | --- |
| System, config location | _the CI system and its config path; any forge's CI or another runner meets `WF-18`_ |
| Runner | _hosted or self-hosted, where it runs and what it reaches (`guides/security.md`)_; this repository's runs on its own self-hosted runner |
| **The required check** | _its name and the jobs it aggregates_ (`WF-18`): lint, the tests, `check-docs`, the upgrade-manifest check where packages publish, and the secret scan, each the root `package.json` script a developer runs; this repository's is `ci` |
| Local equivalent | _the same root `package.json` scripts_; nothing local gates a merge |
| Registry snapshot | Each app's snapshot test compares the committed file with the serialized registry inside `pnpm test` (`CAP-14`) |
| **Registry snapshot base** | The snapshot test's delta gate and compatibility check read the merge base with `SNAPSHOT_BASE`, a branch or commit sha (`main` when unset), and in CI fail when they find none. Set it to the merge proposal's base, with the history down to it: GitHub Actions, `SNAPSHOT_BASE: ${{ github.event.pull_request.base.sha }}` on the test step and `fetch-depth: 0` on `actions/checkout`; GitLab CI, `export SNAPSHOT_BASE="${CI_MERGE_REQUEST_TARGET_BRANCH_SHA:-$CI_MERGE_REQUEST_DIFF_BASE_SHA}"` before the tests, with `GIT_DEPTH: "0"`; _another CI, its merge proposal's base sha_ |
| Secret scanning | gitleaks 8.30.1, a pinned release verified against its published sha256, over every commit the pull request adds, in the required check, which also refuses an undated or expired `.gitleaks.toml` suppression (`SEC-04`, `WF-18`) |
| **CI steps pinned to immutable refs** | _every third-party CI step pinned to a commit, never a tag or branch: a tag is a standing write grant for whoever owns it (`SEC-19a`), held by the adopter's own CI, since no check in the core reads a CI file_ |
| Dependency scanning | This repository's is `guides/security.md` "Dependencies"; _an adopter names its own tool and cadence_ |
| **Dependency update proposals** | Renovate (`renovate.json`): one weekly batch of minor, patch and digest updates, weekly lock file maintenance and security fixes at any time, each a pull request through the gate behind the release-age floor, under a ceiling of open pull requests; a major, Carbon and Playwright open on the director's tick. Never a resolution the build takes (`SEC-19`) |

---

## Local development

Each app's port is `local.port` in its declaration (`apps/<app>/app.json`),
and its start commands are its `local.stack` module's: the local stack, its
redirect URIs and this machine's table of apps are derived from the
declarations, never written here (`ARCH-26`). `discoverApps` refuses two apps
on one port, which would otherwise fail sign-in exactly like a misconfigured
provider.

| Requirement | Your tool |
| --- | --- |
| Local hostname and certificate | _how each app's `https` loopback origin is named and trusted_ |
| Local database | _how it starts and how it is seeded_ |
| Test token | _how one is obtained_ |

---

## Vendor-specific traps

Format: **what happened** → **why** → **what to do instead**. Add one when it
cost more than five minutes: cases where following doctrine literally goes
wrong on your vendor.

**The package manager installs from a command meant only to run one.** → A
`pnpm exec` in a tree without a complete install runs its own, unfrozen
install (pnpm 12.8.1: with only a `package.json`, `pnpm exec tsc --version`
created `node_modules/` and **wrote a `pnpm-lock.yaml`**). An install allowed
to resolve is one an attacker can steer
(`guides/agent-environment.md` "Installs are lockfile-frozen, with hash verification",
`SEC-19`), and it takes a dependency decision `WF-08` reserves for the
director. → Install with `pnpm install --frozen-lockfile`
before running anything, and treat a lockfile
that appears or changes during a run as this trap.

**A disabled image optimizer still answers.** → Next.js on Vercel serves
`/_next/image` at the platform layer, above the app's middleware, so the auth
gate never sees the request; `images.unoptimized` changes only what the client
requests. → List it among the default routes in §"Hosting platform" and probe
it unauthenticated on the deployed URL
(`guides/security.md` "Routes the framework and host serve by default").

**A Microsoft Graph message id changes when the message changes folder.**
→ Graph's default ids are not immutable, so a moved message orphans the
local row. → Send `Prefer: IdType="ImmutableId"` on every call and store
that form (`CONN-24`).

**`cdk synth` warns that Aurora PostgreSQL 18.6 is not a valid engine
version.** → The CDK CLI's CloudFormation schema lists Aurora PostgreSQL only
to 18.4 (CLI 2.1148.0), rule `CloudFormation-Validate::E9006`;
`Annotations.acknowledgeWarning` does not silence it. →
`Validations.of(cluster).acknowledge({ id: "CloudFormation-Validate::E9006", reason })`
until a CLI lists 18.6.

---

## Optional providers: evaluated, not adopted

A provider evaluated and not adopted is a decided comment on the epic that
weighed it, a decision record only when it passes the three-part test
(`guides/plan-tracking.md` "Decision records"). Nothing in `packages/` exists
for such a provider; an app adopting one takes the dependency word (`WF-08`).
