# Calendar connector

This example shows how an app gets a user's permission to use a third-party
service, here a made-up calendar vendor called Acme, and then uses that
permission on the user's behalf. That is a **connector**: one domain's
integration with an outside service that holds access the user handed over
(the glossary's [definition](../../../../../contracts/glossary.md)). A
**domain** is one business area inside an app, with its own database schema.

It matters because a calendar token is a key to someone's life. The example
keeps that key inside the one app that asked for it, stores it encrypted,
never writes it to a log, and refuses any OAuth callback that does not belong
to the user who started it. All of it fits in one file,
[`acme-calendar.ts`](./acme-calendar.ts), behind
`createAcmeCalendarConnector`.

## The parts

The connector does no I/O of its own. Everything it touches arrives as a
dependency, so an adopting app plugs in its own database stores, cipher and
HTTP client, and the tests plug in fakes.

```mermaid
flowchart LR
  route["Your app's route<br/>(user already signed in through the kernel)"]
  cap["A capability<br/>(audits every use)"]
  subgraph conn["acme-calendar.ts"]
    begin["beginConnection"]
    complete["completeConnection"]
    get["getDelegatedToken"]
  end
  attempts[("OAuthAttemptStore<br/>state, verifier, redirect URI")]
  tokens[("ConnectorTokenStore<br/>encrypted token row")]
  cipher["TokenCipher<br/>encrypt / decrypt"]
  vendor["Acme token endpoint<br/>(through the fetch seam)"]
  logger["Logger<br/>identifiers and counts only"]

  route --> begin
  route --> complete
  cap --> get
  begin --> attempts
  complete --> attempts
  complete --> vendor
  get --> vendor
  complete --> cipher
  get --> cipher
  complete --> tokens
  get --> tokens
  conn --> logger
```

| Dependency | What it does |
|---|---|
| `config` | Client id, client secret, the vendor's authorize and token URLs, and the exact redirect-URI allowlist. |
| `attempts` (`OAuthAttemptStore`) | Holds one pending sign-in attempt per `state` value and hands it back once. |
| `tokens` (`ConnectorTokenStore`) | Holds one token row per user and vendor. Its type accepts only encrypted strings, and a refresh writes through its compare-and-set `replace`. |
| `cipher` (`TokenCipher`) | Encrypts tokens before they are saved and decrypts them on read, each under its `TokenCipherContext`: the user, the provider and the column. |
| `fetch` | The only way out to the vendor. |
| `logger` | Receives failure events with no secret in them. |
| `now`, `newOpaqueValue`, `challengeFor` | The clock, a random-value source, and the PKCE hash, injected so tests are exact. |

## The main journey: connecting a calendar

The **kernel** is the one app that signs people in and issues the tokens every
other app checks. The user is signed in through it before any of this starts.
Signing in to Acme never signs anyone in to your app: success here means only
"tokens stored".

```mermaid
sequenceDiagram
  actor U as User (signed in via kernel)
  participant A as Your app route
  participant C as Connector
  participant S as OAuthAttemptStore
  participant V as Acme
  participant T as ConnectorTokenStore

  U->>A: Connect my calendar
  A->>C: beginConnection(ctx, redirectUri)
  C->>C: requireInteractiveUser(ctx)
  C->>S: save(state, user, verifier, redirectUri, expires in 10 min)
  C-->>A: authorize URL with state and S256 code_challenge
  A-->>U: redirect to Acme
  U->>V: approve calendar.read calendar.write
  V-->>U: redirect back with state and code
  U->>A: callback(state, code)
  A->>C: completeConnection(ctx, {state, code})
  C->>S: consume(state, ctx.acting_for.sub)
  S-->>C: verifier and redirectUri, or nothing
  C->>V: POST token endpoint: code, code_verifier, client secret
  V-->>C: access_token, refresh_token, scope, expires_in
  C->>C: cipher.encrypt both tokens
  C->>T: save(encrypted row)
```

Both entry points call `requireInteractiveUser`. It passes only when the
caller is a user acting for themselves: `ctx.principal.type` is `"user"` and
`ctx.principal.sub` equals `ctx.acting_for.sub`. A service, or anyone acting
for someone else, gets `connector_oauth_invalid`.

The `redirectUri` a route hands `beginConnection` is held to
`config.redirectUriAllowlist` exactly: any other value is refused with
`connector_oauth_invalid` before an attempt is saved, so an unlisted URI never
reaches the vendor.

## One attempt, one use

Each `beginConnection` creates one attempt, keyed by a random `state` and
bound to the user's kernel subject (their stable user id). It carries the
PKCE verifier, so a stolen authorization code is useless without it.

```mermaid
stateDiagram-v2
  [*] --> Pending: beginConnection saves state
  Pending --> Consumed: callback, same user
  Pending --> Pending: callback from another user (refused, attempt kept)
  Consumed --> Exchanged: not expired, vendor accepts
  Consumed --> Refused: expired (10 min) or vendor refuses
  Exchanged --> [*]: tokens stored
  Refused --> [*]
```

What the tests prove about it:

- A callback under a different kernel user is refused, and the real user can
  still finish with the same `state`.
- A replayed `state` is refused, because `consume` hands an attempt back once.
- An attempt at or past its 10 minute life is consumed and refused before any
  request reaches the vendor.

The single use and the per-user binding live in the store you supply: the
connector passes the user to `consume` and trusts what comes back. Your
`OAuthAttemptStore` must delete on read and match on both `state` and user,
as the test store does.

## Using the token later

A capability (one business operation, declared once, which checks permission
and records an audit entry) calls a connector operation, and that operation
calls `getDelegatedToken(userSub)` with the user the capability runs for.
Only code under `src/connectors/` names this function
([`CONN-05a`](../../../../../contracts/connectors.md)), so no route or screen
can pull a raw token out.

```mermaid
flowchart TD
  start["getDelegatedToken(userSub)"] --> find{"Row for this user<br/>and acme-calendar?"}
  find -- no --> nc["throw connector_not_connected"]
  find -- yes --> marked{"reconnect_needed?"}
  marked -- yes --> rn["throw connector_reconnect_needed"]
  marked -- no --> fresh{"expires_at more than<br/>60 s away?"}
  fresh -- yes --> dec["decrypt access_token and return it"]
  fresh -- no --> refresh["POST token endpoint<br/>grant_type=refresh_token"]
  refresh --> ok{"Vendor answer valid?"}
  ok -- yes --> save["encrypt and replace, only over the row read;<br/>a refresh answer with no refresh token keeps the one held"]
  save -- written --> ret["return the new access token"]
  save -- "another refresh wrote first" --> find
  ok -- invalid_grant --> mark["mark reconnect_needed over the row read,<br/>tokens kept"] --> rn
  ok -- no --> err["throw connector_oauth_rejected<br/>or connector_oauth_invalid<br/>(stored row unchanged)"]
```

The 60 second margin means a returned token has at least a minute left. The
code exchange's answer must carry a refresh token; a refresh's answer may
omit one (RFC 6749 section 6), and then the connector keeps the refresh
token it holds and stores the new access token beside it.

Two refreshes for the same user may start at once. Each writes only over the
row it read (`replace` compares `updated_at`), so the second to finish loses,
rereads and returns the winner's token set rather than overwrite it. A
reconnect's `save` raises `updated_at` past the stored row's, so a refresh
that read the row before it loses the same way, even within one millisecond. A vendor
that answers a refresh with `invalid_grant` marks the connection
`reconnect_needed` and erases nothing: the user reconnects through
`completeConnection`, which clears the mark. When the vendor rotates refresh
tokens, the loser's refusal is of a token the winner already redeemed, so it
marks nothing once the winner has written, and the winner's set replaces the
mark if the refusal landed first
([`CONN-03`](../../../../../contracts/connectors.md) 3b).

## Tokens at rest

`ConnectorTokenRow` is the table's shape: `user_sub`, `provider`,
`access_token`, `refresh_token`, `scope`, `expires_at`, `updated_at`,
`reconnect_needed`, and no id token ([`CONN-03a`](../../../../../contracts/connectors.md)). The two token
columns have the type `EncryptedSecret`, a branded string only `TokenCipher.encrypt`
produces, so passing plaintext to `save` fails to compile
([`SEC-24`](../../../../../contracts/security.md)).

Every `encrypt` and `decrypt` call carries a `TokenCipherContext`: the user the
row was asked for, the provider and the column (`access_token` or
`refresh_token`). Your cipher binds it as associated data (for AES-GCM, the
AAD), so a ciphertext copied from one user's row to another's, or from
`refresh_token` to `access_token`, fails to decrypt instead of handing one
user's token to another.

The test cipher only prefixes `sealed:` and records the context of each call.
It proves the plumbing, not the encryption: you supply a real
authenticated-encryption adapter and its key management.

## When the vendor fails

The vendor's response is treated as hostile. Its body is never returned and
never logged.

| What Acme does | What the caller gets | What is logged |
|---|---|---|
| `400` with `invalid_grant` on a refresh | `ConnectorError("connector_reconnect_needed")`, the row marked and kept | `connector_call_failed` |
| Any other non-2xx status | `ConnectorError("connector_oauth_rejected")` | `connector_call_failed` |
| 2xx with a body that is not JSON | `ConnectorError("connector_oauth_invalid")` | `connector_call_failed` |
| JSON missing an access token, scope, or a positive `expires_in`, or a refresh token on the code exchange | `ConnectorError("connector_oauth_invalid")` | `connector_call_failed` |

The log event carries only `provider`, `operation` (`exchange_code` or
`refresh_token`), `status`, `attempt` and `will_retry`. The failure test
writes a canary code, client secret, verifier and vendor body, then checks
that none of them appears in any log line. A failure stores no token: the
held token set stays as it was.

## What the example leaves to you

- **The routes.** The example holds no HTTP code. Your route authenticates
  with the kernel first and builds the `AuthzContext` it passes in.
- **The audit.** The connector writes no audit entry. The capability that
  uses it does, under the caller's kernel subject
  ([`CONN-07`](../../../../../contracts/connectors.md)).
- **Storage and secrets.** Real stores in the owning domain's schema and
  database role, the client secret from your typed config, and real
  encryption. The example proves none of key management, database grants or
  encryption strength.
- **Where it lives.** In an app, the module sits at
  `apps/<app>/src/connectors/<domain>/acme-calendar.ts`, one per vendor per
  domain ([`CONN-02`](../../../../../contracts/connectors.md)). A second app
  that needs the same calendar stands up its own connector.

## Run the tests

The tests use in-memory stores and a stubbed `fetch`, hold no real secret,
and need no Postgres. From the repository root:

```sh
pnpm exec vitest run packages/capability/test/calendar-connector.test.ts
```

`pnpm test` runs them with the rest of the server-free suite.

## Read the code

| Concern | File |
|---|---|
| The connector, its stores and cipher interfaces | [`acme-calendar.ts`](./acme-calendar.ts) |
| Every behaviour above, as tests | [`calendar-connector.test.ts`](../../../test/calendar-connector.test.ts) |
| `AuthzContext`, `principal` and `acting_for` | [`context.ts`](../../context.ts) |
| The `Logger` port | [`ports.ts`](../../ports.ts) |
| `captureLogger`, the log fake the tests read | [`testing.ts`](../../testing.ts) |
| The rules a connector follows | [`contracts/connectors.md`](../../../../../contracts/connectors.md) |

This example's entry in the reference implementations:
[Calendar connector: delegated OAuth stays app-local](../../../../../templates/reference-implementations.md#calendar-connector-delegated-oauth-stays-app-local).
