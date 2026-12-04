# Capability contract

> Tier 1 contract · Status: stable
> Governs: adding or changing a capability, domain operation, endpoint, tool,
> job, CLI action, rate limit, or the registry
> Paths: `**/src/capabilities/**`

Rationale: `guides/architecture.md` "The capability contract: rationale".

A typical descriptor, which `define()` accepts as written
(`packages/capability/src/example.ts`, tested by `test/example.test.ts`):

```ts
export const approveInvoice = define({
  name: "approve_invoice",
  title: "Approve an invoice",
  summary: "Approve one invoice for payment.",
  required_scope: SCOPES.BILLING_INVOICE_APPROVE,
  side_effects: ["write"],
  data_class: "confidential",
  resource_type: RESOURCE_TYPES.invoice,
  resource_id_path: "invoice_id",
  concurrency: { expected_version: "expected_updated_at" },
  rest: { method: "POST", path: "/v1/invoices/{invoice_id}/approval" },
  input: z.strictObject({ invoice_id: Ulid, expected_updated_at: z.string().max(40) }),
  output: z.object({ invoice: InvoiceSchema }),
  handler: async (input, ctx) => ({ invoice: await invoices.approve(input, ctx.acting_for.sub) }),
});
```

`define()` fills the rest ("The descriptor"). A copy-ready app file with a create and an
external-text read is `templates/capability-example.ts`.

## Hard rules

1. `CAP-01` · **Every operation that reads or writes domain data is a
   capability.** No exception for "small", "internal", "admin" or "temporary".
   If a surface can trigger it, it is declared.
2. `CAP-02` · **Surfaces never reach past the capability layer.** A route
   handler, tool dispatcher, job or UI server holds no business logic,
   authorization decision or validation of its own: it never imports a
   repository, queries the database or calls a domain function; it calls
   `invoke(capability, input, ctx, meta)`.

   **Between domains in one app, the same path.** A handler calls
   `ctx.invoke(capability, input)`, which runs the complete pipeline again with
   the verified principal, correlation id and originating surface: the callee
   applies its own scope, opens its own domain-bound handle and writes its own
   audit row, and reads the calling capability as `ctx.invoked_by` (`CAP-28`). No inherited authorization, shared transaction, alternate
   internal context or direct handler call. A composed write that cannot leave
   a named intermediate state fails `CAP-20`'s transaction test.
3. `CAP-03` · **Capabilities never know their transport.** No request or
   response object, header, cookie, status code or framework type in a
   capability signature.
4. `CAP-04` · **One declaration per operation, in
   `src/capabilities/<domain>/<resource>.ts`**, never grouped by surface. The
   domain directory is required in a one-domain app too.
5. `CAP-05` · **The descriptor is complete before the handler is written.**
   `define()` refuses an incomplete or contradictory descriptor at module load.
6. `CAP-06` · **Input and output are Zod schemas, both.** A `void` operation
   declares an empty-object output. Never `z.any()` or `z.unknown()`. A list
   declares `listInput()` and `listOutput(item)`, or another of `API-10`'s
   forms.

   **Every object in an input schema is `z.strictObject()`, at every level**,
   so an unknown key is refused (`API-12`) and the refusal reaches the
   published schema as `additionalProperties: false`. `define()` walks the
   whole input and refuses an open object; `capability-descriptor-complete`
   reports the spelling at the call site. Not `.strict()` on `z.object()`: one
   spelling. **An output object stays `z.object()`**, which strips an
   undeclared column. A map input (`z.record`) is open by design. A rule no
   schema can express is a typed domain error the handler throws, declared in
   `failure_states` (`CAP-21`).
7. `CAP-07` · **`required_scope` is one scope string** from the canonical
   `SCOPES` enum. An operation needing two unrelated scopes is two operations.
   Search has none: any of its resource types' read scopes admits the call
   (`CAP-20`). `list_changes` has none either: any watched type's read scope
   admits it, and it answers only types whose read scope the caller holds
   (`CAP-29`).
   Scopes name capabilities, never privilege tiers (`jwt-claims.md` "Scope
   naming"); there is no role field (`AUTHZ-03`).
8. `CAP-08` · **Every capability declares `side_effects`**: at least one of
   `read`, `write`, `external`, `idempotent`, `destructive`, `inference`,
   `learning`. `write`, `external`, `destructive`, `inference` and `learning`
   are owed also for what the capability invokes or sets in motion, except
   `destructive` reached through `ctx.invoke` (`CAP-02`), passing step 3 on
   its flag, `inference` only for a model call, and `write` where
   `destructive` is declared. `external` is owed beside `read` or `write`;
   `define()` refuses it alone (`MCP-03`).

   **`invokes_destructive: true` is owed by a capability that can cause a
   `destructive` capability to run**: through `ctx.invoke` at any depth, or
   work it sets in motion (a job, a staged effect, a call to the app's own
   surface). The annotations and default rate limit read it as `destructive`,
   `define()` refuses a `GET` binding beside it (`API-06`), and step 3 never
   reads it. The pipeline refuses and logs a `ctx.invoke` of one declaring
   either from one declaring neither (`500`); nothing holds it for work set in
   motion (`packages/conformance/src/source-reach.ts`, "Does not catch").

   On `mcp`, a caller declaring neither `write` nor `destructive` reaches no
   write: the pipeline refuses and logs the `ctx.invoke` (`500`), because the
   host calls it read-only (`MCP-03`).

   The flags drive the annotations (`MCP-03`), default rate limit
   (`CAP-17`), read-only unit (`DATA-05`), surface derivation (`CAP-15`) and
   the classifier's `destructive_flag_dropped`/`destructive_gate_dropped`
   (`CAP-14`). `inference`: the app's own model runs; an embedding call is
   `external`. `learning` sits beside `write`, names its derived type, agents
   or none, and takes its lineage from `ctx.lineage`, never its input
   (`define()` refuses a lineage input field, `DATA-25`). A wrong annotation is a
   security finding. A slow operation is `external`.
   A staged notification or contact message owes `external` (`NTF-02`,
   `CNT-02`).
9. `CAP-09` · **`audit_action` is `<domain>.<verb_noun>`; absent means
   `<resource_type's domain>.<name>`.** The pipeline emits every envelope; the
   handler never calls the audit emitter. The prefix is the domain, not the
   app. `define()` refuses an
   `audit_action` whose domain differs from `resource_type`'s.

   **`audit: "none"` suppresses the success row and nothing else**, for
   the read `AUD-05` names. `define()` refuses it at
   `confidential` or above (`AUD-04`), on any `write` or `destructive`
   capability (`AUD-03`), and beside `audit_state` (`AUD-16`). Denial and error
   rows are always written.
10. `CAP-10` · [advice] **Handlers are pure with respect to authorization.** The handler
    receives an already-authorized context and never re-checks scope, inspects
    a token or decides who the caller is. Resource-specific business rules
    (`authz.md` "The procedure") live in the handler and throw typed domain
    errors.
11. `CAP-11` · **Errors are thrown, never returned.** The pipeline maps the
    error to a `code` (`errors.md`), writes the failure row and shapes the
    response. No app code builds an envelope.

    **11a.** A surface answers a failure only through the library, outside
    a non-capability path's own handler.
12. `CAP-12` · [advice] **Capability names are stable public API.** `<verb>_<noun>`,
    snake_case, no app prefix (surfaces add it). Change one only by
    deprecation (`CAP-24`).
13. `CAP-13` · **Adding a capability adds zero lines to any surface.** Every
    adapter, HTTP included, mounts by walking the registry, and a capability's
    `rest` binding is its one route, declared by a capability offered on `ui`
    even where `rest` is not offered. Nothing that is not a capability is
    exposed, `api.md` "Non-capability paths" aside. Fix the adapter: never
    hand-register a handler or special-case the capability.
    - **13a.** The app's UI adapter serves each `ui` capability at
      its `rest` binding (`API-02`) through `invoke` with surface `ui`
      (`AUD-06b`). A file named as a mount walks the registry and registers
      nothing by hand. A path is a row of the app's table, whatever its auth,
      only when it cannot be a capability.
    - **13b.** A capability that owns a model call may declare
      `preview: "text"`: its `rest` binding then streams the model's text
      through the same pipeline in the event dialect of `API-07`. Preview
      text is not output: it is never stored, audited, logged or acted on.
14. `CAP-14` · **The registry is serialized, with every default resolved, and
    snapshot-tested.** Any change to a name, scope, annotation, default or
    schema moves the committed snapshot. The surface matrix
    (`Registry.surfaceMatrix()`: each capability, each surface, the fact that
    decided it, `CAP-15`) is committed beside it. `classifyRegistryDelta`
    (`@yourfriendaaron/conformance`) names the delta that made a capability more
    permissive, a kind added to `notifies` among them (`NTF-02`); an
    adopting repository wires it to its own snapshot
    (`ADOPTION.md`).

    **The snapshot records the app's compatibility level**, a positive integer
    committed in code. A change to it moves the snapshot; a breaking delta
    (`API-15`) with an unchanged level fails the snapshot check, naming the
    delta (`API-15`).
15. `CAP-15` · **Surfaces follow the declared facts** (the principle is
    `MCP-15`). A capability has one confirmation, `confirmed_by`: `host`
    (the host's per-call tool approval; the app's screens offer it under the
    confirm their design system gives), `app` (a session-attested click on
    an app surface, for an act whose confirmation needs what only the app
    can show: a rendered preview of what is sent, a step-up, a second
    person) or `none`, the default (the call alone completes it). A
    `destructive` capability, or an `external` one reaching people outside
    the company, that a person may ask for in a host declares `host`. A
    handler with two confirmation regimes is two capabilities. Absent `surfaces`
    means the set `deriveSurfaces` gives:

    | `confirmed_by` | `mcp` | `rest` | `ui` | `job`, `cli` |
    | -------------- | ----- | ------ | ---- | ------------ |
    | `none` | offered, unless `inference`, `learning` (`CAP-08`) or `CAP-25` withholds it | when a `rest` binding exists | when `surfaces` names it | offered |
    | `app` | withheld | when a `rest` binding exists | offered | withheld |
    | `host` | offered, unless `CAP-25` withholds it | withheld | withheld | withheld |

    **Omission.** Off a surface the `none` row offers, a capability is one
    of: (a) highly security-sensitive (token issuance, consent, credential
    material, bulk PII export, issuing a presigned link (`SEC-29`), which
    always omits `mcp`, and its inverse, an upload ticket issuer, offered
    nowhere but `mcp` (`MCP-33`)); (b) destructive or hard to reverse (hard
    delete, merge, bulk mutation); (c) withheld by a fact in the table, which
    the surface matrix records (`CAP-14`); (d) no caller on the surface;
    (e) the person's own setting or conversation. Each but (c) is a
    `surfaces` list without the surface and a line in
    `apps/<app>/README.md` naming the capability, `CAP-15` and the letter.
    Any other omission, another app serving no MCP endpoint included, needs
    a departure citing `CAP-15`; the kernel serves none by default.

    **Override.** A list naming `ui` or `rest` under `confirmed_by: "host"`
    says why in `surfaces_reason`, which reaches the snapshot and the matrix.
    A `ui` override under `host` for an act a screen also offers gives
    `surfaces_reason` "the screen's confirm"; it is the expected case, not
    an exception.
    `mcp` is never named where the table withholds it (`MCP-15`). `job` or
    `cli` under `confirmed_by` needs none: an operator's run is not a
    conversation.

    **`define()` refuses** `rest` with no binding; `confirmed_by: "host"`
    beside `inference` or `learning`; facts that leave no surface
    (`confirmed_by: "host"` on `CAP-25`'s unbounded subject); an override
    with no `surfaces_reason`; a `surfaces_reason` that is blank or
    beside no override; `mcp` beside a capability that issues a
    presigned link; and any surface but `mcp` beside one that issues an
    upload ticket.

    **The pipeline refuses** a call that arrives through a surface the
    capability does not offer, as `404 not_found` and before any row. A nested call keeps its
    parent's surface and is admitted with its parent.

    **The classifier** (`CAP-14`) names a restored surface `surface_added`, a
    dropped flag `inference_flag_dropped` or `learning_flag_dropped`, a
    `confirmed_by` that left `app` or `host` `confirmation_changed`, and a
    `surfaces_reason` that appeared or was reworded `surface_override_added`.
16. `CAP-16` · **Every capability declares its `data_class`**, the highest
    class it touches on input or output. The ladder is platform-wide; what sits in each rung is per app
    (`guides/security.md` "Data classification and retention", `DATA-19`).

    | Rung | What it means | What it drives |
    | ---- | ------------- | -------------- |
    | `public` | Already published, or safe to publish | May reach an unauthenticated surface, and may be cached |
    | `internal` | Company-visible, neither personal nor regulated | Logged freely, and safe inside a model prompt within the app boundary |
    | `confidential` | Personal, financial, health, or compliance-relevant | `AUD-04` audits the read; redacted from logs and from diff fields |
    | `restricted` | The most sensitive records the app holds | Everything `confidential` does, plus its own bulk-export scope (`JWT-15`), and never crosses a model prompt boundary unredacted |
17. `CAP-17` · **Every capability has a per-principal rate limit.** Absent
    `rate_limit` means the strictest side-effect class's default:
    `destructive` or `invokes_destructive` (`CAP-08`) 10/minute, `external`
    30/minute, `write` or `idempotent` 120/minute, `read` 600/minute. Declare `{ per_principal: "<rate>" }` only
    to override. The bucket is per capability and keyed on the **acting**
    principal (`AUD-06` `principal`); under delegation, on the pair (acting
    principal, `acting_for`), so a client acting for many people gives each
    person a bucket of their own (`limiterBucket`). Never one shared bucket,
    and never an address on a capability; only a pre-authentication route
    keys on the address: the kernel's `/authorize` before a session
    (`guides/kernel-runsheet.md` "Stage 6: Hardening"), and an app's
    `/webhooks/<provider>`, keyed by source and in total (`CONN-20`). Search's typing-ahead calls take a bucket and a rate of
    their own, 600/minute absent a declared one, and no spend-cap admission:
    they call no embedder (`CAP-20`). The opt-out is `{ none: true, reason, reattest_by }`, with the
    reason in the field so it reaches the snapshot and `reattest_by` a
    `YYYY-MM-DD` date the gate fails on once it passes
    (`checkAttestations`); the classifier ranks it
    `rate_limit_loosened`. The pipeline enforces it at step 3 (`API-17`:
    `429`, `Retry-After`), audited `denied_reason: rate_limited`. A
    notification also meets a per-recipient bucket, at the drain (`NTF-07`).
18. `CAP-18` · **A capability that calls a language model declares a
    `spend_cap`** (`{ currency, per_principal_per_day }`, in integer minor units, `DATA-12`) and the `external`
    flag; `define()` refuses a cap without it. The window is the UTC day. The
    pipeline refuses at step 3 once the window is spent, as `429
    spend_cap_reached` with `Retry-After` at the window's reset (`API-17`);
    the audit row's `denied_reason` is `rate_limited`. Spend is counted from
    the provider's **reported** usage after the call returns, never from an
    estimate: a handler reports through
    `ctx.reportSpend` (drained at step 5), an effect through its effect
    context (drained after step 7b). A reported `amount` is a finite
    non-negative number or a plain non-negative decimal string of at most 40
    characters, handed as reported to the ledger, which counts micro-units
    (`DATA-12`): a string exactly, throwing on one finer than six decimal
    places; a number fixed to nine places, then rounded up. Spend windows are keyed on
    `limiterBucket(ctx)` (`CAP-17`). A
    malformed amount never reaches the ledger: it fails the invocation at
    step 5 and is logged at step 7b. An app also sets one principal-wide
    ceiling (the `principal_spend_cap` port, read on each call), asked at step 3 only of a
    capability that declares a `spend_cap`.

    **18a.** **A cloud agent's model round reserves its declared upper bound,
    then settles to reported spend.** A capability calling a model for a
    cloud agent declares `model_round` (currency, round timeout, maximum
    output tokens, per-token prices). Before the handler the pipeline
    reserves the ceiling, maximum output tokens times output price plus
    input tokens times input price, in the kernel's ledger: atomic across
    the agent-task buckets, once per run (the `CAP-23` key and its claim,
    else a fresh id). After the call it
    settles to reported spend in that currency; a rollback releases it, and
    an unknown outcome is released by recovery an hour past the round's
    deadline. A refusal is `429 spend_cap_reached`, logged
    `agent_model_budget_refused`. `spend_cap` is still asked. A harness
    reserves only for model calls it makes itself.

    **18b.** **The agent ledger books every bucket a reservation touches,
    atomically, idempotent on its business operation** (`CAP-31a`).
    Buckets are of kind cloud agent, mandate (keyed on its `chain_id`),
    grantor, organisation or task (an orchestrator's), over fixed windows:
    UTC day, ISO week, UTC month or the mandate's life. They hold
    micro-units per currency (`DATA-12`) and counts (currency `XXX`). An
    on-request model round books the cloud agent's UTC-day bucket alone. A
    mandated reservation also books its mandate, grantor and organisation
    buckets, an own-account sandbox run the organisation's, and a worker's
    its orchestrator's task bucket. Mandate buckets take its caps and, per
    capability, entry caps and frequency; `per_act` bounds one act. Grantor
    and organisation limits are admin-set `kernel.agent_budget` rows
    (`set_agent_budget`); an unset one refuses, and the task hands off. A sandbox run reserves its declared ceiling (one run,
    plus optional micro-units, `SEC-31`); a mandated act, what its
    `mandate_policy` returns. A rollback releases and a vendor outcome
    settles; an indeterminate one holds (`DATA-14`).

    **18c.** **A money bucket's key carries its direction**, `out`, `in` or
    `refund` (`CAP-34`). `out` reserves amount plus fee ceiling,
    `fixed_minor + ceil(amount_minor * basis_points / 10000)`; a settle
    above it is recorded, logged `money_fee_over_ceiling`, and the bucket
    refuses reserves until under cap. `in` reserves the amount and a count;
    `refund`, at most the remainder (`CAP-34d`). A mitigation refund
    waives only `not_after`.

    **18d.** **An app's reported spend reaches the kernel's spend record
    through the runtime's drain, with no per-app wiring.** Every spend the
    app's ledger books, through the pipeline or a direct `record`, carries
    its owner (the verified effective user, else none) and workload (`chat`
    for a person's own call on an interactive surface, else `background`).
    The audit drain reports each moved day total to `report_budget_spend`
    as cumulative minor units, per owner and workload, the rest
    `unallocated`; a failed report is resent on the next run and never
    fails the drain. The kernel commits the scope each report needs to
    every app's service principal, so no app lists it. An app the kernel enrolls in the spend policy reads
    its snapshot on that run, enforces it at step 3 as each owner's
    workload cap, and confirms the revision it stores.
19. `CAP-19` · **A capability that touches a visibility-bearing resource
    declares `visibility`** (`AUTHZ-10` to `AUTHZ-13`). Two relation forms,
    the owner form and an opt-out:

    ```ts
    visibility: { resource: "deal_room", relation: ["owner", "member"], id: "deal_room_id" },
    visibility: { resource: "deal_room", relation: ["owner", "member"], list: true },
    visibility: { owner: "owner_sub" }, // or { owner: "owner_sub", list: true }
    visibility: { none: true, reason: "the room index is visible to every signed-in user", reattest_by: "2027-03-01" },
    ```

    The pipeline resolves the single-resource form at step 2 and denies with
    `404`, as it does another principal's returned owner-form record; a
    list form reaches the repository as `ctx.visible(resource)`, applied
    inside the query. Only an app that activated visibility for that
    resource type declares it (`SEC-11`). The classifier names `visibility_widened` and
    `visibility_dropped`.
20. `CAP-20` · **One capability is one domain intent**: an operation somebody
    outside the app invokes on purpose (`close_round`, `approve_invoice`), never
    a repository method, a UI gesture or a generic record write
    (`update_record`, `query_database`, `set_invoice_status`). Split when any
    one of these fails:

    1. **One authorization.** A caller who may do one part and not another
       means two capabilities (`CAP-07`).
    2. **One transaction.** Writes that cannot commit in one local
       transaction are more than one operation.
    3. **One idempotency identity.** A retry no single key would recognize is
       a retry of more than one operation (`API-13`).
    4. **One audit line.** One `audit_action` and one `resource` (`AUD-06`).
    5. **One policy.** `data_class`, `side_effects`, `rate_limit`, `spend_cap`
       and `visibility` are one value each.

    **Search is the one capability that spans resource types**, and an app
    defines at most one. Each search entry is admitted at query time by its
    own resource type's read scope and visibility, so tests 1 and 5 hold per
    entry, and its typing-ahead mode has a `rate_limit` of its own (`CAP-17`).
21. `CAP-21` · **Failures a caller has to interpret are declared, and a
    `destructive` capability declares its `reversal`.** `failure_states` lists
    `{ code, status, when }` beyond the platform's own; absent means none. An
    app-specific code is `<app>.<code>` with its status (`ERR-03`). `define()`
    refuses a standard code with the wrong status, a non-standard code not
    shaped `<app>.<code>`, a duplicate, and an entry with no `when`. The codes
    are appended to the MCP tool description, with the `409` deduplication
    adds to a keyed capability (`CAP-23`).

    `reversal` names the capability that undoes this one, or opts out with
    `{ none: true, reason }`. `define()` requires it on `destructive` and
    refuses a self reference; `Registry.assertReferencesResolve()`, called once
    every capability is registered, refuses a name nothing declares.
22. `CAP-22` · **A capability that can overwrite an existing record declares
    how it detects a lost update.** `concurrency: { expected_version }` names
    the input field carrying the version the caller last saw (`DATA-08`'s
    `updated_at`, or a counter); the handler's write checks and increments it
    in one statement and a mismatch is `409 conflict`. The opt-out is
    `{ none: true, reason }`. Required on `destructive`, and on a `write` that
    declares `resource_id_path`. A create (a non-destructive write with no
    `resource_id_path`) gets the opt-out filled in.
23. `CAP-23` · **`idempotency: "key"` deduplicates a repeat that carries the
    caller's key.** Every surface carries the key: REST `Idempotency-Key`,
    MCP `params._meta.idempotency_key`, CLI `--idempotency-key`, job
    `idempotency_key`. Absent `idempotency` means no deduplication; the stage
    is `API-13`. Declare it on a write where a duplicate does harm. The
    handler reads the key step 4a claimed as `ctx.idempotency_key` (`DATA-14`); it is
    absent when none was claimed. A keyed capability the handler invokes
    through `ctx.invoke` claims its own key, derived from the key the caller
    holds and the nested call's intent hash (`nested:` and the SHA-256 hex of
    both): one request may call a capability several times with different
    input, each runs once, and a repeat of the same call, or a replay of the
    whole request, resolves to the first result. A chain derives level by
    level, and `ctx.idempotency_key` in a nested handler is the derived key.
    The nested row carries the parent's `correlation_id` and request id, and
    the log event `idempotent_nested_key` names the key it derived from.
24. `CAP-24` · **A capability is `active` or `deprecated`, declared, never
    implied.** A capability `API-15` retires is `lifecycle: "deprecated"` with
    `replaced_by` naming its successor until that rule removes it.
    `define()` refuses `replaced_by` on an active
    capability and a self reference. What ships:

    - The MCP tool description starts `Deprecated: use \`<app>_<replaced_by>\`.`
      when the caller's catalog holds the successor, otherwise `Deprecated.`
      (`MCP-25`).
    - Every response from the REST route of a deprecated capability whose
      successor has a REST binding carries
      `Link: <successor path>; rel="successor-version"`, its path parameters
      filled from the request; the header is omitted when the successor names
      one the route lacks.
    - No `Deprecation` or `Sunset` header: both carry a date, and the
      descriptor has none.

    The snapshot carries the resolved state; the classifier names
    `lifecycle_changed` and `replacement_dropped`.
25. `CAP-25` · **A capability that acts on a collection declares `max_batch`
    and `batch_path`** (the dotted input path to the array). The pipeline
    bounds that array at step 3 with `429` before validation, so the array
    carries no schema maximum of its own and `define()` refuses one.

    **A `restricted` `destructive` capability on `mcp` declares its bound**: a
    `max_batch`, or a `reversal` naming the capability that undoes it.
    `define()` refuses one that names `mcp` with neither. A call that arrived
    through `mcp` reaches none with neither through `ctx.invoke` either: the
    pipeline refuses that nested invocation (`500`), logs it and writes the
    refused capability's own error row. One reached through work a capability
    sets in motion is not held.

    **A `max_batch` is one the pipeline holds.** A `restricted` `destructive`
    capability that takes no collection and acts on the rows the app recorded
    for the request has no array for step 3 to bound, and a limit its handler
    keeps is no `max_batch`. The paragraph above applies to it: on `mcp` it
    names the `reversal`, or takes the recorded rows' ids as its input array
    under `max_batch`.
26. `CAP-26` · **Where the resource id sits in the input is declared**, so
    denial and error rows carry a subject. `resource_id_path` is read from the
    raw input before validation and never throws: a missing or non-string
    value means no id, never a lost row (`AUD-10`). `resource_id` derives a
    create's id from the output and reaches the success row alone.

    **26a.** `define()` refuses a `resource_id_path` that names no input
    field or disagrees with `visibility.id`, and a route with none that ends
    in a path parameter, or writes or calls out under one, unless a `POST`
    declares `resource_id`.
27. `CAP-27` · **`resource_type` is one member of the domain's resource-type
    enum, `<domain>.<resource>`**, minted by `resourceTypes()`. The declared
    type makes an unqualified literal a compile error; `define()` refuses a
    malformed one. A well-shaped name in the wrong domain is not detected.
28. `CAP-28` · **The context names the immediate invoker.** `ctx.invoked_by`
    is one of two shapes: the surface a direct call arrived through, or the
    capability whose handler called `ctx.invoke`.

    ```json
    { "kind": "surface", "surface": "rest" }
    ```

    ```json
    { "kind": "capability", "name": "approve_invoice" }
    ```

    Under nesting it is the capability one step up, never the head of the
    chain. The pipeline sets it: no input, metadata field or surface argument
    reaches it, so a direct call cannot claim a capability, and it is frozen
    and read-only on the context. A capability that honours an input for one
    caller only compares `ctx.invoked_by` and refuses the rest with a named
    code. A capability name is the app's own code speaking, never an
    authorization: the callee still applies its own scope (`CAP-02`). The
    audit row's `surface` stays the originating surface (`AUD-06b`).
    `packages/conformance/test/invoke-provenance.test.ts` holds both shapes
    against `InvokedBySchema` and the runtime's observed values.
29. `CAP-29` · **Every write leaves a change mark, and `list_changes` is the
    change read.** The pipeline inserts the marks inside the capability's
    transaction (`DATA-14`), each naming a type and the writing transaction's
    id: one for its `resource_type`, and one for each further type of its own
    domain it declares in `touches`. A capability without `touches` leaves one
    mark. Never a trigger, `NOTIFY` or a surface (`ARCH-21a`). A
    job writes only through the job surface (`ARCH-23`). Every app registers
    `list_changes` from `@yourfriendaaron/capability`: given a cursor and the
    resource types the page shows, it answers the next cursor and which of
    those types changed, never an id, count or field. A type is watchable when
    the app has a list capability for it, and the app names its watched types
    when it registers `list_changes`, each tied to the list capability for that
    `resource_type`, whose `required_scope` is its read scope (`CAP-07`). A
    type it cannot read is left out, never named. It declares
    `data_class: "internal"` and `audit: "none"` (`AUD-05`), denial and error
    rows still written. The live tier holds it.
30. `CAP-30` · **A cloud agent is checked live at admission and at
    dispatch, and its effects leave by one path.** Each check introspects
    the envelope (`IDN-14`), uncached, and reads the pause flag, the
    mandate's state when mandated, and the accountable person's roles: the
    requester or grantor is demoted when a role in `required_roles` (those
    the request or mandate relied on, snapshotted with its record) is gone.
    Scope checks still never read roles (`AUTHZ-03`).
    - **30a.** **Admission** (step 3): outside the envelope's capabilities,
      or a capability some descriptor names as `on_confirm`, is `403`
      (`out_of_scope`); no or an inactive envelope, a pause, a demotion or
      an unreachable kernel is `503` (`service_unavailable`, audited
      `other`).
    - **30b.** **Dispatch** (step 7b): every agent effect passes the check
      in the core's one dispatch helper before `EffectsPort.send`, which
      only step 7b, the held-effect drain and the contact dispatch drain
      (`CNT-06`) call. A held effect, kernel
      outage included, is recorded `held`; the drain (`ARCH-22`) re-checks
      and sends it on a pass, and after an hour posts it to the handoff
      recipient's inbox (`CAP-30f`). Every recovery drain re-checks. An
      agent-staged notification passes the same check (`NTF-08b`).
    - **30c.** **Staging is for a cloud agent's act, never a host's.** A capability declaring `confirmation` (confirmer
      role, `four_eyes`, `on_confirm`) records the staged act and dispatches
      a `kernel.inbox` effect for it, so the inbox item posts after commit
      through the check (`SEC-30`).
    - **30d.** **The hooks never throw:** a kernel failure becomes `503` or
      a hold; recording a hold or finishing a round logs and returns.
    - **30e.** **An agent definition declares its read set:** resource types
      and data classes, never record lists (`AUTHZ-15`).
    - **30f.** **A handoff reaches the person the task's path names:** on
      request, the requester, demoted or not, else the sponsor once the
      requester is gone; mandated, the grantor, with the same fallback; own
      account and mitigation, the sponsor, else a kernel admin. A held
      effect's lapse follows its task's path.
    - **30g.** **The dispatch check takes an optional `preDispatch` hook**
      (the payee check, `SEC-34a`); a terminal refusal fails the effect for
      good and hands off immediately.
31. `CAP-31` · **Only a mandatable capability runs mandated:** it declares
    `mandate_policy` and `idempotency: "key"`, and `define()` refuses a
    mandated one without both. The policy holds a bounds schema, stored
    with its SHA-256 at registration (`mandate_bounds`) for mandate entries
    to pin; an evaluator `(input, entry, read)` →
    `{ within, reserve: { amounts, count, exposure_micro } }` or
    `{ outside, reason }`, reading authoritative
    state under a version check (`CAP-22`); and `compare(old, new)` →
    `narrower`, `equal`, `wider` or `incomparable`. Exposure is the
    resulting rate times the mandate's remaining days, plus the declared
    overshoot.
    - **31a.** **An act's business operation id** is
      `bop:<task_id>:<step>:<occurrence>`, surviving retries, recovery and
      replacement; a model round's is the `CAP-23` key, else
      `<correlation_id>:<capability>`; a money capability's,
      `bop:<app>:<resource_type>:<record_id>:<direction>` (`CAP-34`), a
      refund's or re-collection's `:<n>` (its nth), or `:mitigation`. Its
      reservation stores the payload hash; the same id with another hash is
      `409 conflict`, never a second act.
    - **31b.** **A replacement keeps a running envelope** only when every
      entry compares `narrower` or `equal`; otherwise the envelope ends
      (`replaced_wider`) and the task hands off (`CAP-30f`).
    - **31c.** **Mitigation.** Each mandated act's reservation records the
      mitigation its mandate grants for it. The app's mitigation
      drain (`ARCH-22`) polls `list_mandates` for expired or revoked
      mandates and paused agents with open mitigations, and runs each
      recorded act under `open_mitigation_envelope`: that entry and target
      only, surviving pause, expiry and the grantor's demotion. It reads the target's version first
      and never overwrites: a mismatch hands off to the sponsor, logged
      `agent_mitigation_handed_off`.
32. `CAP-32` · **One writer per target.** Before an act on a target
    record, an agent task takes a fenced lease in the app's `agent_leases`
    table, released during waits and expiring at the holder's wall-clock
    limit; each acquire, after a wait too, increments the fence. A second
    task's act on a leased target is `409 conflict`, logged
    `agent_lease_refused`, and that task hands off. A capability with no
    `resource_id_path` takes no lease.
34. `CAP-34` · **Money moves only through a capability declaring
    `money_movement`**: direction (`in`, `out`, `refund`), rail and payable
    record (its type and its amount, currency and counterparty paths),
    with `idempotency: "key"`, `concurrency` (`CAP-22`), `confirmation` and
    `mandate_policy`, or conformance refuses it. Any other dispatch to
    `payments` (`CONN-22`) throws at staging, rolling back (`500 internal`,
    `money_effect_undeclared`).
    - **34a.** **No amount or destination from the model or a vendor.** The
      input is ids, `expected_version` and, on `refund` alone, an optional
      positive integer `amount_minor`. The handler reads all three from the
      payable record, version-checked (`409 conflict`): a collection's recorded amount, a payout's
      person-recorded delivery `payable_minor`, a refund's remainder or a
      smaller `amount_minor`.
    - **34b.** **One payable record pays at most once** (`CAP-31a`): unique
      constraints hold one payout and one open or succeeded collection per
      record, and one mitigation refund per payment. A second staging while
      one is open is `409 conflict` (`SEC-21e`).
    - **34c.** **Bounds** are per currency, an unbounded one outside, each
      with a per-act and a cumulative cap (`CAP-18c`).
    - **34d.** **Refundable.** Collected is the vendor-reported succeeded
      gross; a differing amount is recorded, logged
      `payment_amount_mismatch`. The remainder, read under a row lock, is
      collected less non-failed refunds and any disputed amount; a dispute
      refuses refunds and hands off (`payment_disputed`). A vendor refunded
      total above the rows records a `vendor` refund
      (`vendor_refund_unrecorded`).
    - **34e.** **Refunds are reversal and mitigation.** Every `in` names its
      refund as `reversal` (`CAP-21`); every `out` declares
      `reversal: { none: true, reason }`. A collection's refund granted as
      mitigation (`CAP-31c`) runs on expiry or revocation; a pause hands off.
      It cancels the record's open payment links, then refunds the whole
      remainder only for an undelivered purchase (no delivery record, no
      payout row), checked under the payment's row lock and version in the
      refund's transaction; else it hands off
      (`refund_mitigation_handed_off`).
35. `CAP-35` · **An awaited effect's result reaches its caller only after
    commit.** A capability that returns what a vendor answered declares
    `respond` with `effect_results`, a schema per provider it reads. The
    descriptor writes, and its handler stages at most one effect per listed
    provider: a second staging throws and rolls back (`500 internal`). A
    staging onto an intent row another capability or principal staged is
    `409 conflict` and rolls back, even when the handler catches it. No
    vendor call runs in the unit. The sender gets the effect's
    `idempotency_key` to send under and, in its context, the acting
    principal's `sub`, type and the token's `email` claim where it carries
    one; the intent row keeps the `sub` and type, never an email or a token,
    for a drain's send. Step 7c parses each sent effect's result against its
    provider's schema. It then runs `respond(output, results)`, which is
    synchronous and gets no context: `output` is step 6's validated return,
    and `results[provider]` is `{ result, payload }`, the parsed result and
    the effect's staged payload, raw. The results are vendor text: `respond`
    wraps every string of them it returns as `effect_result` external text
    with its provider (`wrapExternal`, `SEC-08a`). Step 7c parses its return
    against the output schema. A held effect's provider is absent from
    `results` (`CAP-30b`).
    - **35a.** **After a send, no `500`.** A result that fails its schema, a
      `respond` that throws and an answer that fails the output schema are
      each `504 indeterminate` under the first sent effect's provider and
      key (`ERR-03a`), logged `effect_response_failed` with the reason and
      never the result, with an `indeterminate` row of its own. With no
      effect sent, the failure is step 6's `500`.
    - **35b.** **A same-key replay never sends.** The stored response is
      the handler's output with each staged effect's provider, target and
      key, never a result (`DATA-14`). A replay reads each intent row
      through `EffectsPort.read`. When every row is `sent` or `held`, it
      answers through step 7c from the recorded results and staged
      payloads. A `failed` row answers its recorded refusal (`35c`), else
      `502 bad_gateway_upstream`. A row with no recorded outcome
      (undispatched, its record failed, `indeterminate`, unreadable), or
      one another capability or principal staged, answers `504
      indeterminate`. Each of these is logged
      `idempotent_replay_effect_unsent`. `createInvoker` refuses at boot a
      keyed capability declaring `respond` when `read` is not wired.
    - **35c.** **A declared refusal answers as declared.** A send that
      throws a `DomainError` whose code the capability declares in
      `failure_states` with the same `400`, `404`, `409` or `422` status
      took no effect: the intent is recorded `failed` with the code and
      detail, and the caller gets that refusal, on the first call and on a
      same-key replay. Any other failed send is `502
      bad_gateway_upstream`. The handler's committed writes stay.
    - **35d.** **An unknown outcome is asked, not guessed.** Where the
      provider implements `reconcile`, step 7b keeps an `indeterminate`
      intent (`EffectsPort.keep`) and the reconciliation drain asks the
      provider about it each retry within its window (`CONN-19`). Once it
      records `sent` with the result, a same-key replay answers through
      step 7c; until then the replay is `504 indeterminate`.

## The descriptor

`packages/capability/src/descriptor.ts` is the field set; this table is a
hand-kept copy, so change both together.

| Field | Default when absent | Rules |
| ----- | ------------------- | ----- |
| `name` | required | `CAP-12` |
| `title` | required | `CAP-05` |
| `summary` | required; the MCP tool description and CLI help line | `CAP-05` |
| `required_scope` | required, but for search and `list_changes` | `AUTHZ-05`, `CAP-07` |
| `side_effects` | required | `CAP-08`, `CAP-15` |
| `invokes_destructive` | it invokes no `destructive` capability, at any depth | `CAP-08`, `CAP-17`, `MCP-03` |
| `data_class` | required | `CAP-16` |
| `resource_type` | required | `CAP-27`, `AUD-06` |
| `touches` | its write marks `resource_type` alone; on a write, further types of its own domain | `CAP-29`, `DATA-01` |
| `input`, `output` | required | `CAP-06` |
| `handler` | required; withheld by `define()` | `CAP-02`, `CAP-10` |
| `audit_action` | `<resource_type's domain>.<name>` | `CAP-09` |
| `audit` | a success row is written | `CAP-09` |
| `audit_state` | no state digest | `AUD-16` |
| `confirmed_by` | `none`: the call alone completes the action | `CAP-15`, `MCP-15` |
| `surfaces` | the set the declared facts derive | `CAP-15`, `CAP-25` |
| `surfaces_reason` | none; required beside an override, refused anywhere else | `CAP-15` |
| `rest` | no route on `rest` or `ui`; `success` is `201` for a `POST` that creates (`CAP-22`), `200` otherwise | `CAP-13`, `API-07` |
| `rate_limit` | the strictest side-effect class's limit; 30/minute where it issues an upload link or an upload ticket | `CAP-17` |
| `file_kind` | touches no stored file; its `data_class` is at least the kind's | `DATA-23`, `SEC-23`, `CAP-16` |
| `presigned_link` | issues no link; `upload` or `download`, beside `file_kind`, never on `mcp` | `SEC-29`, `CAP-15` |
| `file_intake` | issues no upload ticket; `upload_ticket`, beside `file_kind`, on `mcp` alone; `defineFileIntake` sets it | `SEC-29a`, `MCP-33`, `CAP-15` |
| `spend_cap` | none; required to call a model | `CAP-18` |
| `model_round` | none; required for a model call by a cloud agent | `CAP-18` |
| `confirmation` | stages nothing for a cloud agent's confirmation | `CAP-30`, `SEC-30` |
| `mandate_policy` | never runs mandated | `CAP-31` |
| `money_movement` | moves no money; direction, rail, payable record | `CAP-34`, `CONN-22` |
| `sandbox_run` | runs no code a cloud agent wrote | `SEC-31` |
| `agent_reachable` | `true`; `false` on a mandate or grant writer | `IDN-15d` |
| `preview` | no stream; `"text"` for a model call's text | `CAP-13` |
| `continuation` | not a continuation list; `{ reason }` from the closed set | `API-10` |
| `notifies` | stages no notification | `NTF-02` |
| `contact_kinds` | stages no contact message | `CNT-02` |
| `visibility` | every signed-in user sees the resource | `CAP-19` |
| `failure_states` | none beyond the platform's own | `CAP-21` |
| `reversal` | none; required on `destructive` | `CAP-21` |
| `concurrency` | the create opt-out; required on `destructive` and on a `write` with `resource_id_path` | `CAP-22` |
| `idempotency` | no deduplication; `"key"` is the one value | `CAP-23`, `API-13` |
| `respond`, `effect_results` | answers with the handler's output alone; declared together, on a write | `CAP-35`, `DATA-14` |
| `lifecycle`, `replaced_by` | `active`, no successor | `CAP-24` |
| `max_batch`, `batch_path` | unbounded; declared together | `CAP-25` |
| `resource_id_path`, `resource_id` | no subject on the row | `CAP-26`, `AUD-06` |

## The pipeline

Every invocation, from every surface, runs these steps in this order. Surfaces
may not reorder or skip them. Steps are cited by label.

1. **Authenticate.** Build the `AuthzContext` (`authz.md`) from a token that
   passes `JWT-06`; a retained context is re-checked for expiry here. Failure → `401 invalid_token`.
2. **Authorize.** `required_scope` ∈ `ctx.scopes` (search and `list_changes`: `CAP-07`), then the single-resource
   visibility check where declared (`CAP-19`). Failure → `403 forbidden` for
   scope, `404 not_found` for visibility, plus a `denied` row.
3. **Admit.** Before any work: is the capability frozen
   (`guides/kernel-runsheet.md` "Stage 5: Operator console")? → `423 locked`,
   audited `denied_reason: frozen`. Is the caller inside its rate limit
   (`CAP-17`), does the window have spend left for this capability and this
   principal (`CAP-18`), is the batch inside `max_batch` (`CAP-25`)? →
   `429 rate_limited` (`API-17`), or `429 spend_cap_reached` for a spent
   window, all audited `denied_reason: rate_limited`; the batch `429` says to
   split the batch. The freeze is read at invocation through one port,
   never carried in a token, and its cache bound is `AUTHZ-08`'s carve-out.
   Above that bound a `restricted` or `destructive` capability is refused, and
   on claims that could not be re-resolved a `destructive` one is; both refuse
   with `503`, not audited as `frozen`, and every other capability runs.
   A cloud agent is checked live here (`CAP-30a`).
4. **Validate input.** Parse against the input schema. Failure → `422
   invalid_input` with every issue in `errors[]` (`ERR-04`).
4a. **Deduplicate.** `API-13`. A nested call's key is `CAP-23`'s; step 6
   re-validates a replayed response, and a capability declaring `respond`
   answers it from its intent rows (`CAP-35b`). Then a cloud agent's model
   round is reserved (`CAP-18a`).
5. **Execute.** Open one unit of work bound to this capability's domain role,
   read-only where no write is declared (`DATA-05`), set its transaction-local
   identity where the app wires one (`DATA-21`), and call the handler with the
   parsed input and the context, after `AUD-16`'s first reading. The unit stays open until step 7.
   `ctx.invoke()` starts another complete invocation (`CAP-02`), whose
   context names this capability as its invoker (`CAP-28`).
   `ctx.auditExtra` and `ctx.markIndeterminate` add to this invocation's own
   row (`AUD-06e`, `AUD-08a`) while the handler runs: the pipeline refuses
   (`500`) and logs, as `audit_annotation_refused`, a call outside their
   bounds or outside the handler's run. Under `audit: "none"` the entries are
   written only if a row is.
   A write on a searchable resource type whose handler returns with no search
   write on its unit, and none declared not owed, is refused (`500`) and
   rolled back (`CAP-20`). So is a staged notification of a kind `notifies`
   does not list (`NTF-02`), and an outbound send whose kind is missing from
   `contact_kinds` (`CNT-02`).
6. **Validate output.** Parse the handler's return against the output schema.
   Failure is a server bug: `500 internal_error`, logged, never passed through.
7. **Audit, and commit.** One envelope per `audit.md` on success, denial and
   error, with the response's `correlation_id`. On success the envelope
   joins the unit step 5 opened, which commits once (`DATA-14`, `AUD-10`). A
   denial, and an error after rollback, still write their row.
7b. **Dispatch staged effects, and account for their spend.** Each effect the
   handler staged (`DATA-14`) is performed once, after the commit, and its outcome
   recorded on the intent row. Spend an effect reports is written to the ledger in a
   `finally`; a ledger failure here is logged, not raised, because the work
   already happened. No notification is sent here; its drain delivers it
   (`NTF-08`). A cloud agent's effect first passes the dispatch check
   (`CAP-30b`).
7c. **Respond.** Only on a capability declaring `respond` (`CAP-35`): each
   sent effect's result is parsed, `respond` builds the answer from it, its
   payload and the step 6 output, wrapping the vendor text it returns, and
   the answer is parsed against the output schema. A failure after a send
   is `504 indeterminate` (`CAP-35a`); a declared refusal of the send is
   its declared status (`CAP-35c`).
8. **Shape the result.** The surface renders the outcome in its own dialect:
   HTTP status and body, tool result with `structuredContent`, CLI exit code.

Steps 1, 2, 3, 4, 4a, 6, 7, 7b, 7c, and 8 are written once, in
`packages/capability/`. Step 5 is the only thing an app author writes.

`packages/conformance/test/pipeline-order.test.ts` holds this list against the
runtime's observed order.

Pass the registry to `createInvoker(ports, { registry })`: it refuses at boot a
port a registered capability needs and the app did not wire. The per-invocation
refusal stays as defence.

## Forbidden patterns

- ❌ Two capabilities that differ only by caller (`create_firm` and
  `create_firm_admin`); model the difference as a scope or an input field.
- ❌ An opt-out (`rate_limit`, `visibility`, `reversal`, `concurrency`) whose
  reason sits in a comment rather than in the field.
- ❌ An agent bending the nearest capability to fit a task none fits. Name the
  missing operation in the report on the work and leave declaring it to the
  director (`WF-09`).
