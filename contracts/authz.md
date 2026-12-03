# Authorization contract

> Tier 1 contract · Status: stable
> Governs: an authorization check, scope, grant, within-app visibility, or
> 404-over-403
> Paths: `**/src/authz/**`

Rationale: `guides/security.md` "Rationale: authz.md".

## Hard rules

1. `AUTHZ-01` · **One `AuthzContext` shape** ("The shape"), built per request
   by the verifier, never cast.

   **1a.** No parallel context objects.
2. `AUTHZ-02` · **The order is fixed:** scope → resource visibility →
   resource-specific rules → result filtering ("The procedure"). Never
   reorder it.
3. `AUTHZ-03` · **Grants are per (user × app) and live in the kernel; the
   pipeline gates on `scopes` alone.** The kernel resolves roles into `scopes`
   at mint time. An app authorizes by string membership in `scopes` and reads
   nothing else; `roles` is never an authorization input (`JWT-04`). No
   request-time call to the kernel. A service principal is no exception: it
   does only what its scopes permit (`IDN-11`).
4. `AUTHZ-04` · **404 over 403 for visibility denials.** A caller who may not
   know a resource exists gets `404 not_found`. `403 forbidden` is for scope
   failures. Two exceptions: read-allowed but write-denied returns `403`
   (`denied_reason` `missing_scope`), and an administrator-only explain mode,
   off by default.
5. `AUTHZ-05` · **Every capability declares its `required_scope` in its
   descriptor.** Search declares its resource types' read scopes (`CAP-07`).
   The agent catalog and the kernel console's permission grid are generated
   from them.
6. `AUTHZ-06` · **Filter list results to the principal before returning.** An
   out-of-scope resource must not show, not in `total_items` and not as a
   short page.
7. `AUTHZ-07` · **Audit every authorization outcome**, allowed and denied. A
   denial carries a `denied_reason` from `AUD-08`.
8. `AUTHZ-08` · **Every cached authorization fact has an enforced staleness
   bound.**
   - **May cache:** the kernel JWKS (`JWT-06` step 2); the `AuthzContext` for
     the request; directory lookups (TTL ≤ 60 s).
   - **Session-borne claims** persist across requests only until the `exp` of
     the access token they came from. Re-resolution and its failures:
     `IDN-09`.
   - **A kernel access token** an app holds to call the kernel or another app
     stays in process memory until shortly before its `exp`, keyed to the
     session or the scope set it was minted for, re-verified on each use,
     never persisted, and refreshed single-flight per key, because a second
     concurrent redemption of one refresh token revokes its family (`JWT-16`).
   - **Never cache:** a decision across requests; claims with no refresh
     path; a kernel access token held longer or outside process memory.
   - **The freeze is cached under its own bound:** TTL ≤ 5 s, staleness ≤ 60 s,
     in the shared runtime (`capability.md` "The pipeline" step 3). Past the
     staleness bound the pipeline refuses with `503` (`freeze_unreadable`) a capability whose `data_class`
     is `restricted` or whose `side_effects` include `destructive`; every
     other capability gets the stale answer.
   - **Degraded claims.** While claims stand after a failed re-resolution
     (`IDN-09`), the context's `claims` is `degraded`. The pipeline refuses a
     `destructive` capability on a degraded context with `503`
     (`claims_degraded`); reads and other writes proceed. The verifier takes
     `claims` from the session layer that attempted the refresh; nothing
     defaults it, and any value but `fresh` counts as degraded.
10. `AUTHZ-10` · **Within-app visibility is relationship-based, declared on
    the descriptor, and enforced by the pipeline.** Under the reference threat
    model (`guides/security.md` "Threat model: write yours first") no
    capability declares it. An app that needs it activates it per resource
    type, in this shape only:

    ```ts
    visibility: { resource: "deal_room", relation: ["owner", "member"], id: "deal_room_id" }
    visibility: { resource: "deal_room", relation: ["owner", "member"], list: true }
    visibility: { owner: "owner_sub" }
    visibility: { owner: "owner_sub", list: true }
    ```

    A principal sees a resource when a relationship row of a named relation
    links the effective principal (`acting_for.sub`) to it. The owner form is
    owner-private data, the relation the row's own column stores: a row of the
    capability's `resource_type` is seen by the principal whose `sub` its
    `owner` column holds, and by no one else. Never an attribute
    rule, a resource attribute whose only consumer is an access rule, a policy
    file, or a visibility decision in a handler or a token claim.
11. `AUTHZ-11` · **Relationship rows are domain data in the app's own
    database** (`owner_id`, a membership table). `src/authz/visibility.ts`
    registers each visibility-bearing type and the table and columns resolving
    each relation; the owner form's column is its own resolver. A generic
    `relationships` table only for a relation the
    domain stores nowhere else. A relationship changes in the transaction of
    the domain change that creates it. Never in a token claim, the kernel, or a
    call outside the app's database.
13. `AUTHZ-13` · **Bypass is one dedicated scope.** `<app>:visibility.bypass`
    sees every visibility-bearing resource in the app. It is its own scope
    (`JWT-14`, `JWT-15`), never folded into a read or write scope, and each use
    audits like any read. A service principal with no `act` chain sees nothing
    visibility-bearing unless a person granted it this scope.
14. `AUTHZ-14` · **An app role exists only from an administrator's action.**
    An administrator grants it through the kernel's grant capability, or by an
    invite redeemed at the invitee's first sign-in and recorded with that
    administrator as its granter. A sign-in creates an identity and grants
    nothing, so a revocation holds. The one exception is an automatic grant of
    a non-administering role, once per person, to people from named email
    domains at their first sign-in after it is declared, declared per role
    ("Automatic grants: the declaration") and named in the
    app's security addendum (`guides/security.md` "Per-app addenda"). Its
    `decided_in` names a recorded decision to grant that role to those
    domains; a decision about who may sign in (an identity-provider or
    email-domain allowlist) is authentication and is never one.
15. `AUTHZ-15` · **An agent task has one authority mode for its life**, in
    its envelope (`IDN-14`); relationship rows stay in the app, evaluated
    for `acting_for` (`AUTHZ-11`).
    - **15a.** **On request:** acts are the cloud agent's grant intersected
      with the requester's (`JWT-17`); reads, the requester's visibility
      intersected with the declared read set (`CAP-30e`), else `404`.
    - **15b.** **Mandated:** acts are the mandate's covered capabilities
      intersected with the definition's grant; reads, the grantor's
      visibility intersected with the mandate's read set. An act inside the
      mandate's bounds needs no confirmation; one outside is staged for the
      grantor when its capability declares confirmation, else
      `403 out_of_scope` (`CAP-31`).
    - **15c.** **Own account:** only records whose owner relation
      (`CAP-19`) names the cloud agent, through the definition's
      `own_account_capabilities` (a subset of `offered_capabilities`);
      never its definition, confirmation policy, grants or mandates. It
      dispatches nothing outward (`SEC-21f`).

## The shape

```json
{
  "principal":  { "sub": "usr_01H…", "type": "user", "email": "alice@acme.com" },
  "acting_for": { "sub": "usr_01H…", "type": "user" },
  "roles":      ["crm.user"],
  "scopes":     ["crm:read", "crm:write"],
  "claims":     "fresh",
  "token":      { "jti": "tok_01H…", "iss": "https://os.acme.com",
                  "aud": "https://crm.acme.com", "exp": 1746632400 }
}
```

- `principal`: the **acting** principal (`sub`). Audit records it.
- `acting_for`: the **effective** principal (`act.sub` under delegation,
  otherwise the same). Authorization applies to it.
- `scopes` and `roles`: `AUTHZ-03`.
- `claims`: `fresh` or `degraded` (`AUTHZ-08`). Required, no default.
- The raw token is discarded after verification.

## The procedure

The pipeline runs these in order; the first denial aborts.

1. **Scope.** `required_scope` must be in `scopes` (search and `list_changes`: `CAP-07`). Denied → `403`,
   `missing_scope`.
2. **Resource visibility**, only where the capability declares it. Single
   resource: a parameterized relationship lookup on the named input field for
   `acting_for.sub`, before input validation (a malformed id is absent like a
   foreign one). Denied → `404`, `out_of_scope`. The owner form's single
   record: its `owner` column against `acting_for.sub` once the handler
   returns, before commit; a miss rolls back, `404`, `out_of_scope`. List:
   a predicate on the context for step 4. A bypass holder (`AUTHZ-13`) passes, and the
   pipeline sets the bypass flag the database policy reads (`DATA-21`).
3. **Resource-specific rules.** Business rules in the handler, thrown as typed
   domain errors. Denied → `403`, or `409` for a state mismatch.
4. **Result filtering.** Inside the query, never after: the repository applies
   `ctx.visible(resource)`, and row-level security applies whether or not it
   did (`AUTHZ-06`).

## Resource visibility: the declaration

`resource` is a type registered under `AUTHZ-11`; any one `relation` is
enough; `id` names the input field carrying the id; `list: true` is the list
form. `owner` names the column holding the owner's `sub` on the rows of
`resource_type`, and the single owner form's output carries it.
`none: true, reason` opts out a capability that touches a
visibility-bearing type yet is visible to every signed-in user. The field is
part of the descriptor (`CAP-19`) and the registry snapshot. Activation order
and generated tests: `guides/security.md` "Authorization".

## Automatic grants: the declaration

An automatic grant (`AUTHZ-14`) is declared beside the role definitions, in the
`automaticGrants` list of the kernel's identity configuration
(`guides/kernel-runsheet.md` "Stage 3"), one entry per role. An app is
grant-only until the director names a grant: the example below is
documentation, not a default, and nothing the core ships declares one.

```json
{
  "app": "crm",
  "role": "crm.user",
  "on": "first_sign_in",
  "email_domains": ["acme.com"],
  "reason": "Every Acme employee works the pipeline from their first day.",
  "decided_in": "docs/adr/0007-crm-access-for-every-employee.md"
}
```

- `role` is one of `app`'s roles and never an administering one: no
  `<app>.admin`, and nothing on the kernel.
- `on` is `first_sign_in`: the kernel grants the role once per person, at
  their first sign-in after the declaration exists, to a subject whose
  verified email is at a named domain.
- `email_domains` are exact lowercase domains compared with the verified
  email's domain, the part after its last `@`. No wildcard; a subdomain is
  named on its own.
- `reason` says why the domain is the role's audience; the access review
  (`guides/security.md` "Access review") reads it.
- `decided_in` is required: the path or spec section of the decision to
  grant this role to these domains, never of a sign-in restriction.
- The grant records `automatic:<role>` as its granter, writes one
  `kernel.automatic_grant` audit row naming the declaration's `decided_in`
  and `reason` and no administrator, and shows as Automatic on the
  Authorization page.
- A declaration is spent for a person the first time it applies to them,
  whether it granted the role or they already held a role on the app. An
  administrator's revoke or Remove all access never unspends it, so a
  removal holds.
- The app's security addendum names each grant under "Automatic grants",
  and `checkAutomaticGrantAddenda` holds the two to each other.

The kernel parses every declaration with `AutomaticGrantSchema`
(`@yourfriendaaron/capability/automatic-grant`, re-exported by
`@yourfriendaaron/conformance`) when its configuration loads and again in the
reconcile, and refuses a malformed one, an administering role, or a role its
app does not define.

## Not adopted

Attribute-based rules, a policy language, and a central relationship service
on the request path. Each reopens only on its condition in
`guides/security.md` "Rationale: authz.md".
