# @yourfriendaaron/dev-stack

The development-only parts of the local real stack
(`contracts/guides/environments.md` "The local real stack"): the one command that brings it up,
the stand-in identity provider the kernel's one relying-party integration
signs seeded identities in through, the seed runner, and the local-only guard
a script that seeds, grants or mints calls.

## A development dependency, never a production one

Install it under `devDependencies`. A production install or bundle that leaves
development dependencies out then has no stand-in in it, so no production
process can start one. Import it only from the adopter's local-stack entry
and from a script that calls the local-only guard, never from an app's or the
kernel's source tree.

## The one command

`dev-stack up` brings the local real stack up and stays in the foreground
until it is stopped. In order it:

1. reads the local manifest through `loadManifest`;
2. validates it with `loadEnvironmentManifest`, printing each finding and its
   field, never a value;
3. refuses unless `environment` is `local`;
4. starts the stand-in identity provider (none when the manifest federates to
   a `tenant`);
5. runs the declared start commands in declared order, waiting on each one's
   readiness probe, and on each one-shot step to exit `0`;
6. runs the seed through the adopter's `SeedPort`, once the last command
   marked `beforeSeed: true` is ready (before any command when none is). A
   manifest that federates to a `tenant` carries no `seed` (step 2 refuses
   one that does, `seed_with_tenant`), so it has no seed step and opens no
   seed port;
7. prints each running piece and its address.

A failed start, a probe that times out, a command that exits (a one-shot step
that exits `0` aside), `SIGINT`, `SIGTERM` or `SIGHUP` (the terminal closing)
stops everything it started, in reverse order.

### Wiring it

The stack definition is a module in the adopter's repository. Its default
export is a `DevUpOptions`, or a function (it may be `async`) returning one:

```js
// dev-stack.config.js
import { environmentManifestHostnames } from "@yourfriendaaron/capability";
import { localConfig, localManifest, productionManifest } from "./config/environments.js";
import { openKernelSeedPort } from "./apps/kernel/dev/seed-port.js";

const machine = localConfig(); // the typed configuration accessor: ports, hostnames, the tunnel name

export default {
  loadManifest: () => localManifest(machine),
  productionHostnames: environmentManifestHostnames(productionManifest()),
  standIn: {
    port: machine.standInPort,
    additionalClaims: (identity) => ({ oid: identity.sub, tid: machine.localTenantId }),
  },
  commands: [
    {
      name: "postgres",
      command: "docker",
      args: ["compose", "up", "postgres"],
      ready: { tcp: machine.postgresPort, timeoutMs: 60_000 },
      beforeSeed: true,
    },
    {
      name: "migrate",
      command: "pnpm",
      args: ["--filter", "kernel", "migrate"],
      oneShot: true, // exits 0 when the schema is current; the kernel starts after it
      beforeSeed: true,
    },
    {
      name: "kernel",
      command: "pnpm",
      args: ["--filter", "kernel", "dev"],
      env: machine.kernelEnvironment, // PATH and the kernel's own variables; no other app's secret
      ready: { https: `${machine.kernelBaseUrl}/health`, ca: machine.localCertificatePath, timeoutMs: 60_000 },
      beforeSeed: false,
    },
  ],
  openSeedPort: async () => {
    const { port, close } = await openKernelSeedPort(machine); // migrates, then writes the kernel's tables
    return { port, close };
  },
};
```

```json
{ "scripts": { "dev": "dev-stack up" } }
```

A tenant-connected local environment (`environments.md` "The local real
stack") has no stand-in and no seed: its manifest's `identity_provider` is a
`tenant` and it carries no `seed`, so the definition leaves out `standIn` and
`openSeedPort`, and every command states `beforeSeed: false`.

```js
// dev-stack.config.js
import { environmentManifestHostnames } from "@yourfriendaaron/capability";
import { localConfig, localManifest, productionManifest } from "./config/environments.js";

const machine = localConfig(); // ports, hostnames, and each process's environment from the developer credentials file

export default {
  loadManifest: () => localManifest(machine),
  productionHostnames: environmentManifestHostnames(productionManifest()),
  commands: [
    {
      name: "migrate",
      command: "pnpm",
      args: ["--filter", "kernel", "migrate"],
      oneShot: true,
      beforeSeed: false,
    },
    {
      name: "kernel",
      command: "pnpm",
      args: ["--filter", "kernel", "dev"],
      env: machine.kernelEnvironment, // the kernel's own variables, its developer credential among them; no other app's
      ready: { https: `${machine.kernelBaseUrl}/health`, ca: machine.localCertificatePath, timeoutMs: 60_000 },
      beforeSeed: false,
    },
  ],
};
```

### Apps from their declarations

The definition names no app (`ARCH-26`): `appStackCommands(apps, machine)`
expands the discovered declarations, in their dependency order, into each
app's start commands. An app that declares `local.stack` in
`apps/<app>/app.json` owns that module, and its `appStack(machine, app)`
returns the app's commands (its migration, its server, its worker), reading
its port from `app.local.port`. An app without `local.stack` contributes
none. Commands the stack shares, such as PostgreSQL, stay in the definition.

```js
// dev-stack.config.js
import { discoverApps } from "@yourfriendaaron/capability/app-declarations";
import { appStackCommands } from "@yourfriendaaron/dev-stack";
import { environmentManifestHostnames } from "@yourfriendaaron/capability";
import { localConfig, localManifest, productionManifest } from "./config/environments.js";

const machine = localConfig();

export default async () => ({
  loadManifest: () => localManifest(machine),
  productionHostnames: environmentManifestHostnames(productionManifest()),
  commands: [
    { name: "postgres", command: "docker", args: ["compose", "up", "postgres"], ready: { tcp: machine.postgresPort, timeoutMs: 60_000 }, beforeSeed: true },
    ...(await appStackCommands(discoverApps(process.cwd()), machine)),
  ],
});
```

```js
// apps/<app>/dev/stack.js, named by local.stack
export function appStack(machine, app) {
  return [
    { name: `${app.name}-migrate`, command: "pnpm", args: ["--filter", app.name, "migrate"], oneShot: true, beforeSeed: true },
    {
      name: app.name,
      command: "pnpm",
      args: ["--filter", app.name, "dev"],
      env: machine.environmentOf(app.name), // this app's own variables only
      ready: { tcp: app.local.port, timeoutMs: 60_000 },
      beforeSeed: false,
    },
  ];
}
```

A module outside the app's directory, one without `appStack`, or a result
that is not a list of named commands rejects with `DevUpFailed`
`definition_invalid`, its `piece` the app.

`dev-stack up [<module>]` loads `dev-stack.config.js` from the working
directory, or the module named. It exits `0` after a requested stop, `1` when
the start failed or a command exited, `2` for a command line or module it
cannot use. `devUp(options)` is the same command from the adopter's own
script: it resolves with the running stack (`running`, `standIn`, `seed`,
`stop()`, `stopped`) and rejects with `DevUpFailed`, whose `reason` is one of
`DEV_UP_FAILURES`. `standIn` is absent for a tenant, and `seed` for a
manifest that carries none.

| Option | Meaning |
| --- | --- |
| `loadManifest` | Returns the local manifest as the typed configuration accessor read it (`SEC-04`), machine-local values filled in. The command reads no environment variable itself. |
| `productionHostnames` | For the manifest check: `environmentManifestHostnames` of the committed production manifest, or `[]`. |
| `standIn` | The stand-in's `port`, and optionally `emailDomain` and `additionalClaims` (below). Its registration is the manifest's `identity_provider.relying_party`. |
| `commands` | The start commands and one-shot steps, in start order. |
| `openSeedPort` | Called once the commands the seed needs are ready. Returns the kernel's `SeedPort` and an optional `close`. Required when the manifest carries a `seed`; never called, and may be left out, when it carries none. |
| `stopGraceMs` | How long a command has after `SIGTERM` before `SIGKILL`; `DEV_UP_STOP_GRACE_MS` when absent. |
| `write`, `signals` | Where output lines go and where the stop signals (`DEV_UP_STOP_SIGNALS`) are heard; standard output and `process` when absent. |

### Start commands

Each is a long-running process that stays in the foreground and stops on
`SIGTERM`, or a one-shot step (`oneShot: true`) that does its work and exits.
The package starts no database and no app and assumes no container
tool or runtime: PostgreSQL is a command the adopter declares, like the kernel
and each app, so an edge runtime runs under its own dev server.

| Field | Meaning |
| --- | --- |
| `name` | Lower-case letters, digits and `-`; the output prefix and the name in the running list. `dev-stack`, `stand-in` and `seed` are taken. |
| `command`, `args` | The executable and its arguments, spawned without a shell. Unless `cwd` is given, the child has the command line's working directory. |
| `env` | The child's whole environment, as names to strings. A plain object. The child inherits no other variable: `command` is resolved on the `PATH` given here, or on the system's default path when `env` names none. Absent: the child inherits the command line's environment. |
| `oneShot` | `true` for a step that runs to completion: a migration, a role reconcile, a command that starts a detached container and returns. The next command starts once it exits `0`; any other exit fails the start (`command_exited`). It takes no `ready` and is not in the running list. |
| `timeoutMs` | For a one-shot step alone: how long it has to exit. A step still running then is stopped and fails the start (`probe_timed_out`). Absent: the step has as long as it takes, and a stop signal is what ends one that never exits. |
| `ready` | `{ http, timeoutMs }`: an `http` URL on `127.0.0.1`, `[::1]` or `localhost` that answers `2xx`. `{ https, ca, timeoutMs }`: the `https` URL of an app that ends TLS itself, answering `2xx` (below). `{ tcp, timeoutMs }`: a port on `127.0.0.1` that accepts a connection. Absent: up once spawned. |
| `beforeSeed` | Whether the seed needs this command up, or this step complete, first. Stated for every command. |

- **An `https` probe** is for a local app at its stable local hostname with a
  locally trusted certificate (`environments.md` "The local real stack").
  `https` is the app's own address, such as its manifest `base_url` plus a
  health path, and is what the running list prints. The probe connects to
  loopback whatever the hostname resolves to (`127.0.0.1` and `::1` for a
  hostname, so an app listening on either is found), checks the certificate against
  that hostname, and trusts only the certificates in the PEM file `ca` names:
  the local certificate authority's, or the app's own self-signed one. The
  file is read before the command is spawned; one that cannot be read, or
  holds no certificate, fails the start (`probe_certificate_unreadable`). A
  certificate the file does not vouch for leaves the app not ready.
- **One environment per command.** A child given `env` holds exactly those
  variables, so one app's secrets stay out of another's process. The
  adopter's module builds each from its typed configuration accessor
  (`SEC-04`), `PATH` among its variables when the command is named and not
  given by its path. No value of it is printed.
- **A one-shot step's process group ends with it.** Whatever the step left
  running in its own group is killed when it exits. A container the container
  tool's daemon runs is not in that group: it outlives the step and the
  stack. A database that should stop with the stack is a start command in the
  foreground, not a step.

- **Nothing is left running.** Each command runs in a process group of its
  own, and a stop signals the group, so a process a command started goes with
  it. A command that outlasts `stopGraceMs` is killed. If the command line's
  own process exits any other way, each group is killed as it goes. `SIGKILL`
  of the command line itself cannot be heard, and leaves the commands running.
  On Windows there is no process group: a stop reaches the command's own
  process only.
- **Output.** A command's standard output and error are passed through a line
  at a time under `[name]`. The command's own lines, under `[dev-stack]`, carry
  identifiers only (`SEC-05`): piece names, process ids,
  finding names and fields, closed reasons, error class names and system error
  codes; never a manifest value or an error's message. The stand-in's events
  appear under `[stand-in]`.
- **Machine-local values** (ports, the tunnel hostname) come from the
  adopter's module, which reads them from git-ignored configuration
  (`WF-22`). The package holds no default for any of them.

### The agent-task engine

An app that runs cloud agents' agent tasks needs a Temporal server.
`temporalDevServerCommand({ port, uiPort, dbFilename })` is the start command
for `temporal server start-dev`: bound to `127.0.0.1`, headless unless a UI
port is given, ready once the gRPC port accepts a connection. The `temporal`
CLI is pinned in the repository's `mise.toml`. Ports and the database file
are machine-local values; without `dbFilename` the server forgets every agent
task when the stack stops. Put it before the app's worker in `commands`.

## The stand-in identity provider

An OpenID Connect provider on `node:http` that speaks the standard endpoints
the kernel consumes (`contracts/guides/kernel-runsheet.md` Stage 2, item 4),
so the kernel's sign-in code path locally is the production one:

| Endpoint | Path | Behaviour |
| --- | --- | --- |
| Discovery | `/.well-known/openid-configuration` | The issuer, the three endpoints below, `code`, `S256`, `RS256`. |
| Authorization | `/authorize` | `GET` shows a chooser of the manifest's seeded identities; submitting it (`POST`) issues a single-use code and redirects to the relying party. A `GET` issues nothing. |
| Token | `/token` | Authorization code with PKCE `S256`; returns an ID token. No refresh token. |
| JWKS | `/jwks` | The one public key the ID tokens are signed with. |

```ts
import { loadEnvironmentManifest } from "@yourfriendaaron/capability";
import { startStandInIdentityProvider } from "@yourfriendaaron/dev-stack";

const manifest = loadEnvironmentManifest(localManifest, { productionHostnames });
const standIn = await startStandInIdentityProvider({
  manifest, // its identity_provider.relying_party is the one registration
  port: standInPort, // machine-local (`WF-22`)
  onEvent: (event) => console.log(JSON.stringify(event)),
});
// Point the kernel's relying-party configuration at standIn.issuer and standIn.endpoints.
await standIn.close();
```

`dev-stack up` makes this call; an adopter calls it directly only in a test of
its own sign-in path.

### What confines it to local

- **It refuses to start** (`StandInRefused`, before anything is bound) unless
  the manifest's `environment` is `local`, its `identity_provider.kind` is
  `local_stand_in`, and the manifest has no finding of `environments.md` "Closed within an environment".
  `assertStandInAllowed` is that check alone. It validates the manifest as the
  loader does, so the stand-in serves no manifest the boot would refuse,
  however the object it is handed was built; the production hostname outside
  production is the one rule left to the loader, which holds the production
  manifest. Nothing but the manifest selects this: the stand-in reads no
  environment variable.
- **It binds `127.0.0.1` only** and answers only requests addressed to that
  authority (`421` otherwise). Its issuer is `http://127.0.0.1:<port>`, formed
  from the bound address and never from a request header.
- **It holds no password and no secret** (`IDN-10`). The person picks a seeded
  identity; nothing is typed. A `client_secret` a confidential client sends is
  not read: PKCE is the only proof the token endpoint checks, and discovery
  says the methods it accepts
  (`token_endpoint_auth_methods_supported: ["none", "client_secret_basic"]`;
  a client id sent with HTTP Basic is read, the password beside it is not).
- **Its chooser page issues a single-use login challenge** (`login_challenge`,
  one hidden field), spent by the one submission the page makes and refused
  without it, so a cross-site form cannot sign a seeded identity in.
- **Its signing key lives in the process.** An RSA key pair is generated at
  start, is not extractable, and is written nowhere; each start has a new key
  id, which a relying party picks up from the JWKS.
- **Its registration is closed and exact-match** (`JWT-16`). The kernel is the
  platform's sole relying party (`IDN-10`), so the stand-in registers one
  client: the manifest's `identity_provider.relying_party`, whose
  `redirect_uri` sits at the manifest's `issuer` origin. It takes no other
  registration from its caller. The client id and the redirect URI compare
  string for string, at the authorization endpoint and again at the token
  endpoint. A client in the manifest's `clients[]` is a client of the kernel,
  not of the identity provider, and is refused here.
- **It reports identifiers only** (`SEC-05`). `onEvent`
  receives a closed set of events carrying the issuer, the registered client
  id, the seed id, the ID token's `jti` and a closed refusal reason; never a
  code, token, header, body, `state` or `nonce`.

### Refusals

| Where | Refused | Answer |
| --- | --- | --- |
| Start | A manifest that is not local, or not `local_stand_in`; no seeded identity, a repeated one, or an id that is not a plain token; a manifest whose relying party has no client id or a callback that is not at the issuer; a manifest with any finding of `environments.md` "Closed within an environment"; an invalid port or email domain | `StandInRefused` with a `reason` from `STAND_IN_REFUSALS` |
| Authorization | An unknown client, a redirect URI that is not the registered string, a repeated parameter, an identity the seed does not hold | `400` page; no redirect, no code |
| Authorization | No PKCE challenge, a method other than `S256`, no `openid` scope, a response type other than `code`, a response mode other than `query` | Redirect to the registered URI with `error` and the request's `state` |
| Token | An unknown client | `401 invalid_client`; the code stays unspent |
| Token | A missing code or PKCE verifier, a body that is not a form, a repeated parameter | `400 invalid_request` |
| Token | A code that is unknown, used or older than 60 seconds; a redirect URI that is not the registered string; a verifier that does not hash to the challenge | `400 invalid_grant` |
| Token | Any grant but `authorization_code` | `400 unsupported_grant_type` |

A code is spent by being presented by the registered client, whatever the
outcome, so a failed exchange cannot be retried with the same code.

### The ID token

Signed `RS256`, five minutes long, with these claims:

| Claim | Value |
| --- | --- |
| `iss` | `http://127.0.0.1:<port>` |
| `sub` | The seed entry's `id`: stable across boots and machines, so the kernel's user row keyed on it survives a rebuild (`IDN-08`). |
| `aud` | The relying party's `client_id`. |
| `iat`, `exp`, `auth_time`, `jti` | Issue time, expiry, sign-in time, token id. |
| `nonce` | The request's, when it sent one. |
| `name`, `preferred_username` | Under the `profile` scope: the seed id, and the seeded address. |
| `email`, `email_verified` | Under the `email` scope: `<id>@<emailDomain>`, `true`. |

Addresses are synthetic (`SEC-20`): `emailDomain` defaults to `stand-in.test`,
a reserved top-level domain. `standInIdentities(manifest, emailDomain)` returns
the same identities the chooser shows, for a seed that writes the matching
kernel users.

**Provider-specific claims.** A relying party written against one tenant may
read claims generic OpenID Connect does not define: a Microsoft tenant's `oid`
(its stable subject), `tid` and `upn`; a Google tenant's `hd`. Reading one is a
recorded deviation (kernel runsheet Stage 2, item 4). `additionalClaims`
supplies them per seeded identity so that the relying party's code path runs
unchanged; it cannot set a protocol claim (`STAND_IN_PROTOCOL_CLAIMS`). Under
`dev-stack up` it is `standIn.additionalClaims`.

```ts
// A kernel written against a Microsoft tenant:
additionalClaims: (identity) => ({ oid: identity.sub, tid: "<local-tenant-id>", upn: identity.email }),
// A kernel written against a Google tenant:
additionalClaims: () => ({ hd: "stand-in.test" }),
```

## The seed runner

`dev-stack up` runs it; `runSeed(manifest, port)` is the same step alone. It
writes the manifest's seeded identities and clients
(`environments.md` "The local real stack") through a `SeedPort` the adopter's kernel implements, so
every boot rebuilds exactly the manifest's seed. It runs for a seeded
stand-in alone: `loadEnvironmentManifest` refuses a manifest whose
`identity_provider` is a `tenant` and that carries a `seed`
(`seed_with_tenant`), and `runSeed` refuses a manifest that carries none
(`no_seed`).

| Port method | Does |
| --- | --- |
| `ensureIdentity(record)`, `ensureClient(record)` | Make the row exist with exactly the record's grants; return `created`, `updated` or `unchanged`. |
| `listSeededIdentities()`, `listSeededClients()` | The seed-owned rows now stored, so the runner can find those the manifest dropped. |
| `removeIdentity(sub)`, `removeClient(id)` | Remove a seed-owned row and its grants. |

A port acts on seed-owned rows only; the kernel keeps its own record of which
rows the seed created and never lists, changes or removes any other. An ensure
whose id is held by a row the seed does not own (a person who signed in
through a tenant) rejects and leaves that row as it is.

```ts
const summary = await runSeed(manifest, kernelSeedPort);
// { identities: [{ id, change }], clients: [{ id, change }], removedIdentities, removedClients }
```

- **Local only.** It throws `SeedRefused` (`reason` from `SEED_REFUSALS`),
  before the port is called, unless the manifest's `environment` is `local`, a
  seed is present (`SEC-20`) and every seeded identity's id is one the
  stand-in can present.
- **Same subject as the stand-in.** An identity is written under the `sub` the
  stand-in issues (`standInIdentities`), so a sign-in lands on the seeded row.
- **Idempotent.** Identities are ensured, then clients, then dropped seed-owned
  rows are removed; a second run on the same manifest reports every row
  `unchanged` and removes nothing. A no-grant user is kept with zero grants.
- **Failures propagate.** A port error is not caught; the seed may be partly
  applied and the next run completes it.
- **Identifiers only.** The summary and the refusal messages carry ids, never
  purposes or grants.

`InMemorySeedPort` is a `SeedPort` held in maps (`identities`, `clients`), for
tests of the runner and of an adopter's seed wiring.

## The local-only guard

A script that seeds test identities, test clients or fixtures, grants to
them, or mints a token for a seeded identity calls `assertLocalOnly` before it
does (`SEC-20`), with the environment manifest it acts under and the
connection URL of every database it opens:

```ts
import { NO_DATABASE, assertLocalOnly } from "@yourfriendaaron/dev-stack";

assertLocalOnly({ manifest, databases: [config.kernelDatabaseUrl] });
// A script that opens no database says so:
assertLocalOnly({ manifest, databases: NO_DATABASE });
```

It throws `LocalOnlyRefused` (`reason` from `LOCAL_ONLY_REFUSALS`):

| Reason | When |
| --- | --- |
| `manifest_missing` | No manifest was handed in. It is always required: it is what tells a production process reaching its database through a loopback proxy from a local one. |
| `environment_not_local` | The manifest's `environment` is not `local`. |
| `identity_provider_tenant` | The manifest's `identity_provider` is a `tenant`: the environment is tenant-connected, and nothing is seeded, granted or minted into it. A manifest handed without its `identity_provider` is not judged on it. |
| `databases_unnamed` | `databases` is absent, an empty list, or anything but a list or `NO_DATABASE` (`"none"`). An empty list is never "opens none", so a URL filtered out because its variable was unset refuses. |
| `database_url_invalid` | A database is not a string written as a URL. |
| `database_not_loopback` | A URL's host, or a `host` or `hostaddr` parameter, is not `127.0.0.1`, `[::1]` or `localhost` (`LOOPBACK_HOSTS`); the URL has no host, so the driver would take one from its own environment; or a driver may read it differently from `URL`: surrounding whitespace, a comma in the authority, a second `@` before the query. |

- **Identifiers only.** A refusal names the position of the database, never
  the URL.
- **Where it does not load.** The import is static and this package is a
  development dependency, so in an image that installs production
  dependencies only, a script carried into it fails to resolve the import and
  runs no statement. In an image that installs development dependencies the
  refusal is the only protection.
- **It judges what it is handed.** A database the script opens and does not
  name passes, and so does a loopback port forwarded to another machine under
  a manifest that says `local`.

The conformance pack's `checkLocalOnlyScripts` fails a script under
`apps/<app>/scripts/` unless it makes this call, bound from this package, as
its first top-level statement after imports and declarations, names the module
that does, or is listed as one that does none of the three.

## The live tier's object store

The object store's live file (`packages/capability/test/live/object-store.test.ts`)
proves the S3-compatible adapter against a real store: an upload of another
length or type refused, a second upload to a written key refused, the
download's response overrides, a link refused past its lifetime, and the
app's credential refused on a bucket not its own. The direct upload's live
file (`packages/capability/test/live/direct-upload.test.ts`) runs the
upload tool's command through the real `curl` against the same store, with
an edge in front serving `/intake/*` from the bucket.
The store runs in a container beside the live tier's PostgreSQL server, both
from the root `compose.yaml`.

- **Image.** SeaweedFS (`weed mini`, one process), Apache-2.0, from
  `docker.io/chrislusf/seaweedfs`, pinned by digest in `compose.yaml`
  (`SEC-19`); Renovate moves the pin. Chosen for its licence, its active
  releases, and because it enforces what the live file proves: signed
  `Content-Length` and `Content-Type` on a presigned `PUT`, a signed
  `x-amz-checksum-sha256` that refuses another body with 400, a signed
  `If-None-Match: *` that refuses a second `PUT` to a key with 412, signed
  `response-content-disposition` and `response-content-type` on a `GET`,
  `X-Amz-Expires`, and an identity's actions narrowed to one bucket.
- **Start.** `docker compose up -d --wait` starts both servers on loopback
  ports with their data on a tmpfs and creates the buckets `app-files` and
  `other-files`, with a test-only credential narrowed to `app-files`. The
  header of `compose.yaml` names the `LIVE_DB_*` and `LIVE_S3_*` values the
  live tier reads; `docker compose down -v` removes both. `ci.yml`'s `live`
  job runs the same file under a project name of its own:

  ```sh
  docker compose up -d --wait
  pnpm run test:live   # with the LIVE_* values compose.yaml's header names
  docker compose down -v
  ```

- **A store of your own.** Point `LIVE_S3_*` at any store and the live file
  runs against it, which needs every
  `LIVE_S3_*` variable: `ENDPOINT`, `REGION`, `BUCKET`, `OTHER_BUCKET`,
  `ACCESS_KEY_ID`, `SECRET_ACCESS_KEY`, the credential narrowed to `BUCKET`.
  They are machine-local (`mise.local.toml`), never committed. A missing
  one fails the file; it never skips.
