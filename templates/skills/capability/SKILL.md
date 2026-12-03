---
name: capability
description: Declare one capability, the platform's unit of business logic, so that every surface projects it and no surface code gets written by hand. Use this whenever the director says "add a capability", "new capability", "add an endpoint", "add an API endpoint", "expose this over the API", "make this available to agents", "add an agent tool", "add an MCP tool", "add a CLI command for this", "wire this into the UI", or names a new domain operation such as "we need to close a round". Use it also before you change an existing capability's name, scope, side effects, surfaces, or schemas, because each of those is public API.
---

# Capability

## Why this exists

The request arrives as "add an endpoint" or "give the agent a tool for this".
The obvious move is a route handler with the query inside it. That handler is
the defect this platform exists to prevent (`CAP-01`, `CAP-02`). When
a surface contract looks like it needs logic or an authorization decision inside
a surface, `contracts/capability.md` wins over the surface contract
(`contracts/README.md` "Conflict resolution").

The second failure mode is quieter. A descriptor is public API
(`CAP-12`). Its name, scope, side effects, surfaces,
and schemas all leave the file. They reach the REST routes, the agent tool
catalog, the CLI, the registry snapshot, and every audit row the operation
writes. A careless descriptor today is a breaking change to
correct later.

Read `contracts/capability.md` end to end before you start. Then pattern-match
against `templates/capability-example.ts`: a create and an external-text read,
both accepted by `define()`. This skill holds the procedure, the judgment calls, and
the traps. It does not restate the contract.

## Step 1. Decide what the operation is

Four questions, in this order.

1. **Is it domain data?** Then it is a capability, whatever its size
   (`CAP-01`).
2. **Is it one operation or two?** Two unrelated scopes means two operations
   (`CAP-07`).
3. **Does it differ from an existing capability only by caller?** Then it is not
   a new capability. Model the difference as a scope or an input field. A pair
   like `create_firm` and `create_firm_admin` is a forbidden pattern.
4. **What is it called?** `<verb>_<noun>`, and permanently: a rename breaks
   every agent that memoized the tool name and splits the audit history
   (`CAP-12`, `MCP-02`). The noun is the term `contracts/glossary.md` or
   `doctrine-local/glossary.md` gives the thing, never a synonym a `Not:`
   line rejects; a thing neither names is settled there first.

## Step 2. Write the whole descriptor before the handler

`CAP-05`, in the file `CAP-04` names.

Write the fields only you can know. `define()` fills `audit_action`,
`surfaces`, `rate_limit`, `failure_states`, the REST success status and, on a
create, the concurrency opt-out; the contract's descriptor table lists each
default. Declare one of those only to change it.

| Field | Settled by | What an author gets wrong |
| ----- | ---------- | ------------------------- |
| `name` | `CAP-12` | An app prefix in the declaration. The surface adds it. |
| `title` | `MCP-04` | A sentence, or a snake_case name left to a client to prettify. Write a short verb phrase in sentence case. |
| `summary` | - | Treating it as an internal note. It is the agent tool description and the CLI help line, so it is product output. See Step 5. |
| `required_scope` | `AUTHZ-05`, `CAP-07`, `JWT-11` to `JWT-15` | A privilege tier (`<app>:admin`). Scopes name capabilities. Format is `<app>:<resource>.<verb>`. |
| `side_effects` | `CAP-08`, `MCP-03` | A missing `destructive` or `external`. They set the agent annotations and the default rate limit, and a wrong one is a security finding. A slow operation is `external`. A missing `inference` (it calls the app's model, directly or through work it starts) or `learning` (it stores text the app itself derived) leaves the capability on `mcp` (`MCP-15`). |
| `invokes_destructive` | `CAP-08`, `MCP-03`, `CAP-17` | Leaving it off a capability whose handler can cause a `destructive` one to run: the pipeline refuses the nested call with `500`. Declaring `destructive` instead on one that only dispatches: step 3 then refuses its reads on a stale freeze reading. |
| `data_class` | `CAP-16`, `AUD-04`, `guides/security.md` "Data classification and retention" | Declaring the input's rung rather than the highest rung the operation touches. When two rungs argue, take the higher. `confidential` and above cannot set `audit: "none"`. |
| `resource_type` | `CAP-27`, `AUD-06` | An unqualified name. It is one member of the domain's enum, `<domain>.<resource>`, minted by `resourceTypes()`. |
| `touches` | `CAP-29`, `DATA-01` | Leaving off a type of its own domain the write also changes: a page listing that type misses the write until a reload. A type of another domain is that domain's capability to write and mark. |
| `resource_id_path` | `CAP-26`, `AUD-06` | Declaring the subject only through `resource_id`, which reaches the success row alone. Where the subject arrives in the input, declare the path. |
| `concurrency` | `CAP-22` | Missing on a `destructive` capability or on a write that names an existing resource. Name the input field carrying the expected version, or opt out with the reason in the field. |
| `reversal` | `CAP-21` | Missing on a `destructive` capability, or naming a capability nothing declares (`Registry.assertReferencesResolve()`). |
| `failure_states` | `CAP-21`, `ERR-03` | An app-specific code not namespaced `<app>.<code>`, or a failure a caller must interpret left undeclared. The codes reach the agent tool description. |
| `idempotency` | `CAP-23`, `API-13` | Leaving it off a write where a duplicate does harm. `"key"` deduplicates any request carrying a key, on every surface. |
| `rate_limit` | `CAP-17`, `API-17` | Declaring one that restates the default. Override only with a reason; an opt-out carries its reason inside the field. |
| `spend_cap` | `CAP-18` | Omitting it on a capability that calls a model, or counting spend from an estimate rather than the provider's reported usage. |
| `max_batch` | `CAP-25` | Leaving it off a capability that takes an array of identifiers. |
| `confirmed_by` | `CAP-15`, `MCP-15` | Leaving it off an action a click on an app surface (`app`) or the host's tool approval (`host`) completes. It derives the surfaces. Declaring `app` for a `destructive` or outward act a person may ask for in a host, when nothing only the app can show confirms it, or an `mcp` tool that stages another capability's input for a click in the app. |
| `surfaces` | `CAP-15` | Writing a list the declared facts already derive, narrowing it without reason (a) or (b), naming `mcp` where a fact withholds it, or naming `ui` or `rest` under `confirmed_by: "host"` with no `surfaces_reason`. |
| `visibility` | `CAP-19`, `AUTHZ-10` to `AUTHZ-13` | Declaring it on a resource that is not visibility-bearing (`SEC-11`), or leaving it off one that is (`visibility-declared`). |
| `lifecycle` and `replaced_by` | `CAP-24`, `CAP-12` | Renaming a capability in place. A breaking change is a new name beside the old one, the old one deprecated. |
| `rest` | `API-03` to `API-07` | An unversioned path, a verb in the path, or nesting deeper than one level. |
| `input` and `output` | `CAP-06`, `API-10` to `API-12` | A missing output schema, a `z.any()`, cursor or offset paging, or a top-level array. A list declares `listInput()` and `listOutput(item)`; a filter on a key kind is `keyFilter(kind)` in its `filters`, and a link capability's given record or shared key is `givenRecord(type)` or `givenKey(kind)` there, so the registry snapshot carries each. The input is `z.strictObject()` at every level; the output stays a plain `z.object()`. |

Two of those fields have work outside the file. A new scope goes in the
canonical `SCOPES` enum **and** in the kernel's role definitions, and then the
bootstrap script runs again. A scope that a role grants but the app never
requests never reaches a token. The gated surface is then invisible, even to a
user who holds the role. That failure is undiagnosable from the app side
(`contracts/jwt-claims.md`, Adding a scope). Record any surface you omitted,
with its reason, in `apps/<app>/README.md`.

## Step 3. Write the handler

The handler is step 5, the only part of the pipeline an app author writes.
Every other step lives once, in `@yourfriendaaron/capability`.

- It obeys `CAP-03`, `CAP-09`, `CAP-10` and `CAP-11`. Step 3 already checked
  the freeze, the rate limit and the budget.
- Its catches and log lines follow `OBS-01`, `OBS-02`, `OBS-03`, `OBS-05` and
  `OBS-06`.
- Resource-specific business rules **do** belong here: "a closed period rejects
  entries", "only a draft accepts changes"
  (`contracts/authz.md` "The procedure").
- External text: `SEC-08`.

## Step 4. Verify

Do all of these yourself. Naming the commands is not verification.

1. **Zero surface lines.** Run `git status`. No file under `src/surfaces/`
   changed. `CAP-13` is the executable test of this whole contract. A changed
   surface file means the adapter is wrong. Fix the adapter, never the
   capability.
2. **The registry snapshot.** Regenerate it after the app's build, then
   read `git diff apps/<app>/capability-snapshot.json`:

   ```sh
   node node_modules/@yourfriendaaron/contracts/templates/registry-snapshot.mjs \
     apps/<app>/dist/capabilities/index.js registry \
     apps/<app>/capability-snapshot.json apps/<app>/surface-matrix.json
   ```

   It carries exactly the capability
   you declared and nothing more. A widened scope, a dropped output field, or a
   lost `destructive` or `invokes_destructive` flag hides in a normal diff and
   stands out in this one.
3. **Both paths.** In tests `pnpm test` runs (`pnpm test:live` for the
   audit rows), exercise the success path and a denial. Confirm one audit
   row per outcome. Confirm the row carries the same `correlation_id` as the
   response the caller got (`AUD-07`). A logging failure path: `OBS-10`.
4. **The lint gate.** `pnpm lint`. The rules that catch what an author gets wrong are
   `capability-descriptor-complete`, `no-surface-db-access`,
   `no-logic-in-surface`, `no-framework-import-below-surfaces`,
   `no-bare-array-response`, `page-pagination`, `no-empty-catch`,
   `require-log-in-fallback-catch`, `no-raw-console` and
   `no-invoker-in-capability`; the catalog in
   `contracts/guides/enforcement.md` says what each detects and which contract
   rule it enforces. When one fires, the canonical pattern is nearly always
   available and the rule is right.

## Step 5. The strings a person reads

`title`, `summary`, and every message in an error the caller sees are product
output. Write them for whoever reads them: the user in a UI, the caller of the
API, the agent deciding whether to invoke the tool. No tool in this repository
can tell a user-visible string from an internal one, so this is a review
obligation, and it is yours.

Read past the comments to check it. A `.ts` file's comments are for the next
person who touches the code; its string literals are what actually reaches
someone outside this repository. In `templates/capability-example.ts`, the
`summary` and `title` fields are the ones worth rereading, not the comments
beside them. Read your `summary` and your error messages out loud before you
commit.
