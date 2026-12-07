# Kernel runsheet

> Tier 2 guide · Status: stable
> Governs: standing up or materially changing the kernel; read end to end
> Paths: `apps/kernel/**`

The kernel owns identity, authorization, audit and the capability registry for
every app (`contracts/architecture.md` "The kernel"; why:
`guides/architecture.md` "The kernel"). It is `@yourfriendaaron/kernel`
configured, not rebuilt: the package holds the parts, `apps/kernel` the
settings and the few parts the package does not carry, each named in its
stage. Prove the stages in order. The package's README lists every import.

## Who does what

| Step | Who |
| --- | --- |
| Register the kernel with the identity provider | Director |
| Provision the database | Director |
| Create the developer credentials and loopback callbacks at the tenant | Whoever the engagement page names |
| Sign in at the tenant | A person, never the agent |
| Approve each stage before the next | Director |
| Everything else | Agent |

**The console steps are asked for together, once.** These need a console
the agent cannot reach without a cloud credential: the kernel's registration
and redirect URIs, the tenant's admin consent, the database, the secrets
project and machine account, the host's secret bindings and DNS. They go out
as one list at kickoff, each a `human` bead.

---

## Stage 0: Decisions to write down first

| Decision | Notes |
| --- | --- |
| Kernel hostname and issuer URL | Short and permanent; the issuer (the identity configuration's `issuer`) is exactly the hostname, no trailing slash, in every token's `iss` (`JWT-18`). Changing it forces every user to sign in again (`guides/new-app-runsheet.md` "Changing an app's host"). |
| Identity-provider adapter | Entra or Google Workspace, with its fields (`guides/platform-adapters.md` "Identity provider"). |
| Database credential adapter | Static password or Azure managed identity (`guides/platform-adapters.md` "Database host"). |
| Database role names and ledger schema | The package's defaults (`kernel_owner`, `kernel_runtime`, `kernel_operator`, `kernel_readonly`), or an existing database's (`databaseRoles`, `migrationTrackingSchema`). |
| Algorithm, lifetimes, identifiers | The package's: RS256 with a published key id (`JWT-02`), lifetimes within `JWT-05`, prefixed ULIDs (`usr_`, `svc_`, `tok_`, `aud_`). |
| Roles and scopes | Per app, its kernel parts in its own directory: a `KernelAppDefinition` without its name (scope group, human-only scopes, ceiling, roles with an optional description, labels, spend policy) and its machine scopes. The composition builds the definitions from the declarations with `declaredKernelApps` (`@yourfriendaaron/kernel/declared-apps`), never from a list of apps (`ARCH-26`). Roles bundle scopes (admin, user, viewer); scopes are capability-named (`jwt-claims.md` "Scope naming"). |
| Domain name | Your own domains' `src/db/<domain>/schema.ts` (`DATA-02`); the kernel's tables are the package's. |
| Local tenant | From the engagement page: the tenant local connects to, the accounts that sign in, who creates the developer credentials and loopback callbacks, and what handover removes (`SEC-20`). |
| Local addresses | One fixed `https` loopback origin per app, at the `local.port` its declaration (`apps/<app>/app.json`) holds; the kernel's declaration is the first (`guides/platform-adapters.md` "Local development"). |
| MCP endpoint | None by default: no caller on the surface (`CAP-15`), so no departure. Serving one is the director's word. |

The issuer and the adapter hurt most to change. Write every answer into
`ADOPTION-MANIFEST.md` before stage 1 (scopes in its "The first dozen
scopes").

### Install and compose

1. **Install** `@yourfriendaaron/kernel` with its peers: `capability`,
   `runtime-pg`, `drizzle-orm`, `jose` and `zod`, and for the surfaces `hono`,
   `react`, `react-dom`, `@carbon/react`, `@carbon/styles` and the design
   system. The composition reads the declarations when it runs, so the
   deployed artifact carries `apps/*/app.json` with each app's kernel parts
   and capability snapshot.
2. **Configure once at boot, before anything serves or runs:**
   `configureKernelIdentity` (issuer, manifest, connectors, apps),
   `configureKernelSurfaces` (product name, audience, port, page assets,
   provider, logger) and `configureKernelComposition` (build stamp, the three
   secrets, `trustedProxyHops`, database URL and credential adapter, role
   names, the sign-in leg, the cold start's app, the first administrator). The
   cold start's app is the one its command line names, refused unless declared
   for the environment, its service principal holding the app's machine grant
   (`declaredColdStart`, given the `declaredKernelApps` result, whose
   `connectors` and connector grants come from each declaration's
   `agent.connector`); the manifest's apps, resources, clients and hostnames,
   agent surfaces and connector clients included, come from the declarations
   (`declaredManifestEntries`). The
   composition is the one place that reads the environment (`SEC-04`), each
   value a function read at its use. A read before its configuration refuses.
3. **No identity provider, no start** (`IDN-10`): the package holds no
   password, local account or social sign-in.
4. **Live identifiers.** A new kernel takes the neutral defaults; one with
   existing rows or sessions passes the client-secret MAC labels, cookie names
   and role names they were made under, pinned by a test.
5. **Entry files.** One runs `main(argv)` under `runMain`: `serve`, and the
   `tick` (key rotation, retention), `audit-ops` and `partition-ahead` jobs the
   host's scheduler starts (`ARCH-21`). Others run `migrate`, `reconcile` and
   the operator commands. Deploy order: `migrate`, `reconcile`, then the new
   release; the first two write as the owner.

### Optional areas

Displays, cloud agents (`agents`), the agent ledger, the inbox, mandates and
model credentials (`model-credentials`) are opt-in (`contracts/scope.md` "The inventory"): declaring one turns it on.
`declareKernelCapabilities` declares every area; a composition leaves an
optional area out by declaring areas itself. Undeclared, an area's pages and
admin links are not served. Cloud agents need the agent ledger, inbox and
mandates. Model credentials lists and rotates nothing until the composition
passes a `secretStore`, the host's `SecretStoreWriter` adapter
(the secret binding row of `guides/platform-adapters.md`).

### The first commit boots locally

The system boots locally against its tenant from its first commit; a local
stack added after production works is a retrofit through the boot path
production depends on.

1. **Both manifests**, local and production (`guides/environments.md` "The
   environment manifest"); the composition's `manifest` loads the one its
   configuration names. Whatever differs lives there, in no source file
   (`WF-21`).
2. **`https` on loopback.** The kernel listens on loopback only (`listener`)
   and serves `https` there, so the local issuer, base URLs and callback take
   production's validation.
3. **The one local command** (`WF-22`). `@yourfriendaaron/dev-stack` is a root
   development dependency and `dev-stack up` starts the kernel from this
   commit. Grant the repository's CI access to each package before the first
   push (`ADOPTION.md` "Grant the repository read access to each package"), or
   every job fails at install.
4. **The developer credentials file** (`SEC-20a`). The adopter's first
   one-shot step in the one command makes each value the stack can make for
   itself (the three secrets, local client secrets, the loopback certificate)
   and names a missing developer credential without waiting for it;
   `dev-stack` does neither (`guides/environments.md` "The local real stack").
5. **A written first run**, in the README. First what the command does
   unattended: validate the local manifest, run that step, create the local
   databases, `migrate`, `reconcile`, start each process. Then what only a
   person does, once: place the developer credentials, sign in at the tenant,
   take the first administrator grant, and set anything human-only.
6. **Guards.** The local-only guard is in each suite helper script `SEC-20`
   names, from the commit that adds it
   (`packages/conformance/src/local-only-scripts.ts`, "Not caught").
7. **A wipe** of the local databases, refused unless the manifest is local
   and the database server is on loopback.
8. **A live-tier test runs the one command** on its own ports, databases and
   secret file, so the local stack cannot rot.

**Verify, as the system's first acceptance, a local boot (`WF-22`):**
`dev-stack up` boots the real kernel under the local manifest; its redirect
to the tenant carries the registered client, the `https` loopback callback
and PKCE; the callback refuses a forged `state`. A builder never runs this
boot (`WF-23`). This is the riskiest unknown, so it is proven before stage 1:
stage 2's item 1, the outbound half of its item 4 and the callback's `state`
check alone are done here, and the rest of stage 2 keeps its place. A builder
proves what needs no tenant. `WF-24` follows the first sign-in.

---

## Stage 1: Audit log

Configure this first: everything emits into it. This is audit stage 1
(`contracts/audit.md` "Stages"); audit stages 2 and 3 follow below and are not
this runsheet's stage numbers.

The package carries the log: the envelope table with its unique id,
`create_audit_entry` behind the audit-write scope only service principals
hold (validation, a duplicate id landing once, no caller-supplied `seq`,
`prev_hash` or `hash`), no mutation path, and the filtered, paged read. You supply `buildStamp` and, optionally,
`auditPruneReason`. Apps reach it through `createKernelAuditEmitter` and `createOutboxDrain`, which runtime-pg's `drainAuditOutboxToKernel` composes.

**Verify:** post an envelope, read it back by correlation id, post it again and
see one row, and watch an `UPDATE` fail at the database.

### Audit stage 2: the hash chain

Required before the first production deploy (`AUD-13`,
`contracts/audit.md` "Stages"); development may run on stage 1 alone. The
package chains rows with one pinned canonical form, and its verifier expects
gaps in `seq`. Schedule `audit-ops`.

**Verify:** edit one chained row in the database; the verifier names it.

### Audit stage 3: anchor, verification, pruning

When the threat model or compliance calls for it; record it in the kernel's
security addendum (`guides/security.md` "Per-app addenda"). The
`audit-ops` job runs under the operator role the runtime role does not hold:
it anchors each closed month (`AUD-14`), recomputes from the last anchor,
sets the verification flag on a mismatch, and prunes under the flags and
holds. Schedule `audit-ops` daily and `partition-ahead` ahead of the month.
Start the day the stage activates: the first anchor is the earliest point any
investigation can verify back to. Its rows use the reserved operator identity
(`AUD-06d`).

**Verify:** an anchored period exists; a direct row edit fails the scheduled
verification and sets the flag; pruning refuses while either flag is set.

---

## Stage 2: Identity

Authentication is the company's identity provider, bought; the authorization
server is the kernel, configured (`guides/architecture.md` "The kernel",
`IDN-10`). Items 1 and 4 are the adopter's.

1. **Register the kernel with the identity provider** (director): one
   application, the kernel's only, in the company's tenant.
   - **Redirect URIs: the kernel's, per environment (`WF-21`), and no
     others.** No app registers separately
     (`guides/security.md` "One identity provider"). Local's is the kernel's
     exact `https` loopback callback, listed from the start, never a wildcard. Each environment's manifest holds the pair as
     `identity_provider.relying_party`
     (`guides/environments.md` "The environment manifest"), and the
     composition's `provider` reads it from there.
   - **Narrow scopes**: identify a person and, if the kernel maps them, read
     group or role assignment. Nothing that reads mail, files or calendars.
   - **Developer credentials: `SEC-20`.** For local they are further
     credentials on this same registration, one per machine.
   - **Record the provider, tenant and console owner** in
     `guides/platform-adapters.md` "Identity provider" (`ARCH-19`).
2. **Signing keys.** The package keeps them encrypted at rest under
   `signingKeyEncryptionKey`, activates the first at boot, and rotates with
   overlap in `tick`: the new key signs, the old retires after every token it
   signed has expired. Schedule `tick` from day one.
3. **JWKS endpoint.** The surface serves `/jwks.json`: public, revalidated
   on every use (`no-cache`, so no cache in front of the kernel adds to an
   app's five minutes, `JWT-06`), every active and recently retired public
   key with its key id.
4. **The relying-party integration, the only one in the platform.** Pass the
   adapter to `createSignIn`: it verifies the provider's token and upserts the
   kernel user on its stable subject. **Consume standard endpoints only**:
   authorization code with PKCE (`S256`), the provider's JWKS, a stable
   subject claim, and the tenant's own sign-on and MFA policy. Anything
   provider-specific is a departure, recorded before it is written. A failed
   callback step logs its fixed stage and reason, never provider text, a code
   or token, and the error page shows the correlation id.
5. **Authorize endpoint**, for apps and agent clients. The package validates
   the client and the redirect URI, renders consent, and issues a single-use
   code on submission or on a stored-consent skip, never before (`JWT-16`):
   - Redirect URIs match as `JWT-16` says.
   - Consent is keyed on (person, client id) and stores the scopes approved;
     consent to one client never satisfies another. A scope gained since is
     asked at the next sign-in.
   - **Stored consent skips the page** only under `skipConsentWhenApproved`,
     when it names every scope the request resolves to, at least one resolves,
     the redirect URI is one the client lists exactly, and `prompt` lacks
     `consent`; the kernel writes a `kernel.renew_consent`
     audit row. Anything new shows the page.
   - The registered list is the manifest's `clients[]` (`MCP-21`;
     `guides/environments.md` "The environment manifest").
6. **Token endpoint.** The package exchanges the code (PKCE required), rotates
   refresh (a replay revokes the family, `JWT-16`), serves client credentials
   and mints per `contracts/jwt-claims.md`: granted scopes are what was
   requested intersected with what the roles grant, at mint time. The
   `resource` parameter selects `aud` (`JWT-16`).
7. **Token exchange** (RFC 8693): `IDN-04`. One function both minting paths
   call computes the ceiling (`JWT-17`), three-way under delegation.
8. **`/revoke`** (RFC 7009), the server half of sign-out (`SEC-22`). The
   package carries the family revoke; the composition mounts the endpoint: the
   client authenticates as at `/token` and presents its refresh token, the
   kernel revokes that family only when issued to that client, answers `200`
   either way, and audits the family's subject as `acting_for`.

**Verify**, locally against the tenant through the one command; a person
does the sign-in, the consent and the last item's click-through, and nothing
else. As at the first acceptance, `WF-23` says who runs it:

- Sign in against a scratch app: the password is typed on the provider's page
  and domain, never one this platform serves.
- The sign-in uses production's registration type and client
  authentication, never a looser one that passes here and fails at go-live.
- The token carries every standard claim (`JWT-03`) and every platform claim.
- A token minted for app A is refused by app B.
- A code cannot be redeemed twice; a flow with no `code_challenge` is refused;
  a replayed refresh token revokes its family, outside the overlap `JWT-16`
  allows; consent given to one client id
  does not satisfy another.
- Unchanged scopes skip consent with a `kernel.renew_consent` row; after
  `/revoke` the family's next refresh is refused.
- After a key rotation, tokens signed with the old key verify until expiry.
- **The delegation ceiling, with the acting grant narrower than the user's**:
  client one scope, user five, and the minted `scopes` carries one (`JWT-17`).
  A test with the wider client grant passes whether or not the intersection
  runs. Run it on both minting paths.
- **A real agent client** (director, a click-through): connect a desktop or
  editor client to a scratch app's MCP server end to end: the `401` with the
  resource-metadata pointer, discovery, PKCE, the provider's sign-in page and
  nowhere else, the right `aud`, and a tool list filtered per `MCP-07`.

---

## Stage 3: Authorization

The package carries the schema, the grant and revoke capabilities
(`AUTHZ-14`) with their audit rows, and the reconcile.

1. **Definitions.** Role and scope definitions live in code: the identity
   configuration's apps, and its `machineGrants` (`IDN-11`), both built by
   `declaredKernelApps` from the declarations and each app's kernel parts, in
   production without an app whose `production.deploy` is `false`. The
   `reconcile` writes both as the migration owner; each changed list is one
   `kernel.reconcile_machine_grant` row. A scope addition follows
   `jwt-claims.md` "Scope naming" (**Adding a scope**).
2. **Grants.** Granting and revoking a role, the invite path and the declared
   automatic grants (`authz.md` "Automatic grants: the declaration") are the
   package's, with Authorization's fixed capabilities for every app
   (`list_authorization`, `read_person_authorization`, `invite_user`,
   `cancel_invite`, `dismiss_access_request`, `set_app_role`,
   `search_people_directory`), the people directory an adopter may supply for
   the invite field (`peopleDirectory`), invites redeemed at the next sign-in, the last `kernel.admin` kept (`409`), and
   `onGrantChange`. An automatic grant is an entry of the identity
   configuration's `automaticGrants`, none unless the director names one;
   the configuration and the reconcile parse each with
   `AutomaticGrantSchema` and refuse a malformed one or a role its app does
   not define. The kernel applies them at sign-in, after the invites, once per
   person (`kernel.automatic_grant_spent`, migration `0028`), and after a
   composition's own `onSignedIn` too. The conformance test passes the same
   list as `automaticGrants`. Suspend, resume and revoke of a service
   principal are capabilities too.
3. **Scope vocabulary.** Each app's scopes are its kernel parts' `scopes`,
   compile-checked inside the app; the kernel's configuration holds every
   app's, read from the declarations. **Each app derives its sign-in scope
   request by app prefix** with `scopesForApp` (`@yourfriendaaron/capability`),
   never a hardcoded list (why: `guides/security.md` "Rationale:
   jwt-claims.md").

**Verify:** grant a role, sign in, see the scope in the token; revoke it,
refresh, and it is gone within the access token's lifetime (`AUTHZ-08`). Sign in as an uninvited
subject and hold no role; redeem an invite and see its administrator as the
granter; revoke a role and sign in again, and it stays revoked. Widen an
agent client's committed list and deploy: the audit row shows both lists, the
client mints its old scopes until the person approves the new at
sign-in, then the new. Suspend a client and every mint path refuses it;
resume it and it mints; a revoked principal stays revoked.

---

## Stage 4: Capability registry

The package declares its capabilities into the registry your composition
passes (`capabilities`); declare yours through the same one. The composition
adds the publish and catalog parts:

1. **Schema.** `registered_capability`, keyed on `(app, build_stamp, name)`.
2. **Publish capability.** On deploy an app posts `registry.serialize()`; the
   kernel replaces that catalog atomically.
3. **Catalog capability.** A per-user view: the caller's scopes intersected with
   each `required_scope`; for search its resource types' read scopes (`CAP-07`).
4. **Publication hook** in the post-build step, run for each declared app: a deploy that does not
   publish leaves the registry stale, worse than empty.
5. **Grant coverage report.** `grantCoverage` lists, for the app just published,
   each (client id, tool name, scope) where an agent-surface capability's
   `required_scope` is absent from an agent client's grant. The publish
   capability returns it, the `reconcile` logs it, so the deploy log names the gap (`MCP-07` unlists
   such a tool silently); it changes no grant and is never sent to the client.
   A gap is information, not a defect (`IDN-11`).

**Verify:** deploy an app and see its capabilities; two users with different
roles get different catalogs. Publish an agent tool whose scope a client's
grant lacks: the publish result names the client, tool and scope.

---

## Stage 5: Operator console

The package serves these admin pages (`DSN-04`):

- **Audit.** Paste a correlation id, see every row across every app, in order.
- **Authorization.** People against apps, each cell a role set, changed or
  removed inline (removal confirmed); invite an
  address to an app role; the waiting, the invited and the removed; each
  app's roles in words; and the screens' roles. Each person has
  a page with their role on every app, invites, sign-ins, audited acts, a
  confirmed "Sign out everywhere" (`end_person_sessions`: every refresh
  family revoked and a session cut-off set, so the kernel session, any
  unredeemed code and the next app token fail at once, and the person's
  auto-connect account link is released (`JWT-16`); every role stays,
  and a kernel administrator can be signed out too) and a confirmed "Remove
  all access" (roles, invites and sessions in one unit). Neither reaches an
  app access token already issued, which lives out its 15 minutes. The
  identity provider's own session stands. On an adapter that proves a fresh
  login (Entra does, Google does not), a device still signed in there
  needs the person's credentials to sign back in to the kernel (`IDN-10a`),
  unless the provider signs it in without asking, as a joined device can:
  disable that device at the provider. On Entra, a token without the
  `auth_time` optional claim leaves a signed-out person unable to sign in
  at all. After "Sign out everywhere" an
  app acting for them under a stored consent keeps acting, and a token
  exchange already in flight at the click can mint one token dated after
  the cut-off, which exchanges again; "Remove all access" ends both, as the
  person holds no role left to act with. A cloud agent working on their
  request or mandate keeps acting for them until that request or mandate is
  revoked or its envelope ends. Until every replica runs the release that
  carries the cut-off, a replica on the old one ignores it. The admin home's rail grants the
  waiting.
- **Displays** (optional). Each screen with its app and state: enroll, rename,
  suspend, resume and revoke, with revoke confirmed (`DSN-16`).
- **Service principals.** List, create, suspend, resume, revoke; no scope
  edit (Stage 3).
- **An environment indicator** on every page, from server-side configuration;
  unset reads as production, which shows none.
- **The kill switch**, each operation one click and audited:
  - **Freeze a capability.** Refused to every principal and surface until
    unfrozen, the app still serving: `423 locked`, audited `denied` with
    `denied_reason: frozen` (`AUD-08`), read at pipeline step 3 through the
    app's `FreezeStore` (`AUTHZ-08`). The kernel serves the switch under the
    app's service token two ways: `GET /v1/freeze-state` answers
    `{ "capabilities": { <name>: boolean } }` for every capability the
    calling app's definition registers, read once per TTL for the whole app,
    and `GET /v1/frozen/<name>` answers `{ "frozen": boolean }` for a name
    that answer leaves out. `createKernelFreezeStore` is the app's client.
  - **Suspend every agent client** at once (resume reverses); human
    sessions are untouched.
  - **Rotate the signing key**, confirmed; compromised, every previous key
    leaves the JWKS.

The composition adds the registry view (capabilities by app, destructive ones
highlighted).

**Verify:** every view above against real data, with one correlation id
across two apps.

### Operator commands and the first administrator

Operator commands run as `operator:cold-start` (`AUD-06d`), in production
through the broker (`DATA-17b`) on the director's word (`DATA-17c`).
The package carries `cold-start` (the one app's web client and service
principal, secrets sealed to files), `grant-first-admin` (grants the kernel
admin role to the person `firstAdminEmail` names, refused once any admin
exists), `reconcile`, `revoke-service-principal` and `rotate-signing-key` (`--compromised`
revokes every previous key). The composition adds `readback` (fails unless a
kernel admin, every manifest client and an active key exist) and the
client-secret rotation. Each runs its check and write in `runInOneUnit`,
writes a secret only through `writeSealedSecret`, and prints one
`operatorResultLine` (`@yourfriendaaron/capability/operator`). The `AUD-06d` allowlist holds one
`operator:cold-start` pair per writing command plus `operator:reconcile`,
nothing broader.

**Verify:** `grant-first-admin` grants once; a second run is refused;
`readback` fails without an admin.

---

## Stage 6: Hardening

- **Protocol buckets** (`CAP-17`): `createAuthorizeLimits` bounds `/authorize`
  before a session on an HMAC of the address `clientIp` derives through
  `trustedProxyHops`, never the caller-written `client_id`; with one, on
  (proven client, subject); `/token` and `/revoke` per authenticated client.
- The kernel's outbound calls go through `fetchWithDeadline` (`ARCH-21b`).
- Probe the framework's and host's default routes unauthenticated on the
  deployed kernel host (`guides/new-app-runsheet.md` "First deploy").
- **Wire the logger and alerts** as `guides/new-app-runsheet.md` "Wire the
  logger and alerts" does, through the composition's `logger`; the
  token endpoint's failures are authentication failures too (`OBS-05b`). A
  refused session cookie (`web_session`), a refused `subject_token` and a
  refused sign-in callback (`protocol`) each write one `auth_failed` beside
  `admin_page_refused` or `kernel.protocol.refused`, so the authentication
  failure alert counts the kernel's refused requests as it counts an app's.
  Beyond the `OBS-11` signals, alert on repeated authorization failures from
  one source, decryption failures, and any write attempt against audit.
- Confirm the role split the migration rendered, including the audit-table
  restriction, and the top-of-file `// SECURITY:` comment on every
  security-sensitive file of yours (`contracts/security.md`
  "Security-sensitive paths").
- Throw the kill switch: freeze a capability, see the refusal and its audit row,
  unfreeze it.
- Run the `DATA-18` restore. Record its elapsed time as the recovery time
  objective.

---

## Stage 7: Address lookup

Add it before the first app's notification drain runs (`NTF-01a`, `IDN-12`).
The package declares it.

1. **Keep the address.** The sign-in upsert stores the email address the
   identity provider asserts, replaced at each sign-in.
2. **Scope.** Add `kernel:user_address.read` to the committed list of each
   app's service principal that drains notifications or binds a delegated
   caller's person (`IDN-12` 12b), and no other. This stage's two kernel
   scopes, this one and step 4's, are also ones the composition allows: name it in the
   `kernelMachineScopes` it passes to `declaredKernelApps`, which otherwise
   allows only the audit scopes and refuses the declaration.
3. **Capability**, `read_user_addresses`: `confidential`, at most 100
   subjects a call, answering a map from subject to address that leaves out a
   subject with none or with no role on the caller's bound app. The app
   consumes it through the `AddressLookup` port, tested against
   `createTestAddressLookup`, in its drain and in `bindPerson`.
4. **Role read**, `read_app_roles` (`IDN-12` 12c): `confidential`, under
   `kernel:app_role.read` on the committed list of each app's service
   principal that refreshes its record of people's roles, at most 100
   subjects a call, answering a map from subject to its sorted role names on
   the caller's bound app that leaves out a subject with none. The app
   consumes it through the `RoleLookup` port, tested against
   `createTestRoleLookup`.

**Verify:** the drain's principal reads two granted, an ungranted and an
unknown subject, and gets two addresses; 101 subjects are refused `422`; a
user token and an agent client get `404`, a principal without the scope
`403`; the audit row counts subjects and holds no address. The role reader
gets the same people's roles on its app alone, a role on another app never
named; a grant, revoke, `set_app_role` and `remove_all_access` each show in
its next read; the address scope alone is refused it `403`, and its audit
row holds no subject or role.

---

## Stage 8: Mandates

Optional ("Optional areas"); built before any agent runs under one
(`IDN-15`, `CAP-18b`).

1. **Table.** `kernel.mandate`: its state, grantor, covered agents,
   `chain_id`, predecessor, and the grant's JCS bytes and SHA-256.
   `kernel.agent_envelope.mandate_id` references it (`ON DELETE RESTRICT`).
2. **The grant.** A draft validates against `MandateGrant`
   (`@yourfriendaaron/capability`), which the kernel and apps import. It
   names the covered agents, capability entries pinned to their
   bounds-schema hash, targets, caps per window, its window and its
   notification policy (each act, or a daily `mandate_digest`).
3. **Scopes and capabilities.** `kernel:mandates.draft`, `.revoke`,
   `.read` and `.review`, `kernel:agent_envelopes.open` and
   `kernel:agent_budgets.manage` (held by `kernel.admin`), for
   `draft_mandate`, `revoke_mandate`, `replace_mandate`, `list_mandates`,
   `complete_mandate_review`, the four `open_*_envelope` capabilities and
   `set_agent_budget`. Each that writes a mandate or grant declares
   `agent_reachable: false`.
4. **Signing page.** `sign_mandate` at `/mandates/:id/sign` is a page, not
   a capability: sign-in, then a step-up (`IDN-13a`) on the challenge,
   showing the rendered grant whose bytes it binds. With the identity
   provider down, drafting still works and signing answers `503`.
5. **Review step.** The kernel tick (`ARCH-22`) posts `mandate_review`
   items at each `mandate_review_days` cadence and, at 14 days unanswered,
   the overdue items and `kernel.mandate_review_overdue` rows.
6. **Budgets.** A kernel admin sets each grantor and the organisation a
   limit per window with `set_agent_budget`; until then a mandated fleet
   cannot reserve.

**Verify:** a draft signed on the page activates and a replay of its
challenge, changed bytes, a missing step-up, a grantor lacking an entry, a
recurring bound with one cap and an absent `not_after` are refused; a cloud
agent's token reaches no mandate writer; a revoked mandate's next act is
held; a replacement shares the predecessor's `chain_id`; a reservation with
no organisation budget is refused.

---

## Closing checklist

Every **Verify** above passed, and:

- [ ] From a fresh clone and the developer credentials file, the one command boots the
      kernel against the tenant; the live test that runs it is required
- [ ] Default-route probe passes on the production kernel host
- [ ] An agent client connected end to end (director)
- [ ] Rate limits live; the logger wired and every `OBS-11` alert routed to a
      named human
- [ ] `grant-first-admin` run and `readback` green on production
- [ ] Audit stage 2's chain in place before the first production deploy
      (`AUD-13`)
- [ ] Audit stage in force recorded in the kernel's security addendum; where
      stage 3 is active, the pruning credential is not the runtime role
- [ ] Capability freeze and agent-client suspend and resume both exercised and
      audited; a grant reconcile audit row read
- [ ] No grant path outside `AUTHZ-14`
- [ ] Backup restored and queried, elapsed time recorded
- [ ] `ADOPTION-MANIFEST.md` "Steps completed" marks the kernel done; its
      "Departures" carries every departure with a revisit trigger
