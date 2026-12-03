# Environments guide

> Tier 2 guide · companion to `contracts/workflow.md` "Environments" · Status: draft
> Governs: standing up an environment, adding a client, redirect URI or
> hostname, local setup, or testing through a real OAuth or MCP client

The rules are `WF-20`–`WF-24`, the identity rules they lean on (`JWT-16`,
`JWT-18`, `MCP-16`, `MCP-21`) and `SEC-20`. This guide is
the procedure and the reasoning. It names no vendor; the vendor's commands
live in `guides/platform-adapters.md`.

**The premise.** A system whose only real sign-in is production can only be
tested in production, and the pressure to do that arrives at the end of the
project, when loosening a trust list is cheapest to rationalize. The fix is a
local environment that is the real thing, and trust lists that are data each
environment owns.

---

## Two environments

Why `WF-20` allows no third: it would be one more set of registrations,
secrets and identities to keep true, and in practice it drifts from both.

## The environment manifest

The manifest is read through the typed configuration accessor (`SEC-04`): the
same build runs in both environments and differs only by the manifest it
loads. `templates/environment-manifest.template.md` is the skeleton.

| Field | Meaning |
| --- | --- |
| `environment` | `local` or `production`. The only field that selects behaviour. |
| `issuer` | The kernel's issuer URL: exactly its hostname, no trailing slash (`JWT-18`). |
| `apps[].base_url` | Each app's registered base URL, which is its audience (`JWT-18`). Derived from the app declarations (`declaredManifestEntries`): production's from `production.origin`, local's from the machine's hostname and `local.port`; never a list of apps written down (`ARCH-26`). |
| `resources[]` | The resource identifiers (RFC 8707) the kernel will mint `aud` for: one per app, equal to its canonical resource URI (`JWT-16`), derived with `apps[]`, and each declared agent surface at its `agent.path` under the app's base URL. |
| `clients[]` | The closed client registrations (`MCP-21`): id, kind (`app`, `agent`, `native`), and redirect URIs. Each app's own client, its id the app's name, is derived with `apps[]`, and so is each declared agent connector's (`<app>-connector`, kind `agent`) where its declaration lists the environment's redirect URIs; other agent and native clients are written. |
| `clients[].redirect_uris[]` | Exact strings (`JWT-16`). A native client's loopback redirect carries its fixed port. |
| `hostnames` | The environment's hostnames, from which the base URLs are formed. |
| `identity_provider` | The tenant the kernel federates to, in production and in a tenant-connected local environment, or the local stand-in of a seeded one (§"The local real stack"). |
| `identity_provider.relying_party` | The kernel's registration at that provider, in every environment: its `client_id` and its one `redirect_uri`, the kernel's provider callback. The kernel is the provider's sole relying party (`IDN-10`). A client secret is a name under `secrets`, never a field here. |
| `seed` | A seeded stand-in only: the seeded identities and clients (§"The local real stack"). The validator refuses one in a tenant-connected manifest and in production's. |
| `secrets` | Names only, with the store they are read from. Never values (`SEC-04`). |

**Machine-local values.** Ports, tunnel names, machine paths and any hostname
that differs by machine are inputs the manifest reads from the process
environment or a git-ignored machine-local file, and it derives every URL
from them. The committed manifest has placeholders; the loader refuses a
placeholder that reached boot.

## Closed within an environment

Why `WF-21` bars a source constant: it cannot differ per environment, which is
how a project ends up unable to test its connector without widening
production.

**The boot refusal** is `WF-21a`. Its cases in full, numbered as the table
below cites them:

1. a production manifest contains a loopback or private-network audience,
   issuer, hostname or redirect URI;
2. a local manifest contains a production hostname as an audience or issuer;
3. any list entry is a wildcard, a pattern, a placeholder or a duplicate;
4. a redirect URI is not `https`, not a native client's `127.0.0.1` or
   `[::1]` loopback with an explicit port (RFC 8252), and, in a `local` manifest alone, neither a native
   client's `http://localhost:<port>` nor an agent client's loopback in
   either form;
5. the local sign-in (§"The local real stack") is enabled where `environment`
   is not `local`;
6. the kernel's provider callback (`identity_provider.relying_party.redirect_uri`)
   is not `https`, is not written in the canonical form it compares as, or is
   not at the `issuer`'s origin. Refusals 1 and 3 hold for it as for any
   redirect URI, and no loopback form is allowed: the kernel is not a native
   client.

The check runs on the manifest alone, so it also runs in the required check
against each committed manifest that holds no placeholder. A manifest whose
values are still placeholders (§"Day-one checklist", step 1) is left out of
that run and joins it when its values are written; the loader refuses it at boot either
way. It is `validateEnvironmentManifest` in `@yourfriendaaron/capability`,
which returns the findings (`WF-21b`); `loadEnvironmentManifest` is the boot entry, which throws on any
finding and otherwise returns the manifest frozen. Both are handed the
manifest the typed configuration accessor read and, for refusal 2, the
production hostnames (`environmentManifestHostnames` of the committed
production manifest), and read nothing else.

Refusal 1 has one exception (`WF-21c`), the departure of
§"A named, bounded departure", and only for a client's redirect URI: an issuer, base URL, resource, hostname
or the kernel's own callback is never departed from. The caller hands the
check each recorded departure as the entry's field, its exact string and, in
its `deviation` field, where it is recorded. A departure lifts
`production_private_address` for that one entry and no other finding on it,
and `acknowledgedEnvironmentDepartures` returns the departures in use, for the
configuration readback (§"Production verification"). A departure that names no
such entry, or whose `deviation` field is blank or a placeholder, is itself a
finding, so one outlives neither its registration nor an edit to it. The field
and the string compare as written, and a departure given twice lifts one entry
once.

| Finding | Refusal |
| --- | --- |
| `production_private_address` | 1 |
| `production_hostname_outside_production` | 2 |
| `wildcard`, `pattern`, `placeholder`, `duplicate` | 3 |
| `redirect_uri_not_allowed` | 4 |
| `local_sign_in_outside_local` | 5 |
| `relying_party_redirect_not_at_issuer` | 6 |
| `seed_outside_local` | A `seed` where `environment` is not `local` (§"The environment manifest", `SEC-20`). |
| `seed_with_tenant` | A `seed` in a `local` manifest whose `identity_provider` is of kind `tenant` (§"The local real stack"). |
| `not_https`, `not_origin` | An issuer, base URL or resource that is not `https` (`MCP-16`); an issuer or base URL that is not exactly `https://host[:port]` (`JWT-18`). |
| `malformed_address` | A URL or hostname that does not parse or is not in canonical form (`127.1`), an entry holding whitespace or a control character, or a URL carrying credentials or a fragment. |
| `departure_unmatched` | A departure (§"A named, bounded departure") whose field and exact string name no loopback or private-network entry of the production manifest, or whose `deviation` field is empty. |
| `shape_invalid` | A value that is not the manifest of §"The environment manifest": a missing or mistyped field, or an unknown one, so a secret value has nowhere to sit. |

The local sign-in is the manifest's `identity_provider` of kind
`local_stand_in`; a tenant is kind `tenant`. Both kinds carry `relying_party`:
the kernel's sign-in code reads its client id and callback from the manifest
in every environment, and the stand-in registers that pair and no other.

## The local real stack

The two kinds of local environment are `WF-22`'s. The manifest says which
one it describes: an `identity_provider` of kind `local_stand_in` with a
`seed`, or of kind `tenant` with none. The validator passes both and
refuses a `tenant` that carries a `seed` (`seed_with_tenant`).

What the one command brings up in either kind, and prints as running:

- **The kernel** signs with a local key. A boot flag that skips verification
  is a `skipAuth` (`SEC-09`).
- **Local databases** run in a container per project, never a host install,
  with the role split applied exactly as in production (`DATA-05`), so a
  permission error appears on the laptop and not after a deploy.
- **Hostnames and TLS.** Local apps are reachable at a stable local hostname
  with a locally trusted certificate, so `MCP-16` holds without an exception.
  On loopback an app may end TLS itself with a certificate generated on the
  machine.

**A seeded stand-in** adds:

- **Seeded identities**, rebuilt on every boot: an admin, an ordinary user, a
  user holding no grant, so the refusal paths run, and an agent or connector
  client.
- **A local-only sign-in** for the seeded users. It is a stand-in identity
  provider speaking the same standard endpoints the kernel's one relying-party
  integration consumes (`guides/kernel-runsheet.md` Stage 2, item 4), so the
  kernel's sign-in code path is the production one. It holds no password or
  credential (`IDN-10`): it selects a seeded user. It exists only when the
  manifest's `environment` is `local`, and the boot refusal
  (§"Closed within an environment") enforces it.
- **Third-party API stubs** sit at the connector's boundary
  (`contracts/connectors.md`). A stub states in its name that it is one and
  returns shapes the real service returns. A connector pointed at the
  vendor's sandbox needs no stub.

**A tenant-connected environment** brings up none of those three:

- **The tenant's own identities sign in at the tenant.** The tenant is the
  client's own or a test tenant, and the manifest does not tell them apart.
  The local manifest may name the tenant and the relying-party client id
  production's names; each manifest carries its own callback, at its own
  issuer.
- **The connectors reach the tenant's real services**, so an outward act is a
  real one: a message sent from local is sent. Its bound is `SEC-20g`.
- **Local tokens stay local.** The local kernel signs with its own key for
  its own loopback audiences, so production accepts nothing it issues and it
  accepts nothing production issues.
- **Every page says it is the local environment**, from server-side
  configuration that production does not set.
- **Its bounds** are `SEC-20a`–`SEC-20g`; the procedure for each is
  §"Test identities and data".

**The one command is `@yourfriendaaron/dev-stack`** (`packages/dev-stack`), a
development dependency: `dev-stack up`, or `devUp(options)` from the adopter's
own script. What it does, in order, and how it stops:
`packages/dev-stack/README.md` "The one command". For a tenant-connected
manifest it prints that the seed was skipped.

| The package's | The adopter's |
| --- | --- |
| The order, the stand-in, the seed runner, stopping what it started. | The kernel and apps, and the command that starts each. |
| | PostgreSQL's start command and the tool that runs it (§"The local real stack", "Local databases"). |
| | For a seeded stand-in, the `SeedPort` over the kernel's own tables, and the migrations it needs. |
| | For a tenant-connected environment, the developer credentials file, the generation of the values the stack can generate, and the wipe command (§"Test identities and data"). |
| | The manifest loader, the secret-store lookup, and every machine-local value: ports, hostnames, tunnel names (`WF-22`). |

## Connecting a real external client

- **A native or CLI client** (an MCP host on the same machine) registers an
  exact loopback redirect with a fixed port (RFC 8252), for example
  `http://127.0.0.1:<port>/callback`. A host that takes a fixed callback port
  needs nothing more. No wildcard-port carve-out exists: if a host cannot fix
  its port, it connects through a tunnel instead, to a seeded stand-in alone
  (`SEC-20c`).
- **A host that offers only the `localhost` callback form** is registered in
  a `local` manifest as a native client that lists
  `http://localhost:<port>/callback`: the lower-case name, `http` and an
  explicit port. The entry is the string the host sends, because the kernel
  compares the two string-for-string (`JWT-16`): a `127.0.0.1` entry does not
  serve a host that sends `localhost`.
  An agent client whose host opens a loopback callback, by name or by
  address, lists that string in a `local` manifest the same way.
  Every other environment, and an `app` client everywhere, refuses the form: a
  name is resolved by the machine and can resolve to a non-loopback address,
  while `127.0.0.1` and `[::1]` cannot (RFC 8252 section 7.3). In a local
  environment the client, the kernel and the resolver are one developer's
  machine. No departure lifts the refusal elsewhere (`WF-21c`).
- **A client that requires HTTPS or runs hosted** connects through a tunnel
  hostname. For the tunnel's duration that hostname becomes the local
  environment's base URL, issuer and resource in the local manifest, so every
  list stays exact and every derived URL agrees. The tunnel name is
  machine-local (§"The environment manifest"), and the tunnel is closed when
  the session ends. A tunnel serves a seeded stand-in alone (`SEC-20c`).
- **The client's own state** (its connector entry, its stored tokens) belongs
  to the client and the machine. It is not committed and not migrated; on a
  new machine the person signs in again (§"Portability").
- **A host that uploads through file intake** (`contracts/mcp.md` "File
  intake") runs the upload command in its code sandbox, which reaches only
  the hosts its network egress setting allows. In Claude the setting is the
  organisation's, set by an owner under Organization settings, Capabilities:
  a Team plan starts at package managers only, an Enterprise plan with
  egress off.
  Choose package managers plus specific domains and add the app's exact
  host, the one the upload tool's network hint names, for each environment
  the host reaches. Never choose all domains. On a personal plan the person
  sets the same control in their own settings.
- **ChatGPT's file links** reach an app only where it sets `host_files`
  origins: list the exact https download origins the host publishes, per
  environment, and nothing wider. This leg is built from the host's
  published reference and is unverified against a live host, which may send
  only a file id; verify it with the client connected before relying on it.
- **What to check** with the client connected: protected resource metadata
  names the local resource and the local kernel (`MCP-17`, RFC 9728); the
  kernel's metadata is served (RFC 8414); a tool call is audited under the
  user who signed in. Audience binding: `JWT-16`, RFC 8707.

## Portability

- **Secrets come from the store the manifest names, at boot**, never the
  repository, a screenshot or a chat message. For a tenant-connected
  environment that store is the developer credentials file
  (§"Test identities and data").
- **Moving machines** is a clone, the pinned toolchain install, and the one
  command. Each external client is then signed in again. A tenant-connected
  environment gets developer credentials of its own on the new machine, and
  the old machine's are deleted at the provider.

## Test identities and data

A tenant-connected environment, bound by bound:

- **The registration.** The tenant's application registration lists each
  machine's `https` loopback callback, kept in the tenant's console by its
  owner (`guides/platform-adapters.md` "Identity provider"). Where local and
  production share a registration, the callback and the developer credential
  are additions to it and production's own entries are untouched.
- **Developer credentials** (`SEC-20a`). Each is a credential of its own at
  the provider, named for the machine, so deleting it ends that machine's
  access with no production rotation. The file is read by the one command
  and handed to each process as that process's declared environment; a
  machine-wide environment file would export it into every test run. The
  manifest's `secrets` names each value and that file as its store.
- **Expiry** (`SEC-20b`). The expiry is set at the provider when the
  credential is created and recorded beside its name
  (`templates/environment-manifest.template.md` "Secrets (names only)"). A lapsed
  credential shows as a failed sign-in; its replacement is a new credential,
  and the lapsed one is deleted.
- **Generated values.** Signing, session and sealing keys and the local
  clients' secrets are generated into the file on first run, so a person
  places only what the provider issued.
- **The wipe** (`SEC-20d`). It drops the local data and revokes nothing at
  the tenant: a consent or grant made there is removed there.
- **Who signs in** (`SEC-20e`) is settled ahead of any sign-in.
- **The pass's account**, local, preview and production, is the one the
  engagement page names: the director's own, or a named test account in the
  client's tenant created by its tenant admin; never a client user's. Its
  value is in the secret store only the fill broker reads.
- **A pass sign-in file** is what the broker saves after it signs that
  account in: the browser's cookies and storage for the app, in a file of
  its own outside every repository, readable by the user alone, written
  for one browser just before it launches. That browser loads it by path
  and is its only reader, so it alone renews the sign-in; several agents
  work signed in at once, each in its own browser from its own file, and
  their sign-ins may run at once. A walk run signs in once per worker and
  keeps that worker's walks in one browser context. When the browser or
  walk run ends its file is deleted; a pass deletes any its predecessor
  left before it starts. A browser that lands on a sign-in screen after
  loading its own file fails its item: its sign-in ended while it held it.
- **Handover.** What is removed is `SEC-20f`'s list, and nothing here adds
  to it. The order: run the wipe, then remove the rest on the machine, then
  delete at the provider, then read each registration back from the tenant
  (`ADOPTION.md` "Per engagement: the director, isolation, and handover").
  A machine that leaves the engagement earlier has the same done for it at
  the access review (`guides/security.md` "Access review").
- **Ingest fixtures** (email bodies, uploads, webhook payloads) include
  hostile text, because the ingest rules are exercised against adversarial
  content (`SEC-08`).

## Production verification

The three parts of `WF-23`, after a check before dispatch. The check and the
first two parts go with every deploy, run by `flow-ship`; the third is the
`flow-verify` stage and runs only on the director's word.

**Before dispatch.** Name the range: the merges, migrations and scope
changes between the last deployed sha and the one being deployed. Then diff
the secret names the build requires, the production rows of the manifest's
"Secrets (names only)", against the names bound on the host, read with the
adapter's listing command (`guides/platform-adapters.md` "Hosting platform",
"Secret binding"). Names only: no value is read or printed (`SEC-02`). A
required name that is not bound stops the deploy before dispatch, with the
provisioning command for that name, a human bead when only a person can run
it. A slice that adds a required secret adds its manifest row and that human
bead in the same commit, so the diff names it before any deploy needs it.

1. **Configuration readback.** After a deploy, read the live issuer, audience
   list, client registrations and redirect URIs back from the running system
   and compare them with the committed production manifest. Then what bites
   a deploy without failing it:
   - **The migrate log against what shipped:** every migration in the range
     reads applied, and none failed or was skipped.
   - **Added scopes:** each scope the range added, and who must sign in again
     to receive it, as a Needs you line naming the people or roles.
   - **Each job against its app:** the job runs the app's new image, and its
     non-secret settings read back from the host pass the parity check
     (`ARCH-22h`).
2. **Post-deploy smoke.** Health; the well-known metadata endpoints
   (`MCP-17`, RFC 9728, RFC 8414) naming production values; the unauthenticated
   refusal shapes: `401` with `WWW-Authenticate` on the agent surface, the
   envelope on REST (`ERR-06`); the first post-deploy run of every job reads
   succeeded, its `job_finished` in the host's logs (`OBS-11`). The smoke
   holds no credential.
3. **A pass**: `WF-23`. What a pass closes is `PLAN-07`.

A pass's walks and hand drives each launch their own headless browser with
a sign-in file of its own loaded, never attaching to a browser someone else
started, so a browser that holds other sign-ins is never reached; the steps
are the `flow-verify` skill's.

Verification through a real client happens against local
(§"Connecting a real external client"), which is why that path must exist.

## A named, bounded departure

When a project must put something in production that the rule forbids, such as
a loopback redirect on a production connector client so a native host can be
tested, it records a departure (`doctrine-local/departures.md`) naming:

| Field | Content |
| --- | --- |
| The exact change | The one registration, by client id and exact string. |
| The rule departed from | `WF-21` and `SEC-20`, and the identity rule the change touches. |
| The event that ends it | A date-free, observable event: go-live, the first external user, the connector's release. |
| Its removal | The step that deletes it, run when the event occurs. |

It is one entry, not a pattern: a second entry is a sign the local stack is
missing something, and the fix is there. The change is a production change on
the director's instruction (`DATA-17c`, `WF-08`).

When the event occurs, the registration and the departure are deleted in the
same change; a departure left behind refuses the boot
(§"Closed within an environment").

## Day-one checklist

In order, ahead of `WF-24`:

1. Write the manifest for both environments from the template; production
   values stay placeholders until infrastructure exists, and the production
   manifest joins the required check's validation (§"Closed within an environment") when
   they are written.
2. Register the identity provider's application with the production and
   local redirect addresses the kernel needs, and nothing else
   (`guides/kernel-runsheet.md` Stage 2, item 1). For a tenant-connected
   local environment, create its developer credentials and place them in the
   file (§"Test identities and data").
3. Bring up the local real stack with the one command
   (§"The local real stack"): the kernel and apps, and for a seeded stand-in
   the seeded identities, local sign-in and stubs.
4. Run the manifest validation (§"Closed within an environment") against each
   manifest that holds no placeholder, including the refusal cases.
5. Connect one real external OAuth or MCP client to local end to end
   (§"Connecting a real external client"): register, sign in as a seeded user
   or at the tenant, complete the flow, call a tool, read the audit row. Add
   the refusal of a user holding no grant.
6. Record the one command, the wipe command of a tenant-connected
   environment, the fixed callback port convention and the secret-store names
   in the repository's README.

## Existing adopters

A repository that holds an audience list as a source constant, boots an app
against a fake kernel, or tests a connector through a loopback entry in the
production manifest records each as a departure and migrates when its trigger
fires (`contracts/workflow.md` "Environments"). The loopback entry is a
§"A named, bounded departure" departure.
