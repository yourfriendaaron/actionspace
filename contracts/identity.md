# Identity contract

> Tier 1 contract · Status: stable
> Governs: delegation, a service acting for a user, service identity, or audit
> attribution across an app boundary

Rationale: `guides/security.md` "Rationale: identity.md".

## Hard rules

1. `IDN-01` · **Delegation is the only way a user's identity crosses an app
   boundary.** Within one app the verified context is passed, never the
   token. A call to another app that a user set in motion carries a delegated
   token minted by the kernel for the receiver (`IDN-04`): the calling app is
   `sub`, the user is `act.sub`. The caller exchanges for it, and every call
   to another app carries a token whose `aud` is the receiver alone. A token
   is never forwarded as received, to an app or a third party. A service token with no `act` never stands
   for a user; it is for a call no user set in motion. Each app verifies and
   audits independently.
4. `IDN-04` · **Service-on-behalf-of-user is explicit delegation**, for an app
   calling another app inside a user's request and for a worker, job or
   consumer acting for a user whose session is gone:
   1. The service obtains its own token with client credentials.
   2. It asks the kernel's exchange endpoint for a delegated token, presenting
      proof it acts for that user: stored consent, a workflow record, or a
      recent token id inside the delegation window.
   3. The kernel mints `sub` = the service, `act.sub` = the user.
   4. The receiver authorizes against `act.sub` and audits `sub`.

   **An agent client is its own principal, acting for a person.** Its own
   authorization-code flow mints the same shape over the agent surface: `sub`
   = the agent client, `act.sub` = the person (`JWT-17`). It never holds or
   forwards a person's token. One agent client, one principal: no identity
   shared across agents or standing for the fleet. An agent acting on its own
   account (a maintenance task) is a service principal with its own narrow
   scopes and no `act`.

   These and a cloud agent's per-act exchange (`IDN-14`) are the only ways
   a non-user token carries a user identity.
7. `IDN-07` · **Background work captures identity at enqueue**: the originating
   `sub` and `act` chain, the `correlation_id`, and the scopes checked. The
   worker exchanges for a delegated token and runs under it, never under its
   own broader scopes.
8. `IDN-08` · **A local user row is keyed by the kernel subject**, the
   `sub` upserted from the verified token at sign-in and matched on the
   stable external key. No auth-library adapter mints its own.

   **8a.** The user table's primary key is one column with no default id
   generator.

   **8b.** A display session has no local user row; a capability whose
   visibility needs one answers it `404`, as to any service principal.
9. `IDN-09` · **An app may hold a kernel refresh token for its session and
   redeem it to re-resolve the user's authorization.** All of:
   - Stored only in the app's encrypted `httpOnly` session cookie or, for at
     most 60 seconds after a scope renewal, the kit's encrypted `httpOnly`
     handoff cookie: never a database, browser storage, URL or log line.
     Neither cookie is passed to another app.
   - Redeemed only by the app it was issued to, for the owning session, to
     refresh that user's claims; never forwarded or exchanged for a service
     token.
   - `invalid_grant` (revoked, replayed, expired chain) ends the session; no
     retry.
   - If the kernel is unreachable, existing claims stand until the current
     access token's `exp` and not past it.
   - Every refresh updates the stored token id to the newly minted one.
   - The kernel's code and refresh answers for a person also carry
     `grantable_scope`: every scope the person's live grant allows this
     client for the app under its issuance ceiling and acting grant,
     whatever was requested. It grants nothing; an app reads it only to
     decide whether asking the kernel again can gain a scope.

   Revocation is bounded by the access-token lifetime, not the cookie lifetime.

   **9c.** **A person disabled or deleted at the identity provider loses app
   access with no admin step.** A kernel whose composition names the
   provider's account directory (`accountDirectory`) asks it at every mint
   that names a person: a code, a refresh, a delegation, a cloud agent's act
   for them, and the kernel's own admin page and inbox tokens. The kernel's
   pages that act on the session alone (an inbox item, its decline, a
   mandate's signing page) ask it too, and read a refused person as signed
   out: a page sends them to sign in, a form post answers `404`. A disabled or deleted account is `invalid_grant` and ends
   every refresh family the person holds, so their access ends within one
   access-token lifetime plus one minute of the disablement. A provider that
   gives no answer disables nobody: within 30 minutes of the last answer
   that kernel process confirmed for the person the mint goes ahead, and
   otherwise it is `503` `temporarily_unavailable`, which ends no session. A
   process with no such answer (a fresh start, another replica) has no
   grace. During an outage access ends within those 30 minutes plus one
   access-token lifetime.

   **9a.** A display's refresh family lives only in the app's encrypted
   `httpOnly` session cookie on that display, minting the non-user lifetime,
   rotating on every redemption and expiring on the agent client's idle bound
   (`JWT-05`). Suspend or revoke refuses the next mint and ends the family, so
   a suspended display stops reading within one access-token lifetime
   (`AUTHZ-08`).

   **9b.** **A browser session is `createWebSession` from
   `@yourfriendaaron/capability/web-session`, and the app passes
   `signInJourney`.** The kit holds:
   - The cookie is `__Host-<app>_session`, `HttpOnly`, `Secure`, `Path=/`,
     `SameSite=Lax`, with an `Origin` check on unsafe methods (`SEC-17`).
   - Every response, asset and error included, carries the newest pending
     `Set-Cookie`, its `Cache-Control` made `private`.
   - One redemption per session at a time in a process, under a deadline;
     every waiter gets its result. The cookie carries the access token, so a
     copy new to the session redeems only near expiry, and copies redeeming
     at once meet the kernel's overlap (`JWT-16`).
   - Only `invalid_grant` clears the cookie; any other failure keeps it,
     serving the access token to `exp`, then `503`.
   - A document with no session is redirected to sign-in, never sent
     `problem+json`; an API request gets `401` `invalid_token` (`JWT-07`).
   - A page is served only to a person holding at least one of the app's
     scopes; any other document gets a `403` page that echoes nothing and
     offers sign-out. API calls are left to the pipeline (`AUTHZ-03`).
   - The PKCE verifier and `state` are sealed in a flow cookie, never a URL,
     log line or body; `state` is compared before the code is spent.
   - The return path is a same-origin path and query, else `/`.
   - Sign-out is a same-origin `POST` that revokes the family (`SEC-22`).

   check: `sign-in-journey`.
10. `IDN-10` · **The platform is never an identity source of record for
    people.** The kernel and apps store, verify, reset or recover no human
    credential: no password or hash, recovery code, security question,
    registration, reset or email-verification flow. People authenticate at the
    client's identity provider; the kernel is its sole relying party
    (`JWT-01`). Someone outside the tenant gets a guest account at that
    provider, never a password login here. Service principals and agent
    clients are outside this rule: the kernel issues and rotates their machine
    credentials. Which console owns the human authentication controls is named
    in `guides/platform-adapters.md`.

    **10a.** **After a person's sessions end, their next sign-in is a fresh
    login at the provider, where the provider's adapter can prove one.** An
    adapter whose ID token carries a trustworthy `auth_time` declares it
    (`freshLogin`). Once `end_person_sessions` or `remove_all_access` sets a
    person's cut-off, the kernel on such an adapter refuses a provider token
    whose `auth_time` is absent, before the cut-off less clock skew, or more
    than the skew in the future, and asks the provider once more with
    `prompt=login`; a second such token is refused. A login after the
    cut-off keeps passing, so later sign-ins ride it. An adapter that does
    not declare it signs the person in as before, and the sign-out page says
    their identity provider sign-in stands.
11. `IDN-11` · **A machine principal's grant is a committed list, applied in
    place.** A service principal's or agent client's scope list is committed
    in code beside the role definitions, never derived from the roles or the
    scope enum, so a new scope reaches no machine by default; a broad
    cross-boundary read is granted explicitly and separately. When the list
    changes, the kernel's deploy-time reconcile applies it to the same client
    and principal through an audited write whose row carries the old and new
    lists; neither is replaced (`guides/kernel-runsheet.md` Stage 3, step 1).
    Widening an agent client's list needs the
    director's word (`WF-08`); narrowing does not and holds from the next
    mint. An agent client's mint intersects its grant, the scopes the person
    consented to for that client, and the roles' (`JWT-17`): after a widen it
    keeps its old scopes until the person approves the new ones at next
    sign-in. A service principal has no consent step. Suspend is
    reversible and audited, every mint path refuses a suspended principal, it
    ends the client's refresh families, and it is what the kill switch does; revoke is
    terminal and a revoked principal is never revived. A leaked secret is
    answered by rotating it and suspending the client. A coverage report names
    each agent tool a client's grant does not reach
    (`guides/kernel-runsheet.md` Stage 4, step 5).

    **A display is the exception.** It is a `service` principal whose scopes
    derive from the app's own roles, as for people, that an admin grants it per
    app on the kernel's Authorization page, inline and audited, never from a committed
    list; a new scope still reaches it only through a role granted. No code
    change enrolls or grants one. Its token carries only read scopes: a scope
    is a read scope when every capability requiring it, in the app's published
    registry, declares read side effects alone. A display never writes. The
    core sets no data-class ceiling; the app's threat model and the admin
    decide what a display may show. Wherever a read is audited, the row names
    the display. Suspend, resume and revoke are audited operator capabilities:
    the effects above, and resume restores minting.
12. `IDN-12` · **The kernel answers a service a subject's address and its
    roles on the service's own app, and nothing else.** Its `read_user_addresses` capability answers only a
    service principal holding `kernel:user_address.read`, granted through
    that principal's committed list (`IDN-11`, `JWT-15`) and never to a
    person or an agent client. One call names at most 100 kernel subjects
    and returns the email address the identity provider asserted at each
    person's latest sign-in: no name, role or other claim. A subject with no
    address, or no role on the caller's bound app, is absent from the answer;
    a call over 100 is refused `422` (`invalid_input`). It serves two uses,
    and an app never logs or audits an address it answered:
    - **12a.** **A send.** The caller holds the address only for the send it
      resolved it for, and never stores it (`NTF-01a`).
    - **12b.** **Binding a delegated caller's person.** A delegated token
      carries no `email` (`JWT-04`), so for the person it acts for (`act.sub`)
      the app's own service principal looks the address up, and binds that
      subject to the app's record of the person by the rule its browser
      sign-in binds by, from a user token's `email`. The address is stored
      only where that sign-in stores it. A subject the app already binds is
      never looked up again. A lookup that fails or answers no address logs
      its reason alone and the call goes on unbound. `bindPerson`
      (`@yourfriendaaron/capability`) runs this for both paths.
    - **12c.** **A role read.** Work an app runs without the person's token
      (a job, a webhook, a recipient list) reads who holds which of its roles
      through `read_app_roles`, under its own scope `kernel:app_role.read`,
      granted the same way and to no person or agent client. For at most
      100 subjects it answers each one's current role names on the caller's
      bound app, the names a token for that app carries in `roles`, read from
      the grants at the call, so a grant, revoke or removal shows in the next
      answer with no sign-in. A subject with no role there is absent; nothing
      else is answered: no address, name, invite, sign-in or role on another
      app. The app replaces its record of an answered subject's roles and
      empties an absent one's. Holding one scope never reaches the other read.

    The kernel audits each call with its count of subjects,
    never an address or role (`AUD-04`, `AUD-09`). `guides/kernel-runsheet.md`
    "Stage 7: Address lookup" builds both.
13. `IDN-13` · **A cloud agent is a kernel principal of its own kind**
    (`JWT-04`). It runs one pinned agent definition version, registered at
    deploy in the kernel's agent registry by content hash; its grant is
    that definition's committed list (`IDN-11`). It has a required sponsor,
    whose sponsorship grants no authority, and an optional maintainer. Its
    lifecycle is draft, active or retired; a separate pause flag, set by the
    sponsor, maintainer or a kernel admin, stops its next act (`CAP-30`).
    When its sponsor leaves it pauses until a sponsor a kernel admin
    nominates accepts; a pause it already carried stands after that.
    `create_cloud_agent` and `activate_cloud_agent` take a batch of at most
    100 (`CAP-25`), all or nothing, returning each new secret once, in
    order. `pause_cloud_agent` by `definition_name` pauses that
    definition's active agents, any version, reporting each; a kernel admin
    calls it, or a sponsor or maintainer of all of them. It pauses no later
    agent, and nothing resumes by definition.

    **13a.** **A step-up is a fresh sign-in for one act:** OIDC
    `max_age=0` with `acr_values` for phishing-resistant MFA. The kernel
    refuses an `auth_time` before the step-up began (less clock skew), an
    absent or unaccepted `acr`, or a wrong `nonce`.
14. `IDN-14` · **A cloud agent acts only under an authority envelope**, a
    kernel record of the agent, mode (`AUTHZ-15`), request or mandate,
    tenant, capabilities in cross-app form, read set (`CAP-30e`) and expiry,
    named by the token's `envelope_id`. Its `authority_id` (request id,
    mandate id, or the agent's own subject), `accountable_sub` and
    `accountable_roles` repeat `request_id`, `requester_sub` and
    `requester_roles`, and readers prefer them.
    - **14a.** **It travels with every call and only narrows:** both
      exchange branches, nested calls (admitted again), enqueue (the payload
      keeps it beside the `act` chain, `IDN-07`), recovery, and human
      takeover, which revokes it. Without an active one, an agent call
      reaches no capability.
    - **14b.** **An on-request act exchanges through the stored-consent
      branch founded on the request record:** `sub` the cloud agent,
      `act.sub` the requester, the accountable person. The envelope expires
      at the request's end date.
    - **14c.** **A mandated act exchanges founded on the mandate record**
      (`IDN-15`): `sub` the cloud agent, `act.sub` the grantor, the
      accountable person. `open_mandated_envelope` opens it for one covered
      agent and task on an app's request, expiring at `not_after`;
      introspection returns each covered entry's bounds, targets and slots.
    - **14d.** **An own-account act exchanges on the agent alone,** with no
      `act`; the sponsor is the accountable person. Its envelope
      (`open_own_account_envelope`) expires at the definition's wall-clock
      limit.
    - **14e.** **A worker task's envelope is a subset of its
      orchestrator's.** `start_worker_task` starts one as a Temporal child
      workflow ending with its orchestrator; depth 1, fan-out at most 10.
      `open_worker_envelope` sets `parent_envelope_id`, keeps mode and
      authority, and narrows capabilities, read set, bounds and remaining
      ledger allowance (`CAP-18b`), expiring no later; revoking the
      orchestrator's envelope revokes it.
15. `IDN-15` · **A mandate is a signed, immutable, expiring kernel record
    of standing authority** (`kernel.mandate`: draft, active, revoked,
    replaced or expired). It covers one cloud agent or a fleet, whose
    agents share its buckets (`CAP-18b`).
    - **15a.** **Signed only by its grantor, on the kernel's page.** An app
      acting for the grantor, or the grantor, posts a draft
      (`draft_mandate`) that validates against `MandateGrant`
      (`guides/kernel-runsheet.md` "Stage 8: Mandates"). The grantor signs
      at `/mandates/:id/sign` behind sign-in and a step-up (`IDN-13a`), on
      a single-use 24-hour challenge bound to the SHA-256 of the grant's
      RFC 8785 (JCS) bytes; an unsigned draft lapses with it. The kernel
      refuses a grantor whose grant misses an entry (`forbidden`), a
      recurring bound lacking a per-act or a cumulative cap, or a missing
      `not_before` or `not_after` (`invalid_input`), and snapshots the
      roles the grant relies on as `required_roles`. Outside
      `not_before`–`not_after`, no standing: `503`.
    - **15b.** **Revoked or replaced, never edited.** The grantor, a
      covered agent's sponsor or a kernel admin revokes, with no step-up.
      A replacement is a new signed mandate naming its predecessor; it
      shares its `chain_id`, so it inherits reservations, usage and
      liabilities.
    - **15c.** **Reviewed.** Past `mandate_review_days` (default 90), the
      kernel tick (`ARCH-22`) puts a `mandate_review` item in the grantor's
      inbox each cadence; `complete_mandate_review`
      answers it. Unanswered for 14 days, it posts to the grantor and the
      sponsor and stages `kernel.mandate_review_overdue` for each, changing
      no authority.
    - **15d.** **Out of agents' reach.** A capability that drafts, signs,
      widens, extends or replaces a mandate or a grant declares
      `agent_reachable: false`; conformance refuses an agent-reachable one.
