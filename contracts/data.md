# Data contract

> Tier 1 contract · Status: stable
> Governs: a schema, migration, SQL, transaction, database role, row-level
> security, user table, or operation on real data; a learning write's
> lineage or a generated document (`DATA-25`, `DATA-26`)
> Paths: `**/src/db/**`

Rationale: `guides/architecture.md` "The data contract: rationale",
"Inter-app communication", "The hardening path".

## Hard rules

1. `DATA-01` · **One PostgreSQL database per app, one schema per domain, no
   cross-app reads.** An app never connects to another app's database, not even
   read-only; cross-app data goes over HTTP with a kernel-minted token
   (`SEC-13`). Inside one app a domain reads only its own schema,
   never joins across schemas, and reaches another domain only by invoking its
   capability (`CAP-02`). Two exceptions are the search domain's: every
   domain writes its own records' search entries and shared keys into the
   search domain's tables through `project`, and the search domain reads each
   domain's relationship rows for the permission check and nothing else of
   theirs. The third is the notifications domain's: every domain stages its
   notifications into that domain's table (`NTF-03`).

   `DATA-01a` · Every domain the registry names has its schema in the
   migrations, and no foreign key crosses a schema.
2. `DATA-02` · [advice] **The schema is declared in one file per domain**,
   `src/db/<domain>/schema.ts`: the row type of every table in the domain. The
   migrations match it; indexes and constraints live in the migrations alone.
   Never one file for two domains (the grants could not be split, `DATA-05`).
3. `DATA-03` · **Migrations are SQL files in the migrations directory,
   committed and reviewed, from the first migration, applied only by the
   runner.** Schema sync without a migration file is for scratch databases
   only.
4. `DATA-04` · **Migrations are forward-only.** No down migrations and no
   edit to a merged one; correct a mistake with a new migration.
5. `DATA-05` · **One runtime role per domain schema, one read-only role per
   domain schema, and one migration owner role per app, from the first
   deploy.** The runtime role has DML only (`SELECT`, `INSERT`, `UPDATE`,
   `DELETE`) over exactly its domain's schema, plus the control-table grants
   this rule lists and the search and notification grants (`DATA-05a`); the migration owner has DDL and is used only by the
   migration command. The application connection cannot drop a table.
   - **The roles and grants live in the app's `role-split.sql`**, which the
     migration runner re-applies after the numbered migrations on every run:
     every statement but `CREATE ROLE` is idempotent.

   `DATA-05a` · `role-split.sql` grants each table by name, never by
   default privileges or a whole schema, and gives each domain both its
   roles. No role but the one owner holds more than DML, a second domain
   schema, or a table. The search grants are the two exceptions to the
   second schema: a domain runtime role's `INSERT`, `UPDATE`, `DELETE` and
   column `SELECT` on the search domain's tables, never a whole-table
   `SELECT` or a view; and the search runtime role's `SELECT` on a domain's
   relationship table. A third: a domain runtime role's `INSERT` alone on the
   notifications table, read only by the drain's role (`NTF-08`). A fourth:
   a domain runtime role's `INSERT (resource_type)` on the change-marks
   table, which only the change read's and the prune's roles read
   (`CAP-29`, `DATA-14`).

   - **The control tables get exactly what runtime-pg's `controlTableGrants`
     renders**: an invocation role for the connection; per domain runtime
     role, outbox `INSERT` and the idempotency columns `complete` needs; a
     drain role, the only one reading the outbox; a prune role
     (`packages/runtime-pg/README.md` "Grants").
   - **The handle is chosen per invocation**: the capability runtime opens the
     unit at the execute step for the domain named by the capability's
     `resource_type` prefix (`CAP-27`), read-only unless `side_effects`
     includes `write` or `destructive` (`CAP-08`), and closes it before
     returning (`ARCH-21`).
   - The runtime refuses a writing capability handed a handle the provider
     reports as read-only. It cannot see grants, and an all-domain handle
     defeats this rule while satisfying the interface.

   `DATA-05b` · The live tier runs code under test as the runtime role,
   after `role-split.sql` ran whole; a privileged client only seeds and
   inspects. A table a `src/` statement writes or row-locks grants that
   privilege to the statement's role.
6. `DATA-06` · [advice] **Migration order follows direction.** Adding a column the new
   code reads: migrate first, then deploy. Removing a column the new code
   stopped reading: deploy first, then migrate. Mixed: treat as an addition.
   Test: in the branch's schema file, is the column new or removed relative to
   the main branch?
7. `DATA-07` · **Expand and contract for any rename or retype:** add, backfill,
   dual-write, cut reads over, drop — as separate deploys. Never rename or
   retype a populated column in one migration.
8. `DATA-08` · [advice] **Every table carries `created_at` and `updated_at`**
   (`timestamptz`, defaulted and maintained in the database). Soft-deletable
   tables carry `deleted_at`, filtered once in the repository layer.
9. `DATA-09` · **Every foreign key declares its `ON DELETE` behaviour**
   explicitly.
10. `DATA-10` · **Index every foreign key and every column a list capability
    filters or sorts on.** Its `total_items` (`API-10`) is a `COUNT` over the same filtered,
    visible query; a count too costly to run is a contract change to raise, not
    a field to drop.
12. `DATA-12` · **Money is integer minor units plus a currency code**;
    fractional quantities use `numeric`. Metered spend (`CAP-18`) is
    integer micro-units, a millionth of a minor unit.

    **12a.** No column is floating point or `money`.
13. `DATA-13` · [advice] **Enumerations are text columns with a check constraint**, not
    database enum types.
14. `DATA-14` · **Multi-statement writes run in one transaction, with the audit
    envelope inside it** (`AUD-10`). The pipeline opens that transaction around the
    handler.
    - **No irreversible external call between `BEGIN` and `COMMIT`** (payment,
      mail, third-party API, model call). An embedding call is not one: it
      changes nothing outside the app, it runs under a bounded wait, and a
      rollback leaves the entries owed. A handler stages a durable intent row
      through `ctx.dispatch` inside the unit; the pipeline performs the call
      after commit and records `sent`, `indeterminate` or `failed` on the row. A
      committed, undispatched intent is the reconciliation queue, drained like
      the audit outbox. An unobserved outcome is `indeterminate` (`AUD-08`).
      An indeterminate effect keeps its agent ledger reservation, which
      recovery never releases, until the reconciliation drain learns its
      outcome from the provider (`CONN-19`), then settles or releases it.
      An intent no caller waits on is delivered only by its scheduled drain,
      never at step 7b: a notification row is one (`NTF-03`).
    - **When the call's output is business data, the record step carries the
      result**: only with `sent`; in the same transaction
      as the outcome; treated as ingested external text (validated at the
      boundary, never rendered, executed or replayed unlabelled); and never in an
      audit row or log line (`SEC-05`, `AUD-08`) — the payload and result
      live on the intent row (runtime-pg's `effect_intent` table, or the
      app's own) under the domain's data class. A fire-and-forget call
      returns no result (absent, not empty). A capability declaring
      `respond` gets the validated result raw after commit and wraps what
      it returns to its waiting caller as external text (`SEC-08a`), and a
      same-key replay reads it back from the intent row through
      `EffectsPort.read`, never from the idempotency store (`CAP-35`).
    - **Every external call carries a stable idempotency key** derived from the
      domain record or taken from the caller's key (`ctx.idempotency_key`,
      `CAP-23`), never minted per attempt (the caller's half of `API-13`).
    - **No pooled connection is held across a vendor call or a nested
      invocation.** A read unit releases its connection between statements
      unless it declares it needs one snapshot. The live tier holds it.
    - **Compensation is a new domain action** with its own name, scope and audit
      row (a refund, a cancellation), named in `CAP-21`'s `reversal`; never a
      silent reversal inside the handler that caused the effect.
    - Not required before shipping an external call: an operator runbook, a
      reconciliation schedule, user-visible status states.
15. `DATA-15` · **Destructive scripts go through a safety wrapper.** Anything
    matching `wipe-*`, `delete-*`, `backfill-*`, `migrate-data-*` runs first as a
    dry run (`DATA-16`), prints
    exactly what it will change, and prompts for human confirmation before
    touching production (`WF-03`).
16. `DATA-16` · **A dry run is on a fresh local database with synthetic
    data**: created for the run, migrated to production's schema, and seeded
    with fixtures shaped like the rows the script targets. Production data,
    masked or not, never stands in (`WF-22`, `SEC-20`).
17. `DATA-17` · **Production access from a development or agent environment is
    authorized, scoped and audited — not forbidden.** All of:

    **17a.** Only while every baseline control (`SEC-28`) holds; weakening
    one widens production access.

    **17b.** Brokered: the credential reaches only the child process that
    needs it, never the filesystem, the agent's shell environment, or the
    app's own service credential, and its value is redacted from that child's
    output (`guides/agent-environment.md` "The agent holds the use of a credential, never its value").

    **17c.** The director's instruction, naming the piece of work in
    conversation, is the approval for it and its ordinary, non-destructive
    steps, and is not asked again per step (`WF-08`). No permit file, no date
    window. A destructive or bulk operation, a deletion, a database write
    outside a deploy's own migration, or a change of scope or consequence is
    asked for in that turn.
    An instruction recorded on a named bead covers that bead's
    non-destructive work in later sessions until it closes; otherwise ask
    first. A refused act inside the instruction follows
    `guides/agent-environment.md` "When the harness refuses". `DATA-15` still binds: the instruction does not waive
    its dry run or its confirmation prompt.

    **17d.** Evidence lives in git and the deployment and job records, and
    nowhere else; this rule creates no register of its own.

    **17e.** **The director and their agents read and write any app's
    production database from the CLI** (the kernel's included). They use the
    director's own session with the database's host, through the path the
    host gives it to run SQL (the managed SQL path). The caller never holds
    a database password, so no broker hands one over (17b). All of:
    - Reads are ordinary development work.
    - Writes, deletes and bulk changes wait for the director's word in that
      turn (17c).
    - Rows that come back may be saved when the job needs them, such as an
      export or a backup before a migration. They go to a local folder
      outside the repository, never into a file, fixture, seed, bead or
      commit inside it, and are deleted once the job no longer needs them.
    - Revocation is one action at the host: turn off the managed SQL path.

    Feature work is not production work: it runs on synthetic seed data
    (`architecture.md` "Day one, non-negotiable") in a local database and needs
    no production credential; a read under 17e informs it and never becomes
    its data. Production work is work whose subject is a
    production record (a migration into it, a correction, a backfill); seed data
    being awkward is not a reason.
18. `DATA-18` · **Backups are verified by restoring them**, at least quarterly,
    into a non-production database with a query run against the result. Each
    app's security addendum states its recovery point and recovery time
    objectives; an app that cannot lose a day needs point-in-time recovery.
19. `DATA-19` · **Personal data is classified per app** in its security
    addendum: what it holds and the deletion procedure. Rows holding
    personal data are retained for the audit log's window (`AUD-02`); any
    other window is a departure. The procedure names each window erased
    content outlives: stored idempotency responses (`API-13a`, app-pruned),
    noncurrent object versions, and an agent task's plan, in its row and
    workflow history.
20. `DATA-20` · **Delete is soft by default; a hard delete is a declared
    erasure path.** Where an erasure promise covers a row's text, a soft delete
    does not keep it (the row still holds the text); hard-delete only there. The
    hard delete is its own capability, omits the `mcp` surface
    (`CAP-15`(b)), and is recorded as the `DATA-19` deletion procedure. An
    erasure path reaches every object of the erased record (`DATA-23`): it
    hard-deletes the file rows and their search entries in the record's
    transaction and stages each object's deletion. It hard-deletes the
    record's effect intents there too, by its effects' derived keys and the
    erased actor (`DATA-14`). An app
    taking `AUD-16`'s per-app exception says beside that procedure that its
    audit log holds record content no erasure reaches (`AUD-02`).

    **20a.** **Where lineage is written, an erasure reaches everything
    derived.** Generated documents and agents write it (`DATA-25`). Each
    domain with derived types defines one `erase_derived` (with agents, one
    removes transcripts); after the path's handler the pipeline chains each
    reaching its type, in order, on the records erased (`ctx.markErased`
    adds to the input's): one unit each, on `job` and `cli`, crossing owners
    by erasure policies, never the bypass. It removes every row, document
    and transcript row whose lineage holds an erased id, and that lineage.
    Its unit commits first: a failure keeps the source; a repeat completes
    a failed outer commit. A remover answering zero throws.
21. `DATA-21` · **Where an app activates resource visibility, every
    visibility-bearing table is under row-level security that binds the runtime
    role** — the second check behind the pipeline's (the first is `AUTHZ-10`;
    `guides/security.md` "Authorization"). All of:
    - The policy reads the effective principal from a transaction-local setting
      the pipeline writes with `set_config(…, true)` before the handler, and permits a row
      when an `AUTHZ-11` relationship links that principal to it, or its
      owner column holds it (`renderOwnerPolicy`). Nothing else supplies the
      principal.
    - The bypass is a second transaction-local flag, set by the pipeline only
      for a holder of `<app>:visibility.bypass` (`AUTHZ-13`).
    - The migration owner owns the table (`DATA-05`), for every resource
      type in `src/authz/visibility.ts`.
    - The columns the policy joins are indexed (`DATA-10`).

    The policy SQL is a security-sensitive path (`WF-10`). Agreement between
    the policy and the descriptor's relations is checked by review only.
    Any session can write a custom setting, so the policy bounds a mistake
    in a parameterized query, not a role that composes its own SQL: no
    runtime role executes SQL text a caller supplied (`SEC-06`).

    `DATA-21a` · The table of every resource type a capability declares
    visibility for has row-level security enabled and a policy that is not
    the constant `true`, and no role granted on it but that owner owns it
    or holds `BYPASSRLS`.
22. `DATA-22` · **Every app database is backed up at least daily, by its
    host.** The restore test is `DATA-18`.
23. `DATA-23` · **A stored file is a row in its domain's own files table plus
    an object holding its bytes and nothing else; the row is the permission
    record, governed by the record the file belongs to.** All of:
    - The row holds the governing resource type and id, object key,
      declared and sniffed types, byte size, sender's filename, state, data
      class and `DATA-08` timestamps. A capability touching the file declares
      visibility on the governing resource; where visibility is active,
      `DATA-21` binds the files table through that record's relationships.
    - The key is `<domain>/<128-bit random, base32>` from the platform's
      cryptographic source, never derived from a record id, filename,
      principal or time. Each app has its own bucket. A direct upload's
      staging key, `<key_prefix><file_ref>` (`MCP-33`), is the one other
      key: the file reference is a 128-bit draw from the same source, and
      the object lives only until its first resolve copies it to a key of
      the store's own or prune and the bucket's lifecycle remove it.
    - **Two phases.** `reserve` writes the row `reserved`; `confirm` reads
      the object's size and first bytes and moves the row to `quarantined`
      (the domain scans) or `ready`; a size or type mismatch moves it to
      `rejected`. A scan verdict moves `quarantined` to `ready` or
      `blocked`. `rejected` and `blocked` stage the object's deletion
      (`DATA-14`). A link is issued for a `ready` row only. A
      server-generated file (`DATA-26`) is written `ready` after the
      server's own sniff: no upload link, no scan (reason `server-rendered`).
    - **A scheduled prune per domain** (`ARCH-23`) removes rows left
      `reserved` past the reserve window with their objects, objects under
      the domain's prefix with no row and older than that window, and the
      objects of soft-deleted rows whose retention ended. A `ready` row
      whose object vanished is marked `missing` and logged at error level,
      never deleted. The reserve window is the upload link's lifetime plus
      the prune's period, jitter and one missed run (`ARCH-22`).
    - A file takes its governing record's data class or a higher one its
      file kind declares. Its content, filename and key never reach an
      audit row or log line (`AUD-16`, `OBS-09`).
    - A file taken in by file intake (`MCP-33`) reaches the domain through
      the app's `FileIntakeStore`, which writes the domain's own files
      table, its bytes in the object store or in the domain's own schema,
      and holds the domain's scan stance (`SEC-23`). The upload ticket row
      is the file reference, never the stored file.
24. `DATA-24` · **A change mark is one row per type a write changes, and a cursor is a
    transaction-id horizon, never a sequence value** (`CAP-29`). `runtime-pg`
    owns the table, its migration template and its pruning on the existing
    tick: marks older than a day go, and a cursor older than the oldest mark
    answers "everything changed". A read answers the marks whose transaction
    id is at or above the cursor and below its snapshot's `xmin`, and returns
    that `xmin` as the next cursor: every transaction below it has finished,
    so one that took its id early and committed late is still ahead of the
    cursor. A long transaction holds the horizon back and delays updates,
    never loses one. The live tier holds it.
25. `DATA-25` · **A learning write's lineage is the agent task's read set,
    recorded by the runtime and stored flattened.** The agent act surface
    passes it as `ctx.lineage`, empty elsewhere, never named by the model
    or input, and only on a registry holding its agent
    definitions (`registerAgentDefinitions`). A learning capability
    (`CAP-08`) names its derived type (`defineDerivedRecord`: domain, data
    class, remover where lineage is written); the snapshot
    lists each with its sources' types. Reading a derived record adds it and
    its lineage to the read set; the domain's one lineage table, indexed by
    source, finds every row derived at any depth. It is refused `cross_app`
    (a source of another app), `lineage_unnamed` (a read not named by id) or
    `class_exceeded` (a source above the type's data class); the task hands
    off `learning_refused`, ids only. `erase_derived` reverses it (`DATA-20a`).
26. `DATA-26` · **A generated document is a stored file a document template
    rendered; generating it is a write, never outward.**
    `defineDocumentTemplate` is domain code: slots filled from declared
    recorded fields, or external for agent text, rendered inside
    `<aside data-agent-drafted>`. Every slot value reaches HTML only through
    the core's escaper, as element text; `render` receives escaped
    fragments, and a slot in an attribute, URL, `<script>` or `<style>`
    fails definition. The file is written `ready` (`DATA-23`) with lineage
    (`DATA-25`) as a derived type, its operation id the idempotency key
    (`CAP-23`).
27. `DATA-27` · **A per-subject quota check takes the subject's lock in the
    unit that inserts**, so two concurrent inserts never both pass the count.
28. `DATA-28` · **Migrations are proven under the deploy principal:** a
    login with no superuser, `CREATEROLE`, `CREATEDB` or `BYPASSRLS`, run by
    runtime-pg's `deployPrincipal` (`templates/deploy-principal.test.ts`).

## Naming

| Thing        | Convention                       | Example                    |
| ------------ | -------------------------------- | -------------------------- |
| Table        | plural, snake_case               | `firms`, `contact_notes`   |
| Column       | snake_case                       | `legal_name`, `closed_at`  |
| Primary key  | `id`                             | `id`                       |
| Foreign key  | `<singular_referent>_id`         | `firm_id`                  |
| Boolean      | positive, no `is_` prefix        | `active`, `archived`       |
| Timestamp    | past participle + `_at`          | `created_at`, `signed_at`  |
| Index        | `idx_<table>_<columns>`          | `idx_firms_country`        |
| Constraint   | `ck_<table>_<rule>`              | `ck_firms_status`          |

Identifiers are opaque to consumers. Prefer a sortable scheme (ULID or UUIDv7)
over UUIDv4 where `ARCH-07` gives no key.
