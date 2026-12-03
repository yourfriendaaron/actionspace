# Environment manifest: <project>

<!--
  Copy to the repository, one file per environment or one file with a column
  per environment, and load it at boot through the typed configuration
  accessor (`SEC-04`). Procedure: `contracts/guides/environments.md`.

  Placeholders only. Machine-specific values (ports, tunnel names, local
  hostnames, paths) are inputs read from the process environment or a
  git-ignored machine-local file; never commit one. Secrets appear by NAME
  and secret store only. The loader refuses a placeholder that reaches boot,
  and the kernel refuses a manifest that mixes environments
  (`guides/environments.md` "Closed within an environment").
-->

> Status: draft | in use since <commit>

## Identity and hostnames

| Field | local | production |
| ----- | ----- | ---------- |
| `environment` | `local` | `production` |
| `issuer` | `https://<local-kernel-host>` _from machine-local input_ | `https://<kernel-host>` |
| `identity_provider` | `local_stand_in`, the local sign-in of a seeded stand-in; or `tenant`, for a tenant-connected environment: _tenant identifier and console owner; it may be production's_ | `tenant`: _tenant identifier and console owner_ (`local_stand_in` is refused at boot) |
| `identity_provider.relying_party.client_id` | `<kernel-client-id-local>` _the stand-in's registration, or the kernel's at the tenant; it may be production's_ | `<kernel-client-id>` _as the provider's console shows it; its secret is a name under Secrets_ |
| `identity_provider.relying_party.redirect_uri` | `https://<local-kernel-host>/<provider-callback-path>` | `https://<kernel-host>/<provider-callback-path>` _exact, at the issuer_ |
| `hostnames` | _derived from machine-local input; for a seeded stand-in a tunnel hostname replaces it for a session_ | _the registered subdomains_ |

## Apps and resources

Derived, never listed here (`ARCH-26`): `declaredManifestEntries`
(`@yourfriendaaron/kernel/declared-apps`) builds each environment's `apps`,
`resources`, app and agent connector clients and hostnames from the app declarations
(`apps/<app>/app.json`) when the manifest loads.

| Field | local | production |
| ----- | ----- | ---------- |
| `apps[].base_url` (`JWT-18`) | _each declaration's `local.port` at the machine-local hostname_ | _each declaration's `production.origin`, leaving out an app whose `production.deploy` is `false`_ |
| `resources[]` (`MCP-17`, `JWT-16`) | _the base URLs, and each declared agent surface at its `agent.path`_ | _the base URLs, and each declared agent surface at its `agent.path`_ |

## Client registrations

Closed lists (`MCP-21`, `JWT-16`).

| Client id | Kind | Environment | Redirect URIs (exact) |
| --------- | ---- | ----------- | --------------------- |
| _each app's name_ | `app` | both | _derived: the app's base URL and its callback path_ |
| `<app>-connector` | `agent` | production | _derived: the declaration's `agent.connector.redirectUris.production`_ |
| `<native-host>` | `native` | local | `http://127.0.0.1:<fixed-port>/callback` _port from machine-local input_ |
| `<app>-connector` | `agent` | local | _derived: `agent.connector.redirectUris.local`, such as_ `http://localhost:<fixed-port>/callback` _the string the agent host opens, by name or by address; a `local` manifest alone admits it_ |
| `<localhost-only-host>` | `native` | local | `http://localhost:<fixed-port>/callback` _for a host that sends only this form; a `local` manifest alone admits it_ |

A production row with a loopback address is a named departure, never a default
(`guides/environments.md` "A named, bounded departure"): the boot hands the
loader its field, exact string and deviation, and the loader admits that one
entry.

## Local seed (a seeded stand-in only)

A tenant-connected local manifest carries no `seed`: delete this section. A
`seed` in any other environment is refused at boot.

| Seed | Id | Purpose | Grants |
| ---- | -- | ------- | ------ |
| identity | `admin` | Operator paths | _all roles_ |
| identity | `user` | Ordinary use | _the ordinary role_ |
| identity | `no-grant` | Refusal paths | _none_ |
| client | `<agent-client>` | Connector and agent flows | _its scopes_ |

Fixtures are synthetic (`SEC-20`).

## Secrets (names only)

The Expires column is this document's alone, for a developer credential
(`SEC-20b`); the loaded manifest's `secrets` holds name, store and rotation.

| Name | Environment | Store | Rotation | Expires |
| ---- | ----------- | ----- | -------- | ------- |
| `<NAME>` | _production_ | _secret store_ | _interval, `SEC-18`_ | |
| `<DEVELOPER_NAME>` | _local, tenant-connected_ | _the git-ignored developer credentials file_ | _who replaces it at expiry_ | _the expiry set at the provider_ |
