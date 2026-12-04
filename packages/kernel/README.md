# @yourfriendaaron/kernel

**The kernel's shared parts, so your system starts from a kernel that already
runs in production instead of building one.** The kernel is the privileged
app every other app trusts: it keeps the one audit log, and it holds identity
and permissions.

This package holds the parts every kernel needs and no host changes:

- **The audit log.** Every app's records land in one log the kernel chains
  together, so a rewritten or deleted record shows up when the chain is
  checked. The package validates each record, accepts it only under the app
  its writing service is bound to (`bind_service_app`), appends it, anchors
  each month, verifies the chain, drops expired months only once they are
  anchored and exported, and gives the admin pages their reading of the log.
- **What the kernel runs on.** Its ids, its units of work and transactions
  (runtime-pg's, under the kernel's names), its freeze and spend-record stores, and the daily retention of its runtime
  tables.
- **Who is signed in, and what they may do.** People sign in at your
  organisation's own identity provider and nowhere else: the package has no
  passwords and no built-in provider, and a kernel composed without one does
  not start. It keeps one row per person keyed on the provider's stable
  subject, the apps, roles and grants, and the signing keys.
- **The authorization server your apps and agent clients use.** `/authorize`
  with PKCE and consent, `/token` with code, refresh, client credentials and
  token exchange, RFC 8628 device enrollment for a screen, client-secret
  checks with a failure window, the `/authorize` and device limits,
  sign-out's chain and the server metadata, as functions with no transport in
  them: your kernel's HTTP surface calls them.

- **The kernel's capabilities.** The audit log's write and reads, grants,
  Authorization (every app's people, roles, invites and requests, removing all of a person's access, and the opt-in welcome and role-change alert email that `welcomeNotifications` and `roleChangeAlerts` turn on), web clients, displays,
  service principals, the kill switch, the signing keys' rotation, spend reports,
  the spend policy, an app's sign-out revoke, and the model provider
  credentials' rotation, declared into the registry
  your kernel owns, beside its own. Displays, cloud agents, the agent
  ledger, the inbox, mandates and model credentials are optional areas (`contracts/scope.md`):
  declare only those you use: an area's pages and admin navigation links are
  served only when it is declared.
- **The HTTP surface and the admin pages.** The protocol routes, the consent
  and sign-out pages, and the admin home, the Authorization page with a page
  per person, audit log, spend page, kill switch and model credentials page, named with your product and your apps.
- **The whole kernel, assembled from your settings.** The runtime, the four
  modes your host runs (`serve`, and the `tick`, `audit-ops` and
  `partition-ahead` jobs your scheduler starts), the operator commands (the
  cold start, the first administrator, the reconcile of roles and machine
  grants, a service principal's revoke, an emergency signing-key rotation) and the database connection, with a static password or
  an Azure managed identity.
- **Its own database schema.** One baseline file and the migrations after it,
  run under the package's own key in your migration ledger. A database whose
  kernel tables an earlier history already built adopts the baseline without
  running it, and only when every table, index and constraint matches; any
  difference stops the run before it changes anything.

## Import by module

Each module is its own import path, laid out as a kernel's `src/` is:

| Import | What it gives you |
| --- | --- |
| `@yourfriendaaron/kernel/id/ulid` | Prefixed ids (`usr_`, `svc_`, `tok_`, `aud_`) and run ids |
| `@yourfriendaaron/kernel/db-client` | `SqlClient`, `KernelDatabase`, `beginTransaction`, `inTransaction`, `enclosedIn` |
| `@yourfriendaaron/kernel/db/runtime/units` | `createKernelHandles`, one unit of work per invocation |
| `@yourfriendaaron/kernel/db/runtime/*` | The freeze and spend-record stores, and the retention deletes the kernel's tick runs |
| `@yourfriendaaron/kernel/db/audit/*` | The chain, the store, envelope validation with the tokenless map it admits (`AUD-06` 6d): `TOKENLESS_PRE_AUTH_ACTIONS`, the actions any principal may write with no token, and `TOKENLESS_OPERATOR_ACTIONS`, the (operator, action) pairs, the feed store, the table schema and the audit jobs |
| `@yourfriendaaron/kernel/domain/audit` | Appending and reading the log, and the rows the kernel writes for itself |
| `@yourfriendaaron/kernel/domain/audit-feed` | The admin feed: views, filters and background counts |
| `@yourfriendaaron/kernel/identity/policy` | `configureKernelIdentity`: what the identity and protocol modules read from your kernel |
| `@yourfriendaaron/kernel/identity/provider` | The identity-provider port: `createOidcVerifier` over an adapter's profile, and the sign-in failure types |
| `@yourfriendaaron/kernel/identity/sign-in` | `createSignIn`, which refuses without a provider, and `signInWithProviderToken` |
| `@yourfriendaaron/kernel/identity/*` | The one mint (`claims`), the resource list, the agent connectors and the ordinary-client ceilings |
| `@yourfriendaaron/kernel/db/identity/*` | The user, grant, client, consent, code, refresh-token and signing-key stores, the client-auth limiter, token retention and the role bootstrap |
| `@yourfriendaaron/kernel/domain/grants` | Granting and revoking a role, and the scopes a grant resolves to |
| `@yourfriendaaron/kernel/protocol/*` | Authorize, token, PKCE and state, client authentication and secrets, the `/authorize` limits, cookies, sign-out's chain, the page token, the server metadata, and clients known by a metadata document (`client-metadata`, its pinned fetch and `private_key_jwt` assertions) |
| `@yourfriendaaron/kernel/identity/scopes` | The kernel's own scope group, its human-only scopes, its first-party ceiling, `kernel.admin`, `kernel.agent_sponsor` and the admin pages' scopes |
| `@yourfriendaaron/kernel/identity/app-definition` | `KernelAppDefinition`: how your kernel describes each app it serves |
| `@yourfriendaaron/kernel/capabilities/declare` | `declareKernelCapabilities(options, registry)`, or each area's `declare…` under `capabilities/<domain>/<resource>` |
| `@yourfriendaaron/kernel/domain/*` | Web clients, service principals, the kill switch, the spend policy and reports, and sign-out's family revoke |
| `@yourfriendaaron/kernel/surfaces/config` | `configureKernelSurfaces`: what the HTTP surface and pages read from your kernel |
| `@yourfriendaaron/kernel/surfaces/server` | `createKernelApp` and `startKernelServer` over your runtime, and `NON_PROBLEM_ROUTES`: the routes whose refusal is an OAuth error body or a page rather than a problem document (`ERR-01`) |
| `@yourfriendaaron/kernel/surfaces/*` | The protocol surface (`protocol-surface`), sign-out, and each admin page and its routes |
| `@yourfriendaaron/kernel/admin.scss` | The kernel pages' layout, theme and motion stylesheet (a page change cross-fades and a feed row or the audit filters open with motion, with no script, still under reduced motion), which your kernel compiles and serves as `/admin.css` and every kernel page links |
| `@yourfriendaaron/kernel/composition` | `configureKernelComposition`: what the runtime, the modes and the commands read from your kernel |
| `@yourfriendaaron/kernel/runtime` | `createKernelRuntime`: the pipeline's ports over your database, and the `tick` your scheduler runs |
| `@yourfriendaaron/kernel/main` | `main(argv)` with its four modes, `createPool`, `ensureSigningKey` and `providerDeps` |
| `@yourfriendaaron/kernel/database` | The database credential port, `openPool`, `closePool` and `closeListener` |
| `@yourfriendaaron/kernel/conformance` | `KERNEL_REACH_NOT_OWED` and `kernelReachNotOwedFor`, the package's answers to the pack's source-reach check; `KERNEL_SURFACE_OMISSIONS`, its `CAP-15` record of each surface a kernel capability is off, for the surface-record check's `surfaceOmissions` |
| `@yourfriendaaron/kernel/log-events` | The kernel's log events and `createKernelLogger`, for a kernel with no events of its own |
| `@yourfriendaaron/kernel/commands/migrate` | `migrateKernel` and `migrate`: the package's migrations and its role split, rendered for your role names |
| `@yourfriendaaron/kernel/commands/*` | The cold start, the first administrator's grant, the reconcile of roles and machine grants, a service principal's revoke, and the role split |
| `@yourfriendaaron/kernel/adapters/static-credential/credential` | A database URL carrying its own password |
| `@yourfriendaaron/kernel/adapters/azure-managed-identity/credential` | An Azure managed identity's token, cached until five minutes before it expires, and the warm pool it wants |
| `@yourfriendaaron/kernel/adapters/entra/verify` | The Microsoft Entra ID adapter: people keyed on `(tid, oid)`, the issuer checked per token against your tenants, the JWKS refetched on an unknown `kid`, and the guest and email-domain gate |
| `@yourfriendaaron/kernel/adapters/google/verify` | The Google Workspace adapter: people keyed on `sub`, both issuer spellings Google signs under, the `hd` claim checked against your Workspace domain on the verified token, a verified email required, and the JWKS refetched on an unknown `kid` |

## What your kernel passes in

The package reads no environment and names no host. Your kernel passes:

- **Its build stamp** to the audit retention job (`runRetention` and
  `runAuditOps` take `build_stamp: () => string`), read only when a month is
  dropped.
- **Its admin pages' own reads** to the feed (`readFeed`'s
  `quiet_actions`), when its pages add reads beyond the package's list.
- **Its identity configuration**, once at boot, before anything serves
  (`configureKernelIdentity`): its issuer and environment manifest, its agent
  connectors, the committed scope list of each agent client and app service
  account (`machineGrants`), and the apps it serves (`apps`): each app's scope
  group, the scopes only a person may hold, its first-party client's ceiling,
  its roles, the capabilities the kill switch can name (an agent tool with its
  required scope, for the grant coverage report), the admin pages' words for it,
  and whether it is in the spend policy. A role may carry a `description`,
  which the Authorization page shows in place of its scopes. The
  kernel's own group, ceiling and role are the package's. Until it is set,
  every identity read refuses with `KernelConfigError`.
- **Its surfaces' configuration**, once at boot (`configureKernelSurfaces`):
  the product name the pages carry, the error type base, its audience and
  port, the committed page assets (the compiled stylesheets, the live feed's
  script, the font directory, the favicons and, optionally, the logo: a
  committed SVG with a viewBox, served before sign-in at `/logo-<hash>.svg`
  and drawn 16 px high in the header, with `logoDescent`, its wordmark's
  descent below the glyph baseline in px at that height, to set it on the
  name's baseline), the short name the pages outside admin
  carry (`shortName`, default `os`), its identity provider, its
  logger, and the domain the Authorization page invites on
  (`inviteEmailDomain`; absent, every invite is refused and the invite form
  is hidden), and, optionally, the people directory its invite field suggests
  people from (`peopleDirectory`: a `provider` name and a `search` over your
  identity provider's directory; absent, the field is a plain address box).
- **Its registry** to `declareKernelCapabilities`, with the pipeline's freeze
  port and the client-secret MAC, and optionally the feed's quiet reads and a
  grant hook (`onGrantChange`) that runs in the same unit after a grant or
  revoke. The package keeps no registry of its own: declare your own
  capabilities through the same registry. It declares Authorization's seven
  fixed capabilities for every app the kernel serves: `list_authorization`,
  `read_person_authorization`, `invite_user`, `cancel_invite`,
  `dismiss_access_request`, `set_app_role` and `search_people_directory`, over the invites and marks the
  package's migrations hold. `grant_role` and `invite_user` consume a person's
  invite, `set_app_role` and `revoke_role` mark them removed when no role on
  the app remains, and neither removes the last `kernel.admin` (a `409`). With
  no `onSignedIn` of yours, an invite is redeemed at the person's next sign-in
  with a `kernel.redeem_invite` row.
- **Its composition**, once at boot (`configureKernelComposition`): its
  build stamp and three keys (signing keys at rest, the authorize flow's
  state, the client-secret MAC), its database URL and credential adapter, how
  many proxies sit in front of it (`trustedProxyHops`), and, where it has
  them, its pool warmth, listener and TLS, migration URL, database role names,
  ledger schema, identity provider's sign-in leg, registry, sign-in hook,
  logger, cold-start app, first administrator and secret store
  (`secretStore`, below). `serve` refuses to start
  without a sign-in leg. Each value is a function read when it is needed, so a
  job never reads the sign-in leg's client secret.
- **Its identity provider** to `createSignIn`, such as
  `createEntraVerifier({ tenants, audience, allowedEmailDomain })` or
  `createGoogleVerifier({ audience, hostedDomain })`.
- **Its live identifiers, where it already has rows or sessions:** the
  client-secret MAC labels its stored verifiers were sealed under
  (`clientSecretMacLabels`), and the session and sign-in flow cookie names
  its browsers hold (`cookieNames`), and the database role names its grants
  already name (`databaseRoles`). A new kernel takes the neutral defaults.
  An Entra kernel whose people are already keyed on `oid` alone passes
  `stableSubject: "object"` with its one tenant.

**Model provider credentials.** A kernel administrator rotates a model
provider key from the model credentials page, which the Settings page (the
header's gear) links to, with no terminal session. Pass
`secretStore: () => SecretStoreWriter` to `configureKernelComposition`: your
adapter over the host's secret store lists each credential by name, label and
vendor console link, and writes a new value under a name; it never reads a
value back. It lists at most 64 credentials: a longer list is refused when
the kernel's capabilities are declared, since the page shows every one it
lists and REST could otherwise rotate one it never shows. The page lists each credential, its last rotation and each app's
last read (on the current key or the previous one), and links to the
vendor's console to mint the key; it never shows a value. A rotation takes the
pasted value with a confirmation box, writes it to the store, records only the
name, instant, person and version, and is audited with the value kept out of
the row (`rotate_model_credential`, `restricted`). Only a person holding
`kernel:model_credential.write` rotates; that scope is human-only and the
admin role's. An app reads the key through `createModelCredentialReader` from
`@yourfriendaaron/capability`, which re-reads after its TTL and at once after
the provider refuses the key, so a rotation reaches it with no restart, and
reports each read with `createKernelModelCredentialReport` under a service
token holding `kernel:model_credential.report`, which the kernel folds into every
app's committed service grant. With no `secretStore` the page
lists nothing and a rotation answers `404`.

Four choices are yours, off or at the package's value unless you pass them:

- **`skipConsentWhenApproved`**: `GET /authorize` issues the code without the
  consent page when the person's stored approval for the client already covers
  every scope and the redirect URI is one the client's document lists
  exactly. A loopback redirect on another port always shows the page. Off:
  the code is issued from the consent submission only.
- **`consentStorage`**: what an approval records as the person's stored
  consent for the client. `"accumulate"`, the default: the stored scopes
  joined with the approved ones, so a later request for fewer keeps the wider
  approval, and with `skipConsentWhenApproved` a later request back up to it
  skips the page. `"replace"`: the approved scopes of the app requested
  stand for that app's, so the approval narrows with each request and any
  request wider than the last one shows the page; other apps' approvals are
  kept. Either way the approval is one write, so two approvals at once for
  different apps both stand.
- **`subjectTokenExchange`**: what bounds an app client that exchanges a
  person's `subject_token` (`JWT-17`). `"consent"`, the default: the person's
  stored consent for the client, as the `act_sub` exchange reads it.
  `"client-grant"`: the client's own grant, its agent grant or none for an
  ordinary client, so an ordinary client's exchanged token carries no scope.
  The stored consent is required either way, and the `act_sub` exchange is
  bounded by the consent under both.
- **The `/authorize` windows** (`createAuthorizeLimits`' `callerLimit` and
  `personLimit`): a request with no session is limited per caller address
  before any client is read, a signed-in one per person and client, never per
  client alone, since a client id is public.

Two departures from the doctrine are the package's defaults: no kernel
capability lists `mcp` (the kernel is reached through its pages, `rest` and
`cli`), and the kill switch's list returns its whole bounded set unpaged, so a
freeze is never hidden behind a page link.

Some kernel capabilities delete a row and declare `write`, not `destructive`:
`revoke_role` removes one grant, which `grant_role` restores, and a revoke is
the containment act, which the destructive rate limit and the fail-closed
gate on degraded claims must not hold back (`AUTHZ-08`);
`clear_spend_policy_override` removes one person's cap for one bucket, which
`set_spend_policy_override` sets again; `cancel_invite` removes one invite,
which `invite_user` makes again; and `grant_role` consumes the invite and
marks its grant replaces. The conformance pack's source-reach check
(`CAP-08`) walks the installed package when your reach options pass it in
`packages` (`readPackageSource(root, "@yourfriendaaron/kernel")`) and finds
those deletes, and more paths where a handler calls one method of a store
whose factory holds another capability's delete. The package ships the
reason for each in `@yourfriendaaron/kernel/conformance`: splice
`kernelReachNotOwedFor(<the kernel capabilities your snapshot serves>)` into
your `notOwed`, or `KERNEL_REACH_NOT_OWED` when you serve them all. The pack
fails an entry that matches nothing, which is why the filtered form exists,
and the package's own test fails if the list loses an entry.

Client registrations are matched against the kernel's own client table, written
only by the audited registration path; the environment manifest names the
resources and audiences.

**MCP clients that bring their own metadata document.** Under the MCP
2026-07-28 authorization revision a client can use the HTTPS URL of a JSON
document it hosts as its `client_id`. Your kernel accepts such clients only
from the origins you allowlist, and none by default:

- List each origin in the composition's `clientMetadata.origins`, with the
  app its clients may reach (`resource`), the one audience they may target
  (`audience`, such as the app's `/mcp`) and the most a token may carry
  (`scopes`). An origin whose clients reach several apps takes one entry per
  app; the `resource` the client sends at `/authorize` and `/token`
  (RFC 8707) chooses the entry. `/authorize` refuses a request naming none
  `invalid_target` when there are several; `/token` may omit it, and the
  code's or the refresh token's app stands. Two entries with the same origin
  and resource fail at start. An entry with `client_ids` admits only those
  exact URLs, such as `https://client.example.com/oauth/metadata.json`,
  and fetches no other path on the origin. An origin's entries all list
  `client_ids` or none does; a mix fails at start. The document supplies only the
  client's name for the consent page, its redirect URIs (HTTPS, or http on a
  loopback host, as for a registered client), and whether it signs in at
  `/token` with PKCE alone or with a key it publishes (`private_key_jwt`).
  Redirects match exactly, except that a loopback one matches with any port
  (RFC 8252 7.3), since a desktop client listens where it can;
  `http://localhost` never matches `http://127.0.0.1`. The consent page for a
  loopback redirect warns that any program listening there could receive the
  approval.
- A token carries what the person holds on the app, within the entry's
  `scopes` and what the client asked for: a client that asks for every scope
  gets the person's own, never a refusal (`JWT-17`). A signed-in person who
  holds no role on the app gets a page naming the app, the host that
  publishes the client, and the people who can grant access (holders of
  `kernel:grant.write`), with nothing to approve.
- An access token lasts 5 minutes. The refresh token rotates on every use
  and expires after 30 days unused, so a person who uses the client within
  that window is not asked to sign in again; each refresh re-reads their
  account, consent and roles.
- Each client gets its own client row, keyed by its URL and written by the
  serving process under the database's row policies, so approvals, tokens and
  audit rows name the client that acted. Nothing is fetched or written until
  the person has signed in. The consent page shows the document's name, the
  host it is published at and the host the code goes to, and warns when the
  code can only go to a program on the person's own machine.
- The fetch resolves the host once, refuses private, loopback and other
  special-use addresses, pins the connection, follows no redirect, and caps
  size (5 KB) and time (5 s). Each client, and each origin over all its
  clients, has a fetch window, each fetch is
  audited, documents are reused as their cache headers say for at most an
  hour, and an approval holds only for the document it was given for: a
  changed document asks the person again.
- Nothing is decided on a document past its freshness, so a key the client
  rotates out stops working when its document's cache lifetime ends.
  Refetching a document the kernel already accepted counts only against that
  client's own window, so other traffic on the origin cannot lock it out;
  when that window is spent, `/token` answers `503` with `Retry-After` and
  the client retries.

**Auto-connect: an organisation's people reach an app signed in, with no
consent page.** An assistant that signs your people in through your
organisation's identity provider, such as Claude with enterprise-managed
authorization, can present an identity assertion (an ID-JAG, over RFC 7523's
jwt-bearer grant) at `/token` instead of sending each person through
`/authorize`. It is off until you turn it on twice:

- Set `identityAssertion: { issuer }` on the kernel composition, the
  assistant vendor's assertion issuer as an exact https URL. The server
  metadata then lists the grant; without it `/token` answers
  `unsupported_grant_type`.
- Set `identity_assertion: true` on the `clientMetadata.origins` entry of
  each app that takes it. That is your approval for everyone who can reach
  the app; an entry without it refuses the grant.

The kernel fetches the issuer's discovery document and key set through the
same pinned fetch as a metadata document, checks the assertion's issuer,
signature (ES256 or RS256), type, audience, client, subject, times and
single use, and finds the person by the assertion's email among people who
have signed in to the kernel, case ignored; an alias domain (below) also
reaches people who never have. A person with
no role on the app, an address two people share, a person disabled at the
identity provider, and a person whose sessions were ended who has not signed
in since are refused. The token is the one a consent would have given, with
no refresh token: the assistant presents a new assertion when it expires.

When your people's assistant accounts use a mailbox alias rather than the
address they sign in with, set `identityAssertion.aliasDomains` to the mail
domains their aliases live in (for example `["example.com"]`). It needs an
`accountDirectory` that answers `ownersOfAddress`; the Entra adapter does,
with the `User.Read.All` permission it already holds (pass it the verifier's
`stableSubject` if that is not the default). An address no one signed in with
is then looked up in your identity provider's directory: exactly one enabled
account must hold it. A person who never signed in to the kernel is signed in
for the first time when an automatic grant gives the address they sign in
with (the directory's `signInAddress`, the Entra `userPrincipalName`) a role
on the app: their kernel user is created and their automatic grants applied,
nothing else. A guest account, and an address a kernel user already signs in
with under another subject, are refused. Anyone else must sign in to the
kernel once. Removing the alias at the provider stops it matching at once. A
directory that fails or is slow answers `503`, and the assistant retries.

Each assistant account stays linked to the one person it first signed in,
so if you later give an address or alias to someone else, the old account
never signs in the new person. A person holds one linked account per
assistant issuer; when they move to a new one, ending their sessions
(`end_person_sessions`) releases the old link.

Every authorization response, an error included, names your kernel in `iss`
(RFC 9207), and the server metadata says it does. The metadata also names
`/revoke` (RFC 7009), where a client ends the session its refresh token
holds: it signs in as at `/token`, gets `200` whether or not the token was
its own, and `400 invalid_request` when it sends no token.

The SQL names the `kernel` schema. Your deploy runs `migrate`, then
`reconcile`, before the new release starts. The reconcile writes the roles,
applies each committed scope list to its service account in place with an
audit row naming the old and new lists, and logs each agent tool an agent
client's scopes do not reach. It needs the migration connection and your
manifest, and, once you commit a scope list, your build stamp; no other
secret. Install it beside
`@yourfriendaaron/capability`, `jose` and `zod`, which it shares with
your app; a kernel that serves the surfaces also installs `hono`, `react`,
`react-dom`, `@carbon/react`, `@carbon/styles` and
`@yourfriendaaron/design-system`.
