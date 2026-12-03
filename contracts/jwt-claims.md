# JWT claims contract

> Tier 1 contract · Status: stable
> Governs: issuing or verifying a JWT, token claims, lifetimes, algorithms,
> audience or issuer values, or scope naming

Rationale: `guides/security.md` "Rationale: jwt-claims.md".

## Hard rules

1. `JWT-01` · **The kernel is the one issuer of platform identity** for users,
   service principals and agent clients. No other app issues identity tokens or
   integrates with the IdP.
2. `JWT-02` · **Algorithms are pinned per issuer, never mixed.** IdP → kernel:
   the provider's algorithm, pinned explicitly, verified only by the kernel.
   Kernel → app: RS256 or EdDSA (asymmetric; never a shared secret). A validator
   accepting both sets, or `none`, is forbidden (`SEC-03`).
3. `JWT-03` · **Every kernel-issued token carries `iss`, `aud`, `sub`, `iat`,
   `exp`, `jti`.**

   **3a.** Every verifier checks all six.
4. `JWT-04` · **Platform claims:**
   - `principal_type`: `"user"`, `"service"` or `"agent"`, a cloud agent
     (`IDN-13`).
   - `envelope_id` (`IDN-14`): required on an `agent` token, carried
     unchanged on a `service` token derived from one, never on a `user`
     token.
   - `email`: only when `principal_type` is `"user"` (optional there); never
     a key or an authorization input. One input outside the kernel's own
     tokens is an exception: an identity assertion's `email` names the person
     at the identity-assertion grant, matched to the address the provider
     sign-in stored or, in a composition's alias domain, to the one account
     the provider's directory says holds it (`JWT-16`).
   - `roles`: global role names, may be empty; informational, never an
     authorization input (`AUTHZ-03`).
   - `scopes`: enforced before any other check.
   - `act`: delegation only; the effective principal's `sub` and
     `principal_type`, optionally nested for a chain.
   - `name`: optional display name, same trust class as `email`; verifiers
     tolerate its absence.

   **4a.** A verifier refuses a missing or malformed `principal_type`,
   `roles` or `scopes`, a malformed `act`, an `agent` token without
   `envelope_id`, and a `user` token with one.
5. `JWT-05` · **Lifetimes.** User access token ≤ 15 minutes. Any non-user
   access token, agent clients and displays included (`IDN-04`), ≤ 5 minutes.
   Authorization code ≤ 5 minutes, single use. Refresh token ≤ 90
   days, rotated on every redemption (`JWT-16`); an agent client's or a
   display's expires after 30 days without redemption and is device-bound where
   the client supports it.
   A long run refreshes at the boundary; never widen a lifetime. The
   interface's backend redeems the refresh token silently (`IDN-09`), so no
   person is signed out at the 15-minute boundary.

   **5a.** A verifier refuses a longer-lived access token.

   The ceilings are defined once, as `JWT_LIFETIME_CEILINGS` from
   `@yourfriendaaron/capability/jwt`; an issuer and the conformance check
   read them there and never restate a number.
6. `JWT-06` · **Validation, every app, every request:**
   1. Parse.
   2. Verify the signature against the kernel's JWKS (cached ≤ 5 minutes,
      so a revoked key stops verifying within them, and re-fetched on an
      unknown key id), with an algorithm from the pinned set.
   3. Verify `iss` equals the configured kernel issuer.
   4. Verify `aud` contains this app's own identifier, the receiver's only
      audience check.
   5. Verify `exp > now` and `iat ≤ now + 60s`, and that `sub` and `jti` are
      present (`JWT-03`).
   6. Verify `principal_type` is `user`, `service` or `agent`.
   7. Build the `AuthzContext` (`AUTHZ-01`).

   **6a.** The kernel validates so. On `mcp`: `MCP-06a`.
7. `JWT-07` · **Failure is `401` with `code: invalid_token`** and no token
   contents in the body.

   **7a.** A verifier refuses with one `invalid_token` error and one detail.
8. `JWT-08` · **Never log token contents.** Only `sub`, `act.sub` and `jti` are
   loggable.
9. `JWT-09` · [advice] **Not in the token:** avatar, locale, timezone, per-resource
   permissions, organization metadata, tenant id. Fetch from the kernel if
   needed. `name` is the one presentation field in it.

## Scope naming

11. `JWT-11` · **Scopes name capabilities, not privilege tiers.** Tiers live in
    role names (`crm.admin`, `crm.user`), which bundle scopes. Never a scope
    named `<app>:admin`.
12. `JWT-12` · **Format:** `<app>:<resource>.<verb>` (`crm:firm.create`,
    `billing:invoice.void`); `<app>:<verb>` (`crm:read`) only for whole-domain
    access with no consumer for finer grain yet. `define()` refuses any other
    shape.
13. `JWT-13` · **One scope is one coherent surface, granted as a unit.** Fold
    two that are always granted together; split two that could be granted
    alone.
14. `JWT-14` · **A new gated surface gets a new scope**, never a reused
    umbrella.
15. `JWT-15` · **Higher-consequence surfaces get their own scope** even inside a
    domain the caller can write: bulk export, mail to a segment, external share
    links, recurring spend, a service principal's broad cross-boundary read. A
    `restricted` capability (`CAP-16`) takes its own export scope.

    **15a.** `define()` refuses a `restricted` capability whose scope an
    unrestricted one shares.

**Adding a scope** touches two places: the app's own scope enum (until then
every typed use fails to compile), which `scopesForApp` reads, and
the role definitions in the kernel's bootstrap script, then re-run it. An app's
sign-in request derives its scope list from the enum by app prefix and never
hardcodes one. A machine principal gains it only through `IDN-11`.

**Renaming a scope**, in order (a capability declares one `required_scope`, so
no multi-name check is needed):

1. The kernel grants both the old and the new name.
2. Wait one maximum user access-token lifetime (`JWT-05`).
3. Switch `required_scope` to the new name.
4. Remove the old name from the grants and from the `SCOPES` enum.

## Flow hardening

16. `JWT-16` · **The kernel refuses any authorization-code flow, for any client,
    that lacks:**
    - PKCE with `S256`, never `plain`, confidential clients included: no
      `code_challenge` or a mismatched `code_verifier` is refused.
    - Exact, string-for-string redirect URI matching against the registered
      list: no prefix, wildcard or substring. A native client's loopback
      redirect with a fixed port (RFC 8252) is a valid registration in the
      local environment; a wildcard or variable port is not. One exception:
      a client admitted by a client metadata document (`MCP-21`) may return
      to its loopback redirect on any port (RFC 8252 §7.3), and the person
      is asked every time it uses a port its document does not list.
    - Refresh rotation with reuse detection, for every client: each
      redemption retires the presented token; presenting a retired one revokes
      the whole family. The one overlap: the direct parent of a live refresh
      token, redeemed again by its own client under 10 s after it retired,
      mints again, at most 8 times, so a serverless app's copies refreshing at
      once keep the person signed in. Redeeming one sibling retires the
      others. A display rotates strictly.
    - The audience: the client sends `resource=<the app's canonical resource
      URI>` on both the authorization and the token request, and the kernel
      mints `aud` for that one app (`IDN-01`; checked at `JWT-06` step 4).

    A public client holds no client secret; the kernel treats a client that
    ships one as public.

    **The device-authorization grant (RFC 8628) enrolls a display.** The
    kernel's unauthenticated device route answers a pair: a device code the
    display keeps and a user code the display shows, 8 characters of Crockford
    base32, valid 10 minutes, single use. The display polls the token route
    every 5 s and honours `slow_down`; the device route is rate limited per
    source address, the token route's device grant per device code (an unknown
    code per source address), and both in total (`CAP-17`), and refusals above
    a rate alert (`OBS-11`). The user code admits nothing alone: only an
    admin's audited `enroll_display` binds it. Binding a fresh code to an
    existing display ends every refresh family that display held, so a
    replaced screen stops reading within one access-token lifetime. The refresh
    family above covers displays: rotation, reuse detection and the idle bound
    (`JWT-05`).

    **The identity-assertion grant (RFC 7523 jwt-bearer with an ID-JAG)
    signs an organisation's people in to an app with no approval page.** It
    exists only when the kernel's composition names one trusted issuer, and
    only a metadata client whose allowlist entry opts in
    (`identity_assertion: true`) presents one; the operator's opt-in stands
    in for each person's approval (`JWT-17`). Every
    failure is `invalid_grant`. The assertion's `iss` equals the trusted
    issuer as an exact string before anything is fetched; its keys come only
    from the issuer's discovery document and key set, never its header;
    ES256 or RS256; `typ` `oauth-id-jag+jwt`; `aud` the kernel's issuer;
    `client_id` the authenticated client; `sub` present; 60 s of skew on
    `exp`, `iat` and `nbf`; `jti` spent once per issuer until `exp` plus the
    skew, and a replay check that cannot run refuses. The person is the one
    kernel user whose address equals the `email` claim, case
    ignored; when none does and the address is in an alias domain the
    composition names, it is the kernel user of the one enabled account the
    provider's directory says holds the address, and a directory that does not
    answer refuses with a retry. An account there with no kernel user signs
    in for the first time when an automatic grant (`AUTHZ-14`) gives the
    address it signs in with a role on the app: its kernel user is created
    on the directory's subject, as a provider sign-in keys it (`IDN-08`), its
    automatic grants are applied and the invites held for that address
    redeemed, so an assertion makes a person with no fresh login at the
    kernel; otherwise no user is created. A person the kernel holds no name
    for takes the directory's. None,
    two, a person disabled at the provider (`IDN-09c`), and a person whose
    sessions were ended and who has not signed in since (`IDN-10a`) are
    refused. The account an assertion names (`iss`, `sub`) stays linked to
    the one person it first signed in and never signs in another; a person
    holds one live account per issuer until their sessions are ended. The token is the code
    grant's, with no refresh token; a person with no role on the app gets
    none.
17. `JWT-17` · **A token with `act` carries the intersection of the effective
    and acting principals' grants, never the union**, on both minting paths.
    The paths are the exchange endpoint, an agent client's own
    authorization-code flow (`IDN-04`) and its identity-assertion grant
    (`JWT-16`); in the code flow the person's consented scopes for that
    client are a further term (`IDN-11`), in the assertion grant no consent
    is read and the entry's opt-in stands in for it, and in both the
    client's grant is the ceiling: it never carries a person's scopes as its own. The
    kernel computes
    it; apps enforce `scopes` and never walk the chain. A scope the ceiling
    removed is refused as an ordinary missing scope
    (`authz.md` "The procedure"). A cloud agent's terms follow its mode
    (`AUTHZ-15`): on request, its grant and the requester's; mandated, the
    mandate's covered capabilities and its definition's grant, with
    `act.sub` the grantor; a mitigation envelope's token also names the
    grantor (`CAP-31`). An own-account token carries no `act`; its scopes
    are the definition's `own_account_capabilities`.

## Issuer and audience values

18. `JWT-18` · **`aud` is the app's registered base URL; `iss` is the
    kernel's.** The kernel mints `aud` from the base URL in the app's kernel
    record, never from a redirect URI, and that value equals the audience the
    app verifies (`JWT-06` step 4). Every app's configured issuer equals the
    kernel's issuer URL. One app, one host (`ARCH-02`): a subdomain, never a
    path. A host change moves base URL, redirect URIs and audience together
    (`guides/new-app-runsheet.md` "Changing an app's host"). Per-environment values: `WF-21`.
    - **18a.** **In an environment manifest the issuer and each app's base
      URL are exactly `https://host[:port]`, and no two apps share a base
      URL.**

## Examples

**A user calling an app:**

```json
{
  "iss": "https://os.acme.com",
  "aud": "https://crm.acme.com",
  "sub": "usr_01HQX9K3M2N4P5R6S7T8V9W0X1",
  "iat": 1746628800, "exp": 1746629700,
  "jti": "tok_01HQX9K3M2N4P5R6S7T8V9W0X2",
  "principal_type": "user",
  "email": "alice@acme.com",
  "name": "Alice Anders",
  "roles": ["crm.user"],
  "scopes": ["crm:read", "crm:write"]
}
```

**Delegation (RFC 8693, `IDN-04`):**

```json
{
  "iss": "https://os.acme.com",
  "aud": "https://billing.acme.com",
  "sub": "svc_crm",
  "principal_type": "service",
  "iat": 1746628800, "exp": 1746629100,
  "jti": "tok_01HQX9K3M2N4P5R6S7T8V9W0X3",
  "roles": [], "scopes": ["billing:read"],
  "act": { "sub": "usr_01HQX9K3M2N4P5R6S7T8V9W0X1", "principal_type": "user" }
}
```

**An agent client acting for a user (`IDN-04`).** The delegation example
with `sub` = `svc_editor_agent`, `aud` = the CRM and `scopes` =
`["crm:read"]`: the person holds `crm:read` and `crm:write`, the client's
grant carries `crm:read`, and the token carries the intersection (`JWT-17`).

**A cloud agent acting on request (`IDN-14`).** The delegation example with
`sub` = `agt_grant_watcher`, `principal_type` = `"agent"` and a top-level
`"envelope_id": "env_01HQX9K3M2N4P5R6S7T8V9W0X4"`; `act` names the
requester, and `scopes` is the intersection (`JWT-17`).
