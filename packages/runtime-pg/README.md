# @yourfriendaaron/runtime-pg

PostgreSQL implementations of the capability runtime's ports
(`packages/capability/src/ports.ts`), the control tables they run against,
the migration runner, both sides of an app's search table, the app's change
marks and their change read, and the notifications domain's table, staging
call, preferences, erasure, prune and the notification drain's store.

## Ports

| Port | Here | Notes |
| --- | --- | --- |
| `RateLimiter` | `createPgRateLimiter` | Sliding windows, advisory-locked per key (`CAP-17`). |
| `BudgetLedger` | `createPgBudgetLedger` | Micro-units of a minor unit (`DATA-12`), reported as a number or a decimal string exact to six places, keyed on the owner bucket (`CAP-17`), written to `budget_spend_micro`; reads, never reserves (`CAP-18`). `record` takes the spend's `owner`, the verified user and its `chat` or `background` workload the pipeline derives, and books it to that share of the row; the rest of the row is unallocated. Its `ownerRoom`, which the pipeline asks at step 3, holds a user's workload share against the cap the drain last stored for them, and has room while no cap is stored (`CAP-18d`). It also writes the whole-minor-unit `budget_spend` row a release before migration 0004 reads, in the same statement as the exact row: the whole row keeps the spend it holds and gains the rise in the tuple's ceiling, and the read subtracts that ceiling so the same spend counts once. The dual write lasts until the contract migration drops `budget_spend`, the phase that removes the mirror read with it (`DATA-07`). |
| `IdempotencyStore` | `createPgIdempotencyStore` | Claim token required by `complete`/`release`; lease is configurable (`API-13`). |
| `Logger` | `createLogger` | |
| `DomainHandles` / `UnitOfWork` | `createPgDomainHandles`, `pgHandleOf` | Reference: a write unit is one transaction, opened at its first statement so none is held across a call that runs before it; a read unit releases its connection between statements, each in its own `BEGIN READ ONLY` transaction, unless it begins with `snapshot: true` (one `REPEATABLE READ` transaction), and `pgOneTransaction` runs a group of its statements in one (`DATA-14`); optional `SET LOCAL ROLE` per domain (`DATA-05`). `pgBeforeFirstStatement` sets a statement to run first in each transaction. A full pool fails the statement with `ServiceUnavailable` and logs `pool_exhausted` when given `logger` (`ARCH-21d`, "A full pool" below). `openAt: "begin"` opens and holds at `begin` instead, and `readOnly: "ignored"` makes every unit read-write, for an app with one runtime role ("Transactions" below). |
| `AuditOutbox` + drain reader | `createPgAuditOutbox`, `createPgAuditOutboxReader`, `drainAuditOutboxToKernel` | Reference (`AUD-10`). The drain job calls `drainAuditOutboxToKernel({ client, kernelIssuer, serviceToken, logger, deliveredRetentionSeconds })` under the drain role: the reader, the kernel audit emitter on `<kernelIssuer>/v1/audit/entries` and `createOutboxDrain`, which keeps taking batches of 100 while one comes back full and starts no row past a 30 s run budget (`runBudgetMs` overrides it for a schedule other than once a minute), then `pruneDelivered`, reported as the drain report plus `delivered_pruned`; the pool is the caller's. The same run then reports the spend ledger's moved day totals to `<kernelIssuer>/v1/spend/reports` (`CAP-18d`): one report per owner and workload of a (capability, principal, UTC day, currency), the rest `unallocated`, each as the tuple's cumulative minor units, sent again only when a ledger row it counts toward moved; the kernel keeps the larger of the total it holds and the one sent, so a resend never double counts. The run budget bounds the whole run: the spend feed starts no report, policy read or receipt past what the delivery left of it. A failed report leaves its totals for the next run and never fails the drain; the run report carries `spend_tuples_sent`, `spend_tuples_refused` and `spend_stopped`. `spendPolicy: true`, for an enrolled app, also reads the kernel's policy snapshot, stores a newer revision as the caps `ownerRoom` enforces and confirms it with one receipt (`spend_policy_revision`, `spend_policy_confirmed`); without it the run clears any stored caps, so an app no longer enrolled enforces nothing. Each call hands `serviceToken({ scopes })` the kernel scopes it needs: `kernel:audit.write` for the delivery, `kernel:spend.write` for a report, `kernel:spend_policy.read` and `kernel:spend_policy.receipt` for an enrolled app's policy calls. The kernel commits each to the app's service principal, so the minter requests exactly what it is handed, as in `serviceToken: (request) => mint((request?.scopes ?? []).join(" "))`; a `403` logs `spend_feed_stopped` or `spend_policy_sync_stopped` at error with `missing_scope`; `spendTables` names the ledger's tables when they are not `RUNTIME_PG_TABLES`'. The reader also quarantines, lists and re-drives refused rows. |
| `VisibilitySession` | `createPgVisibilitySession` | Reference: transaction-local settings for RLS policies (`DATA-21`). |
| `FreezeStore` | — | The app writes it: it reads the kernel's REST surface (`AUTHZ-08`). |
| `RelationStore` | — | The app writes it: it reads the app's own relation tables (`AUTHZ-11`). |
| `EffectsPort` | `createPgEffectIntents` | The storage half: `stage`, `record`, `read`, `keep`, `dueReconcile` on `runtime.effect_intent`. The app writes `send`, and `reconcile` where its provider answers one (`DATA-14`, `CAP-35`, "Effect intents" below). |
| `NotificationStagingPort` | `createPgNotificationStaging` | One row on the handler's unit; a repeat key stages nothing new (`NTF-03`, "Notifications" below). |
| `NotificationDrainStore` | `createPgNotificationDrainStore` | The drain role's view of the notifications table; pair it with `createNotificationDrain` ("The notification drain" below). |
| `ChangeMarkStore` | `createPgChangeMarks` | `mark` on the writing unit, `read` on the change read's unit (`DATA-14`, "Change marks" below). |
| `UploadTicketStore` | `createPgUploadTickets` | One conditional `UPDATE` per state move, so one of two racing uploads wins (`SEC-29`, "Upload tickets" below). |
| `InteractionStore` | `createPgInteractions` | One conditional `UPDATE` per state move, so one of two racing answers wins (`MCP-35`, "Interactions" below). |

## Control tables

`migrations/` creates the `runtime` schema's tables named by
`RUNTIME_PG_TABLES`. Apply it with the runner, under its own
ledger key, before the app's own migrations:

```ts
await applyMigrations(connection, { app: "<app>-runtime", dir: RUNTIME_PG_MIGRATIONS, roleSplit: false });
```

Every table name passed in configuration must be a schema-qualified lowercase
identifier.

## The migration runner

`applyMigrations` applies each committed file once, in filename order
(`DATA-06`), each in one transaction with its ledger row. It refuses an
applied file that changed or is missing, and a new file sorting before an
applied one, before running anything (`DATA-04`).

**Lock timeout.** Every file runs under `lock_timeout`, so a migration waiting
on a lock another session holds fails instead of queueing every later query
on that table behind it. The default is `DEFAULT_LOCK_TIMEOUT_MS` (5000);
`lockTimeoutMs` sets another positive integer. A file that fails at the
timeout is not recorded; run it again when the lock holder is gone. A
concurrent index build also waits for older transactions under the same
timeout, so raise it for a build on a table with long-running readers.

**The role split.** `role-split.sql` runs in one transaction, so a live
session sees all of it or none, and a run that fails partway changes no grant,
owner or policy. Grants block no read or write, and an
`ALTER TABLE <schema>.<table> OWNER TO <role>` whose owner stands is not run,
because PostgreSQL would lock the table against everyone first. Other owner
and policy statements do lock their table until the commit; the statements go
as one message, so that is the server's work alone. The split waits at most
200 ms for one lock, then lets go of every lock and starts again, for up to
twelve times `lockTimeoutMs` (one minute by default). It may not contain
`BEGIN`, `COMMIT` or a statement that cannot run in a transaction.

**No-transaction files.** A file whose first line is
`-- actionspace: no-transaction` (`NO_TRANSACTION_MARKER`) runs outside any
transaction, so `CREATE INDEX CONCURRENTLY` can build an index on a populated
table without blocking writes:

```sql
-- actionspace: no-transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS orders_customer_id_idx ON sales.orders (customer_id);
```

- It is split on semicolons and each statement is sent as its own command. A
  semicolon inside a literal, a dollar-quoted body or a comment cuts nothing;
  one inside a `BEGIN ATOMIC` body does, so that body goes in an ordinary file.
- Each statement commits on its own; the ledger row is written only after the
  last one succeeds. A failure leaves the statements before it applied and the
  ledger unchanged, and the next run starts the file again from the top, so
  every statement must be safe to repeat: `IF NOT EXISTS`, `IF EXISTS`.
- A concurrent build that fails leaves its index `INVALID`, which
  `IF NOT EXISTS` would then skip. Before each
  `CREATE [UNIQUE] INDEX CONCURRENTLY` the runner drops an invalid index of
  that name on that table's schema with `DROP INDEX CONCURRENTLY`, so the
  re-run builds it again. A valid index is left alone.
- Keep the index in a file of its own; anything that needs a transaction goes
  in an ordinary file. Forward-only applies as for any file (`DATA-04`): a
  recorded no-transaction file is never edited.

**Adopting a live schema as a baseline.** A package that takes over a schema
an earlier history of migrations already built ships a baseline, the first
file in its directory, which creates everything it owns, and passes it with
a description of what it creates:

```ts
await applyMigrations(connection, {
  app: "<package>",
  dir: PACKAGE_MIGRATIONS,
  baseline: { file: "0000_baseline.sql", objects: PACKAGE_BASELINE_OBJECTS },
});
```

`objects` is what `describeSchemaObjects(connection, { schema, tables })`
reads after the baseline ran on an empty database: each owned table's
columns in order (type, collation, nullability, default, identity and
generation) and partition key, and every
index and constraint on those tables, as the catalog prints them. The
package's own test applies the baseline on an empty database and asserts the
description still equals it. On a ledger with nothing recorded under `app`:

- none of the owned tables exists: the baseline runs as any file does;
- they stand and every table, column, index and constraint matches: the
  baseline is recorded as applied without running (`report.adopted`), in one
  transaction under the run's lock that takes a `SHARE` lock on the owned
  tables before reading them, so no other session's DDL or write lands
  between the read and the ledger row (the run's `lockTimeoutMs` bounds the
  wait), and later files run on top;
- anything differs, including an owned table missing, an index or
  constraint on an owned table that the baseline lacks, or a column order:
  the run throws a `MigrationError` naming each differing object, before any
  DDL and with nothing recorded.

Objects in the same schema outside the owned tables, and indexes and
constraints on those tables, are not read. The catalog is read with
`search_path` set to `pg_catalog, pg_temp`, so a temporary table cannot
shadow a catalog name, and with `TimeZone` at UTC and `DateStyle`,
`IntervalStyle` and `extra_float_digits` at the server defaults, so a
timestamp or interval in a default or a check reads the same from any
session. Not-null constraints are compared
as each column's nullability. Views, functions, triggers, sequences, policies
and grants are not compared; the role split re-applies grants every run.

**What the server gives once.** A deploy login holds no `CREATEROLE`
(`DATA-28`), and the live tier runs as a superuser, so these pass every local
run and stop the first deploy at `permission denied` unless the server's
administrator makes them before it:

- `GRANT CREATE ON DATABASE <db>` to the migration owner, and `CONNECT,
  CREATE` to the deploy login: every rendered template that opens a domain's
  schema (change marks, search, notifications, contacts, payments, held effects,
  agent tasks and the rest) runs `CREATE SCHEMA` as the owner.
- Each role the role split names, `CREATE ROLE <role> NOLOGIN` by a principal
  holding `CREATEROLE`, then `GRANT <role> TO <deploy login> WITH ADMIN TRUE,
  INHERIT FALSE, SET FALSE`, so the split's own `CREATE ROLE` finds it standing
  and the login can grant it on.

The readback, in `<db>` as the administrator:
`SELECT has_database_privilege('<owner>', current_database(), 'CREATE')`, and
`SELECT r.rolname, m.admin_option FROM pg_auth_members m JOIN pg_roles r ON
r.oid = m.roleid WHERE m.member = '<deploy login>'::regrole`, which lists
every role the split names with `admin_option` true.

## Grants

`controlTableGrants(roles)` renders the least-privilege `GRANT`s on these
tables; paste them into the app's `role-split.sql` (`DATA-05`) and pin them
with a test as the reference does
(`packages/capability/test/postgresql-reference.test.ts`). Each role holds only
what this package's statements run as that role:

| Table | `invocation` (connection, outside a unit) | each domain runtime role (inside its unit) | `drain` | `prune` |
| --- | --- | --- | --- | --- |
| `rate_limit_admit` | `SELECT, INSERT, DELETE` (a take prunes its key) | — | — | `SELECT (admitted_at), DELETE` |
| `budget_spend` | `SELECT, INSERT, UPDATE (amount)` | — | — | `SELECT (window_day), DELETE` |
| `budget_spend_micro` | `SELECT, INSERT, UPDATE (amount, budget_subject, chat_amount, background_amount)` | — | `SELECT, UPDATE (reported_amount)` | `SELECT (window_day), DELETE` |
| `spend_policy_cap` | `SELECT` | — | `SELECT, INSERT, DELETE, UPDATE (currency, amount)` | — |
| `spend_policy_revision` | — | — | `SELECT, INSERT, UPDATE (revision, confirmed_revision, synced_at)` | — |
| `idempotency_key` | `SELECT, INSERT, DELETE`, `UPDATE` of every non-key column (claim, release) | `SELECT` of the key, token and status, `UPDATE (status, output, unobserved, completed_at, lease_expires_at)` (`complete`) | — | `SELECT (ctid, status, completed_at, lease_expires_at), DELETE` |
| `audit_outbox` | `INSERT` | `INSERT` | `SELECT, DELETE, UPDATE (delivered_at, quarantined_at, quarantine_status, quarantine_count, redriven_at, settled_at, settle_reason, settle_correlation_id)` | — |

Every role also gets `USAGE` on the tables' schema. The drain runs the outbox
reader (`pending`, `markDelivered`, `markQuarantined`, `quarantineBacklog`,
`pruneDelivered`, and the operator's `listQuarantined` and
`redriveQuarantined`) and the spend feed, which reads the ledger, marks what
the kernel recorded and stores an enrolled app's policy; the prune role runs the
three prune functions below. Only the drain reads the outbox, and no role but
`invocation` reads a stored response.

A `role-split.sql` that pastes these as literal SQL adds, with migration
0004, `GRANT SELECT, INSERT ON TABLE runtime.budget_spend_micro` and
`GRANT UPDATE (amount) ON TABLE runtime.budget_spend_micro` to `invocation`,
and `GRANT SELECT (window_day)` and `GRANT DELETE` on it to `prune`;
without them every spend-capped call fails with permission denied.
conformance's `checkRoleSplit` reports a split that grants `budget_spend`
without them. With migration 0009 it widens `invocation`'s `UPDATE` on
`budget_spend_micro` to the owner columns and adds the drain's spend-feed grants
above; without them a spend-capped call for a user fails with permission
denied, and the drain logs `spend_feed_failed` and reports no spend.

## Change marks

The app's change marks are one table in the app's `changes` schema and one row
holding the prune watermark (`DATA-14`, `ARCH-21a`). The pipeline inserts, on
the capability's own unit, one mark per write or destructive invocation naming
its `resource_type`, and one more for each type it declares in `touches`; `xid` defaults to `pg_current_xact_id()` and `at` to
`now()`. A rolled-back write leaves none, and only the pipeline writes one: no
trigger, no `NOTIFY`.

`renderChangeMarksMigration({ schema? })` renders `<schema>.change_marks` and
`<schema>.change_mark_watermark` for the app's migrations directory, committed
as a numbered file (`DATA-03`); `changeMarksTables(schema)` names them. The
watermark row is seeded with the migration's `pg_current_xact_id()`.

**The cursor.** `createPgChangeMarks({ handleOf })` is the `ChangeMarkStore`.
`read` answers the marks whose `xid` is at or above the cursor and below its
own `pg_snapshot_xmin(pg_current_snapshot())`, and returns that xmin as the
next cursor. Every transaction below it has finished, so a transaction that
took its id early and committed late is still ahead of the cursor; a
long-running transaction holds the horizon back and delays updates, never
loses one. With no cursor it answers the current horizon and no type. A cursor
below the watermark answers every requested type, because the marks between
may have been pruned.

**The capability.** `defineListChanges({ watch, changes })` in
`@yourfriendaaron/capability` registers the app's `list_changes`, which is
offered on `rest` at `GET /v1/changes` and never on `mcp` or `cli`. Each watch
entry names a read capability's `required_scope`; `define()` refuses one that
names no read capability on that resource type, so the domain's list
capabilities register first. The app wires the same store as `ports.changeMarks`
so its writes leave the marks its read answers.

**The grants.** `changeMarksTableGrants({ writers, reader, prune })` renders
`role-split.sql`'s grants: each writing domain's runtime role inserts the
resource type and takes the id sequence's next value; the changes domain's
runtime role reads the cursor columns and the watermark; the prune role reads
`ctid`, `at` and `xid`, deletes, and raises the watermark. Every role also gets
`USAGE` on the schema.

## Search

The search domain owns one schema holding the search table and the
shared-keys table (`DATA-01`). An app that declares a searchable resource type
renders the schema into its own migrations directory and commits the file
(`DATA-03`); `migrations/` here never creates it, so an app without search
carries none of it.

```ts
writeFileSync("src/db/migrations/0007_search.sql", renderSearchMigration({ embeddingWidth: 1536 }));
```

| Parameter | Default | |
| --- | --- | --- |
| `embeddingWidth` | none | The embedder's vector width, fixed in the `embedding vector(n)` column. |
| `distance` | `cosine` | The embedder's distance: `cosine`, `l2` or `inner_product`. The vector index is built for it. |
| `schema` | `search` | The search domain's schema; `searchTables(schema)` names its tables. |
| `textSearchConfig` | `simple` | The configuration the keyword vector is built with; `simple` stems no language. |
| `vectorIndex` | `full` | What the vector index holds: `full`, `half` or `binary` (below). The app's `vectorLeg` takes the same value. |

The file needs a PostgreSQL carrying pgvector and `pg_trgm`: it runs
`CREATE EXTENSION IF NOT EXISTS` for both, which a migration owner that is no
superuser passes where the host has enabled them.

| Table | Holds |
| --- | --- |
| `search_entries` | One search entry per record, or per chunk of a long one: resource type, row id, chunk, governing resource, data class, title, card text, render data, deep link, the keyword vector derived from title and card text, the embedding with its model id (both empty until the embedding fill runs), `source_updated_at` and `deleted_at`. |
| `shared_keys` | Each record's shared keys, key kind and normalised value, hung off the record's first entry and removed with it. |
| `resource_types` | Which domain runtime role owns each searchable resource type. The row-level security reads it; the migration owner alone writes it. |
| `search_entries_read`, `shared_keys_read` | Views of the two tables, for the search domain's ranked read. |

Indexed: the record (`resource_type, row_id, chunk`, unique), the keyword
vector (GIN), the title by trigram (GIN, `pg_trgm`), the governing resource,
the resource type with `source_updated_at` and `id` (the keyword leg's
newest-first read; a search migration rendered without it takes it as a new
no-transaction migration, `CREATE INDEX CONCURRENTLY IF NOT EXISTS
idx_search_entries_recency ON search.search_entries (resource_type,
source_updated_at, id)`, so the build never blocks writes, and answers
the same without it, slower for a word most entries carry), a shared key by kind and value (the primary key), the foreign key, and the
columns the policies join, and the model id with the resource type, which is
how the embedding fill finds what it owes. The embedding carries an HNSW index
of the distance's operator class, with pgvector's defaults, up to 2,000
dimensions (`MAX_INDEXED_EMBEDDING_WIDTH`), which is the widest `vector` that
index takes. A wider column is rendered with no vector index: the vector leg
then reads the entries the caller may see and sorts them, which is the exact
answer and costs a caller who may see much of a large table a sort of all of
it.

An app whose index outgrows its memory opts into a smaller one on the same
`embedding vector(n)` column; the row keeps full precision and no column is
retyped. Each kind is an expression index, and `vectorLeg` orders by the same
expression, so the planner walks it.

| `vectorIndex` | Index (`VECTOR_INDEX_NAME`) | Widest (`MAX_INDEXED_WIDTH`) | Size |
| --- | --- | --- | --- |
| `full` | `idx_search_entries_embedding`: `embedding vector_cosine_ops` (or the distance's class) | 2,000 | 1 |
| `half` | `idx_search_entries_embedding_half`: `(embedding::halfvec(n)) halfvec_cosine_ops` | 4,000 | about 1/2 |
| `binary` | `idx_search_entries_embedding_binary`: `(binary_quantize(embedding)::bit(n)) bit_hamming_ops` | 16,000 | about 1/32 of the vectors |

The first install renders the index with a plain `CREATE INDEX`, on a table
that is still empty. An app already running changes kind by two forward
migrations (`DATA-04`), each a no-transaction file (its first line
`NO_TRANSACTION_MARKER`) built concurrently, so no write waits on either.
`renderVectorIndexSwitch({ embeddingWidth, distance, vectorIndex, replacing, vectorSchema })`
renders both, and throws where the width passes the new kind's widest. `build`
names pgvector's operator class, types and functions in `vectorSchema`, the
schema the extension is installed in (default `public`, as `vectorLeg` takes
it), so it runs under any `search_path`. The migration owner runs it and needs
`USAGE` on that schema: PostgreSQL resolves no name in a schema without it,
qualified or not, and a role split that revokes `public` from `PUBLIC` closes
it. `searchTableGrants({ ..., owner })` renders that grant.

1. `build`, `CREATE INDEX CONCURRENTLY IF NOT EXISTS` of the new kind, taken
   while `vectorLeg` is still bound with the old kind. Both indexes then exist.
2. The deploy that binds `vectorLeg` with the new kind; it walks the new index
   from its first call.
3. `drop`, `DROP INDEX CONCURRENTLY IF EXISTS` of the old kind, taken in a
   later migration after that deploy.

```ts
const { build, drop } = renderVectorIndexSwitch({ embeddingWidth: 1536, vectorIndex: "half", replacing: "full" });
writeFileSync("src/db/migrations/0012_vector_index_half.sql", build);
// After the deploy that binds vectorLeg({ ...embedder, vectorIndex: "half" }):
writeFileSync("src/db/migrations/0013_drop_vector_index_full.sql", drop);
```

Each kind's index has its own name, so the leg the app runs has its index at
every step, and a failed build is dropped and built again on the next run (see
"No-transaction files" above). Take a kind only on the app's own golden set
and a recall measurement: `contracts/guides/scale.md` V1 and V3 give the
signal for each.

`createPgSearchProjection({ handleOf })` writes on the unit's handle, so a
record's entries and keys commit or roll back with the record's own write
(`DATA-14`) and no connection is held (`ARCH-21`):

| Call | Does |
| --- | --- |
| `project(tx, entry)` | Writes the record's entries and shared keys as given. With `chunks`, each chunk is one entry whose text is the card followed by the chunk. Entries and keys the record no longer has are removed, and a soft-deleted record is live again. |
| `markDeleted(tx, record)` | The soft delete: stamps `deleted_at` on every entry of the record. |
| `remove(tx, record)` | The hard delete (`DATA-20`): removes the record's entries, with their embeddings, and its shared keys. |

Each call reports itself on the unit it ran on (`recordSearchWrite`). The
pipeline refuses, with `500` and a rollback, a write on a searchable resource
type whose handler returns with no such report on its own unit (`CAP-20`): a
write on a pool, or one a capability reached through `ctx.invoke` makes on
its unit, does not count. A run that owes none, because it changes nothing a
card, a shared key or a chunk is rendered from, says so with
`ctx.searchWriteNotOwed("<code>")`, and the code lands on its audit row.

An embedding describes the card text it was computed from. A trigger on the
table empties the embedding and model id of an entry whose card text changed,
so the writer reads neither. The trigger names no operator of the vector type
and so runs under any `search_path`.

`searchTableGrants({ search, domains, embeddings })` renders the statements for the app's
`role-split.sql`, beside `controlTableGrants`: the grants, then the rows of
`resource_types`. Each of `domains` is `{ role, resource_types }`: a domain's
runtime role and the searchable resource types it declares. Every statement is
safe to repeat, so the runner's re-application on every run leaves
`resource_types` saying exactly what `domains` says. Every role gets `USAGE`
on the schema and `SELECT` on `resource_types`, a domain runtime role by
column: the search domain's role alone holds a whole-table `SELECT` in the
schema (`DATA-05a`).

| Table | the search domain's runtime role | each domain runtime role (inside its unit) |
| --- | --- | --- |
| `search_entries` | `SELECT` | `SELECT (id, resource_type, row_id, chunk)`, `INSERT` of the columns `project` writes, `UPDATE` of the same content columns and `deleted_at`, `DELETE` |
| `shared_keys` | `SELECT` | `SELECT (search_entry_id)`, `INSERT`, `DELETE` |
| `search_entries_read`, `shared_keys_read` (views) | `SELECT` | none |

Row-level security on the three tables narrows those grants to rows. It is
enabled and not forced: the migration owner owns the tables and is never a
unit's role, and every runtime role is bound because none is the owner.

| Role | Reaches |
| --- | --- |
| a domain runtime role | The entries whose resource type `resource_types` gives it, the shared keys hanging off those entries, and its own rows of `resource_types`. No other row is visible to it: a read, update or delete of another domain's entry or key affects no row. An insert of an entry under a resource type it does not own, or of a key against an entry it does not own, is refused by the policy before any index is consulted, so the refusal is the same whether or not the row exists. |
| the search domain's runtime role | Every row of `search_entries` and `shared_keys`, as the one role granted `SELECT` on each whole table. It writes nothing, unless the app binds an embedder: then it updates the `embedding` and `model_id` of any entry, as the one role granted `UPDATE` on those two columns, and no other column. |

The search role's ranked read goes through two views, `search_entries_read`
and `shared_keys_read`, on which it alone holds `SELECT`. A view reads as its
owner, the migration owner, whom row-level security does not bind, so the
read carries no policy test. A policy test, even one that admits every row,
stands before the full-text and trigram operators and keeps the planner from
their indexes.

On its own rows a domain runtime role locates entries by resource type, row id
and chunk. It reads no title, card text, render data, embedding or shared-key
value, and writes no embedding or model id. A resource type no role is named
for is projected by nobody.

### The ports these bind

`@yourfriendaaron/capability` declares the search ports and this package binds
them; the types of both sides are that package's, re-exported here.

| Port | Binding |
| --- | --- |
| `SearchProjectionPort` | `createPgSearchProjection({ handleOf })` |
| `SearchPort` | `createPgSearch({ handleOf, legs })`; `legs` is also what it reports as `port.legs` |
| `KeywordScorer` | `keywordLeg()`, the built-in full-text binding; a ranking leg over an index the host carries is another |
| `Embedder` | none: the app binds its own model client or local model, mapping `ctx.role` (`"query"` or `"document"`) to its provider's input type where it has one. `createTestEmbedder` (`@yourfriendaaron/capability/testing`) stands in for every test tier |
| `EmbeddingFillPort` | `createPgEmbeddingFill({ handleOf })` |

Each call takes the unit as `{ handle }`, which a unit of work is and which a
handler makes from `ctx.db`. A domain declares each searchable resource type
once with `searchResourceType(...)`; its `entry(record)` is what a write
capability hands to `project`, and `defineSearch({ resource_types, search })`
defines the app's one search over the same declarations (`CAP-20`):

```ts
const firm = searchResourceType<Firm>({ resource_type, read_scope, data_class, row_id, updated_at, card, deep_link, shared_keys });
await projection.project({ handle: ctx.db }, firm.entry(record)); // in the write capability's handler
export const search = defineSearch({ resource_types: [firm], search: createPgSearch({ handleOf: pgHandleOf }) });
```

### The ranked read

`createPgSearch({ handleOf })` reads on the unit's handle, as the search
domain's runtime role, in one statement:

```ts
const page = await search.search(tx, { text, resource_types, shared_keys, page, page_size }, caller);
// { items, page, page_size, more }
```

`caller` is what the pipeline knows: `effective_sub`, `bypass` (the caller
holds `<app>:visibility.bypass`) and `readable`, one `{ resource_type,
visibility? }` for each resource type whose read scope the caller holds. The
caller of `search` works `readable` out from the scopes; nothing of a type
outside it is returned, whatever `resource_types` asks for. `visibility` is
`{ resource, relationships }` where the app has activated visibility for the
type: the governing resource type as `project` wrote it, and where each
admitting relation's rows live.

| `SearchRelationship` | |
| --- | --- |
| `table` | Schema-qualified: a membership table, or the resource's own table for an owner column. |
| `resource_column` | The governing resource's id, compared as text. |
| `subject_column` | The principal's `sub`. |
| `subject_type` | The subject column's type: `text` (default), `uuid` or `bigint`. The `sub` is compared as that type, so the column's index answers. A `sub` that cannot be a value of it has no row there: the relationship admits nothing for that caller and the call still answers from what else the caller may read. |
| `where` | For a generic relationships table: each text column named and the values a row may hold in it. |
| `revoked_column` | A column that is null while the relationship holds. |

The permission is part of every read of the search table inside the
statement, never a filter over candidates (`AUTHZ-06`). An entry is read only
when its resource type is readable and, where the type carries `visibility`,
a row of one of its relationships links the effective principal to the
entry's governing resource. A bypass holder passes the relationship test and
never the resource-type test. An entry of such a type with no governing
resource, or a type with no relationship named, is a bypass holder's alone.
The relationship rows are read in the statement's own snapshot, so nothing
about a permission is kept on an entry and a removed membership hides its
entries on the next call. A soft-deleted entry is read by nothing, by text or
by shared key.

`searchTableGrants({ search, domains, relationships, trigramSchema })` grants
the search role `USAGE` on each relationship table's schema and `SELECT` on
the columns named above, and nothing else of a domain (`DATA-01`). It also
grants the search role `USAGE` on `trigramSchema`, the schema `pg_trgm` is
installed in (default `public`, as `keywordLeg` takes it): the keyword leg
names the extension's operator and function there, and a role split that
revokes `public` from `PUBLIC` closes it to every role. That grant reaches no
table. Given `owner`, the app's migration owner, it grants the owner `USAGE`
on the schema `vector` is installed in (`embeddings.vectorSchema`, default
`public`), where a vector index switch names pgvector's names, and nothing
else. A relationship table under
row-level security is read under the settings the pipeline's visibility
session wrote on the unit (`DATA-21`): its policy decides what the search role
sees of it. Index the subject column (`DATA-10`).

The order:

1. A record carrying one of `shared_keys`, whether or not the text matches it.
   Its match reason is `shared_key`.
2. The record's tier, the highest any scoring leg gives it (`ScoredLegSql.tier`).
   The keyword leg's tiers are `KEYWORD_TIER`: the title is the text (4), the
   title or one of its words starts with the text (3), the title holds the
   text or every word of it (2), the card holds every word (1), and the title
   only lies near the text as typed (0), where an ordered leg's records, a
   record carrying a shared key alone and an untiered leg's records stand. So
   a title match stays above a record that only mentions it, whatever their
   ages, and a record holding every word typed stays above a likeness.
3. The fused rank, decayed by the record's age: a record's rank halves every
   `recencyHalfLifeDays` (default 1825) of `source_updated_at`.
4. The record's resource type, then its row id.

The order is a function of the rows alone, so the same call over the same
rows returns the same order. A record with several chunk entries appears
once, as its best-ranked chunk.

A ranking leg (`RankingLeg`) renders SQL expressions over one entry, in one
of two shapes. A leg that matches some entries renders `match`, `score` and
`reason`: per permission branch the port reads the newest 2,000 permitted
matches (`SCORED_CANDIDATE_CUT`), and the newest 2,000 of each of the leg's
`strong` matches, the permission in the same SELECT as the order and the
limit. It scores only those, takes the best 200 records
(`SEARCH_CANDIDATE_CEILING`) by a bounded sort and ranks them; records equal
in score share a position, and the more recent are kept first. Where a leg
matches no more than 2,000 permitted entries its order is exact. Where a word
is in more cards than that, an older record is scored when it is among the
newest 2,000 strong matches: the keyword leg's strong matches are the title's
words, and the title holding the text or typed inexactly, so a firm whose
name is the word stays above the newer records that only mention it. The
tiers order the records these reads score: an older title match beyond every
cut is not scored. The migration's
`idx_search_entries_recency` index (`resource_type, source_updated_at, id`)
serves the newest-first read. A leg that orders every entry
it can renders `among`, `distance` and `reason` (`OrderedLegSql`): the port
reads the permitted entries nearest first and stops at 200. The legs in
`legs` are fused by rank position: position `p` in a leg adds
`weight / (rankConstant + p)` to the record's rank, so one leg's scores never
meet another's. `rankConstant` is 0 unless the app sets another, and a leg's
`weight` is 1 unless the leg says otherwise. A leg's positions are read by
tier first, then score. A record's match reason is the one its best-placed leg gave. The
default is the keyword leg alone, `keywordLeg({ textSearchConfig,
trigramSchema })`: `websearch_to_tsquery` over the keyword vector, the title
holding the text or every word of it (each word holding a run of
`TITLE_SUBSTRING_MIN_LENGTH`, 3, letters or digits, up to five, in any order,
pattern characters read as themselves) (reason `keyword`), and trigram
similarity of the whole title or of one of its words for a name typed
inexactly (reason `trigram`), so a mistyped last name finds the contact.
Within a tier the score adds 1000 for the exact title, 100 for its start, 50
for a word's start, 10 for holding the text, 10 for holding every word, the
trigram similarity times 50, 5 for the text's words in the title, and the
text rank. Text with no letter or digit ranks nothing. The database decides
the rest by its own character table, in the same statement: text it finds no
trigram in, such as number signs (² or ①) or a letter newer than its Unicode
tables, is never read by trigram, and a title pattern needs three letters or
digits in a row by that table; such text matches by its words alone. The
search table needs a UTF-8 character type, under which `pg_trgm` takes a
trigram from every letter it knows. `textSearchConfig` is the one the migration was
rendered with, and `trigramSchema` is the schema `pg_trgm` is installed in
(default `public`). Text with nothing in it ranks nothing, so a call with
`shared_keys` alone returns the records carrying them.

A call with `typing_ahead: true` carries a fragment still being typed. The
keyword leg then matches by `to_tsquery`: every word but the last as a whole
word and the last as the start of one (`:*`), each a quoted operand the port
binds, so nothing typed is an operator. The keyword vector's GIN index
answers the prefix as a partial match, and the title and trigram matches
stand as for any search. A leg that orders by an embedding is not asked and none of its
settings is written. The permission, the 200-record ceiling, the order and
the page are those of any search.

### The vector leg

`vectorLeg(embedder)` is the second leg: the live entries the caller may see
that carry an embedding of the embedder's model, nearest the text's embedding
first (reason `meaning`). It takes the embedder's `model_id`, `width` and
`distance`, the schema `vector` is installed in (`vectorSchema`, default
`public`), a `weight`, a `maxDistance`, the kind of index the migration was
rendered with (`vectorIndex`, default `full`) and, with a binary index, how
many `candidates` each walk keeps (`DEFAULT_BINARY_CANDIDATES`, 2,000, up to
`MAX_BINARY_CANDIDATES`, 10,000).

```ts
const search = createPgSearch({ handleOf: pgHandleOf, legs: [keywordLeg(), vectorLeg(embedder)] });
```

- **The embedding arrives with the call.** `search(tx, { text, embedding })`:
  `defineSearch` embeds the text once per call where an embedder is bound and
  hands the port `{ model_id, vector }`. On a call that carries none the leg
  ranks nothing and the other legs answer.
- **The statement.** The permission stands in the same `SELECT` as
  `e.embedding <=> $q AS distance ... ORDER BY distance LIMIT 200`, once per
  branch of the permission, with nothing else in that order; an outer `ORDER BY distance, id` puts the
  page in order. The plan is never forced: for a caller who may see little
  the planner reads that caller's entries and sorts them, and for one who may
  see much it walks the index. In the same statement each branch carries an
  exact read of its permitted entries, ordered by `(distance) + 0` so no index
  serves it, which runs only when the walk returned fewer than 200 entries and
  fewer than the branch admits (counted up to 200), and reads nothing the walk
  already holds. A walk that comes back full runs no exact read. Before the
  statement the port writes
  `VECTOR_SCAN_SETTINGS` for the transaction with `set_config(name, value,
  true)`, as the search role: `hnsw.iterative_scan = relaxed_order`,
  `hnsw.max_scan_tuples = 100000`, `hnsw.scan_mem_multiplier = 8`.
- **Half precision.** With `vectorIndex: "half"` the walk orders by
  `e.embedding::halfvec(n) <=> $q::halfvec(n)`, the index's expression, and
  keeps 200; the scan settings are `VECTOR_SCAN_SETTINGS`. The distance it
  returns, the one `maxDistance` holds and the fusion orders by, is full
  precision, and so is the exact read.
- **Binary quantization with a re-rank.** With `vectorIndex: "binary"` the walk
  orders by `binary_quantize(e.embedding)::bit(n) <~> binary_quantize($q)::bit(n)`
  and keeps `candidates`, the permission in the same `SELECT`; the leg then
  orders those by full-precision distance and keeps 200, in the same
  statement. The exact read runs when the walk kept fewer than `candidates`
  and fewer than the branch admits, and is full precision. The settings add
  `hnsw.ef_search` at the candidates, up to pgvector's 1,000
  (`vectorScanSettings("binary")`). `maxDistance` holds the full-precision
  distance, never a Hamming one. Identical codes are commoner than identical
  vectors, so the exact read runs more often; codes under width 768 are
  coarse, so measure recall on the app's own model first.
- **Two models.** An entry carries the id of the model that made its vector,
  and the leg reads its own model's entries alone, by a filter on the scan.
  One index holds every model's vectors, so a change to a model of the same
  width needs no migration: the app binds the new embedder, the fill replaces
  the vectors run by run, and until then the scan reads on past the other
  model's entries. A change of width is a migration.
- **Weight.** `DEFAULT_VECTOR_LEG_WEIGHT` is 0.05: the vector leg orders what
  the keyword leg is silent on and breaks its ties, and does not overturn its
  first place. A record first in the vector leg alone ranks as one twentieth
  in the keyword leg alone.
- **`maxDistance`.** Without it every embedded entry the caller may see is a
  candidate of every search, the unrelated ones last. The figure belongs to
  the model, so an app sets it from its golden set.
- A record with several chunk entries appears once, as its nearest chunk, and
  a soft-deleted entry is never read.
- **Identical vectors.** Where the planner walks the index and several hundred
  entries the caller may not see hold one identical vector nearer the text
  than the caller's own, the walk ends among them whatever the settings:
  pgvector's index links such entries only to each other. The walk then comes
  back short, the exact read runs, and the page is full and the caller's. That
  call pays for a read of every permitted entry of the bound model, sorted.

### The embedding fill

`createPgEmbeddingFill({ handleOf, width })` is the fill's side of the search
table, for `defineEmbeddingFill` (`@yourfriendaaron/capability`), the operator
capability a scheduled job invokes. Both calls run on the unit of the search
domain, as its runtime role, under `searchTableGrants({ ..., embeddings: {} })`:

| | |
| --- | --- |
| `pending(tx, { model_id, resource_types, limit, after })` | Live entries of those resource types that carry no embedding of the model, lowest id first, at most `limit` (to 500), past the id `after` where one is given. An entry of any other type is never read, which is how a `restricted` type with no recorded decision stays out. |
| `store(tx, { model_id, entries })` | Writes each vector and the model id, only where the entry is live and still holds the card text read. Returns how many it wrote. |

`width`, where it is given, is the bound embedder's width as the search
migration was rendered with: `store` refuses a vector of any other width with
a named error before it sends a statement, rather than the server's raw cast
failure. Without it no width is checked.

An entry is findable by keyword from its commit and by meaning after the
fill's next run. A card that changes between the fill's read and its write
keeps no embedding, and the next run reads it again. What is embedded is the
entry's card text.

One invocation embeds its batch in one call. Where that call fails it embeds
each entry in a call of its own, writes those that succeed and counts the
rest as skipped; it answers with the last id it read, which the job hands the
next batch as `after`, so an entry the embedder refuses does not hold the
entries behind it. A call that passes `embed_wait_ms` (default 30 seconds) is
not tried again in that run. A refusal for money or rate, or an abort, fails
the invocation.

The page is cut from the first 200 records of the order, after the
permission: a caller who may see a small part of the table still gets a full
page. `more` says whether another permitted record lies inside those 200. No
total is counted (`API-10`). `page_size` is from 1 to 200.

## Notifications

The notifications domain owns one schema holding the notifications table and
the preferences user table (`DATA-01`, `NTF-03`, `NTF-06`). An app that stages
a notification renders the schema into its own migrations directory and
commits the file (`DATA-03`); `migrations/` here never creates it.

```ts
writeFileSync("src/db/migrations/0008_notifications.sql", renderNotificationsMigration());
```

`schema` (default `notifications`) is its one parameter;
`notificationsTables(schema)` names its tables.

An app whose committed notifications migration came from a release before
4.0 renders `renderNotificationsEnvelopeMigration({ schema? })` into the same
schema and commits it as its next numbered migration: it adds `envelope_id`
and `agent_sub`, the `held` status and held rows in the owed index, so the
table matches a fresh render. It then pastes `notificationTableGrants` into
`role-split.sql` again, whose staging `INSERT` names the two columns.

| Table | Holds |
| --- | --- |
| `notifications` | One row per staged notification: recipient `sub`, kind, staging capability, origin `sub`, acting `sub` and `correlation_id` (`IDN-07`), the subject record's type and id, typed parameters, the idempotency key, `staged_at`, `expires_at`, `status` (staged `pending`), `attempt_count`, `next_attempt_at` and `retry_from` (both set to `staged_at` on insert), `outcome_at` and the provider's `refusal_status`, and for a row an agent invocation staged its `envelope_id` and that envelope's `agent_sub` (`NTF-08b`). Never an address (`NTF-01`). |
| `preferences` | One row per (`user_sub`, `kind`) a user set, with `opted_out` (`IDN-08`). |

`outcome_at` is set exactly when `status` is a final outcome
(`NOTIFICATION_FINAL_STATUSES`: `sent`, `suppressed`, `undeliverable`,
`expired`, `failed`), which a check constraint holds; a `quarantined`,
`indeterminate` or `held` row has none, so the prune never removes it. Indexed:
(`kind`, `idempotency_key`), unique, the arbiter of a repeat; the rows owed
(`next_attempt_at, id` where `pending`, `indeterminate` or `held`), the drain's read;
`outcome_at` where set, the prune's; (`recipient_sub`, `outcome_at`) where
`sent`, the drain's limit windows; `status` where `quarantined` or
`undeliverable`, the drain's backlogs; `recipient_sub`, erasure's; and the
subject record, the status read's.

| Call | Runs as | Does |
| --- | --- | --- |
| `createPgNotificationStaging(config).stage(tx, notification)` | the staging domain's runtime role, on its unit | Reports the staging (`recordNotificationStaged`), parses the parameters against the kind, and inserts with `ON CONFLICT DO NOTHING`, so the row commits or rolls back with the business write and a repeat key adds none. The statement names no conflict target, which would need `SELECT` on the key. |
| `createPgNotificationPreferences(config)` `.list(tx, caller)`, `.set(tx, caller, { kind, opted_out })` | the notifications domain's role, on a unit of the `notifications` domain under the visibility session | Reads and sets only `caller.acting_for.sub`'s rows; no call names another subject (`NTF-06`), and the preferences' row-level policy holds the role to the session's subject behind it. A unit whose session set no subject is refused before the statement, naming the session (`subjectSetting`, default `app.effective_sub`). A `required` kind is the drain's to apply. |
| `createPgNotificationStatus(config).read(tx, record)` | the notifications domain's role | A subject record's notifications, oldest first: kind, recipient, status, attempts and times; no parameters and no origin (`NTF-08a`). |
| `eraseNotificationSubject({ handleOf, role, tables? }, tx, sub)` | `role`, the prune role, assumed in the erasure capability's unit for its two deletes and given back after them | Hard-deletes every notification addressed to `sub` and every preference `sub` set (`DATA-20`, `NTF-09`). |
| `pruneNotifications(config, { retain_days, batch_size, max_rows })` | the prune role, outside a transaction | Deletes rows whose final outcome is older than `retain_days` (default 30) in bounded batches ("Pruning"). |

`notificationTableGrants({ notifications, reader, domains, drain, prune })` renders
the grants for the app's `role-split.sql` (`DATA-05a`):

| Table | each staging domain's role | `notifications` | `reader` | `drain` | `prune` |
| --- | --- | --- | --- | --- | --- |
| `notifications` | `INSERT` of the staging columns | `SELECT` of the status columns | `SELECT` of the status columns | `SELECT`, `UPDATE (status, attempt_count, next_attempt_at, retry_from, outcome_at, refusal_status)` | `SELECT (ctid, outcome_at, recipient_sub), DELETE` |
| `preferences` | — | `SELECT, INSERT, UPDATE (opted_out, updated_at)` | `SELECT` | `SELECT` | `SELECT (user_sub), DELETE` |

`reader` is the notifications domain's read-only role (`DATA-05`). A staging
domain reads no row, its own included; the drain alone reads a row's
parameters and origin. Every role also gets `USAGE` on the schema.

The preferences are under a row-level policy (`renderNotificationPreferencesPolicyMigration`, which `renderNotificationsMigration` ends with): the `notifications` and `reader` roles read, insert and update only the rows of the subject the visibility session set, or any row under its bypass, so an app that offers preferences wires `ports.visibilitySession`. The drain, which records outcomes, reads every recipient's opt-outs, and the prune, the one role deleting a preference, erases a subject. No staging domain's role holds a grant on the preferences, and `roleFor` gives a unit of the `notifications` domain the `notifications` role, or `reader` when it reads. An app whose notifications migration predates the policy commits `renderNotificationPreferencesPolicyMigration({ schema })` as its next migration.

## The notification drain

`createNotificationDrain` of `@yourfriendaaron/capability` delivers; this
package holds its store. The app's `deliver_notifications` capability, which
its scheduled job invokes under the app's service principal (`ARCH-23`), builds
the drain in its handler and passes `ctx.auditExtra`, so the run's counts land
on its one audit row (`CONN-07`):

```ts
const store = createPgNotificationDrainStore({ client: drainRoleConnection });
const drain = createNotificationDrain({ store, provider, addresses, kinds, origin, logger, now });
const report = await drain({ correlation_id: ctx.correlation_id, auditExtra: ctx.auditExtra });
```

| Call | Runs as | Does |
| --- | --- | --- |
| `createPgNotificationDrainStore(config)` | the drain role, outside a transaction | `claimDue` takes due rows with `FOR UPDATE SKIP LOCKED` and moves their `next_attempt_at` to a lease in one statement, so overlapping runs never share a row (`ARCH-22g`); `sendsSince` counts each (recipient, kind)'s sends in the limit window; `optedOut` reads the preferences; `record` writes an outcome only on a row still owed; `backlog` reads the oldest owed row and the quarantine and undeliverable counts (`OBS-11`). |
| `listQuarantinedNotifications(config)` | the drain role | The quarantined rows, oldest first: ids, kind, recipient, refusal status, attempts and staging time, never parameters (`NTF-10`). |
| `redriveQuarantinedNotifications(config, { ids } \| { all: true })` | the drain role, by an operator | Releases quarantined rows to the next run under their own key and restarts their retry horizon (`retry_from`); expiry stays the outer bound, and a row still refused is quarantined again. |

The drain sends nothing between a claim and its record but the one send, and
holds no transaction across it. A run that dies after a send leaves the row
claimed; when the lease ends the next run sends it again under the same
provider key, which the provider deduplicates where it offers that (`ERR-12`).

## Audit quarantine

A row the kernel refuses for its content (`AuditEnvelopeRefused`) is set aside
in place by `markQuarantined`: `quarantined_at`, `quarantine_status` (the
kernel's status) and `quarantine_count` are set, the envelope is untouched,
and `pending` skips it (`AUD-10`). After the cause is fixed, the operator lists
the backlog with `listQuarantined` (identifiers, status and times only: an
action or correlation id that does not fit an identifier lists as empty, and a
status the row does not hold as an HTTP status lists as `null`) and
releases rows with `redriveQuarantined({ ids })` or `({ all: true })`, which
stamps `redriven_at`; the next drain run offers them in staging order, and a
row still refused is quarantined again and counted. `pruneDelivered` never
removes a quarantined row: it is undelivered.

A row the kernel can never accept (its envelope is immutable, so a re-drive
is refused again) is settled with `settleQuarantinedAuditRows({ client,
table, kernelIssuer, serviceToken, logger, ids, reason })` under the drain
role, the service token holding `kernel:audit.settle`; `table` defaults to
`RUNTIME_PG_TABLES.audit_outbox`, as `drainAuditOutboxToKernel`'s does.
`reason` is a reference, a ticket or bead id. For each named row still
quarantined, oldest first, the kernel's `settle_audit_quarantine` records the
settlement in its log first, under the service principal's own app binding,
one row naming the row's id, app, action, correlation id, staging time and
refusal status; then the outbox sets `settled_at`, `settle_reason` and
`settle_correlation_id` (the kernel row's correlation id). A field the
refused envelope cannot fill (missing, not a string, or over 256 characters)
is sent empty and recorded as `null`, so a malformed row settles too. The row
is kept as it was, quarantined and undelivered; it leaves `quarantineBacklog`,
`listQuarantined` and the re-drive, and nothing prunes it.

Each call carries a digest of the settlement it asks for (the body: the row's
fields, its refusal status and `reason`) as its `Idempotency-Key` and is
retried once on the path. A repeat, or a re-run after a crash between the two
steps, asks for the same settlement and gets the kernel's first record back,
and the row is marked with it. A re-run after the row's refusal status changed
(re-driven and refused again) or under another `reason` asks for another
settlement and gets a new kernel record, never a 409. A row whose refusal
status is missing or not an HTTP status, or whose id is over 256 characters,
is reported `unsettled` with no kernel call (`status_unreadable`,
`row_id_unfit`) and the run goes on. The run stops at the first row the kernel
does not record and reports it with the rest as `unsettled`. A row that
changed between the read and the mark is reported apart: re-driven, it is
`unsettled` (`released_before_mark`); settled by a concurrent run, it is
`not_quarantined` (`settled_concurrently`). Each settled row logs
`audit_outbox_settled`, a stop or skip `audit_outbox_settle_stopped`. A field
of the refused envelope (its id, action or correlation id) reaches any log
line, the kernel call's own `outbound_call_*` lines included, only where it
fits an identifier: the call is tagged with the row's correlation id where it
fits, else with its id where that fits, else untagged.

## Pruning

Run these from a scheduled job; none changes an answer a port gives:
`pruneIdempotencyKeys`, `pruneRateLimitAdmits`, `pruneBudgetSpend`
(`retain_days`, the last that many UTC days with today, or `retain_months`,
every day from the UTC date that many calendar months back) under the prune
role, `pruneChangeMarks` (`retain_hours`, default a day) on the app's change
marks, and the outbox reader's `pruneDelivered` under the drain role. Spend's
cutoff is a UTC date and strictly less-than, so the day on it survives. Each
reads its instant from the config's `now`, so a daily run passes its own.

`pruneDelivered`, `pruneIdempotencyKeys`, `pruneNotifications` and
`pruneChangeMarks` delete in bounded batches
(`PruneBatchOptions`), so a large backlog never runs as one long transaction
that holds back vacuum or outlasts the job's tick (`ARCH-21`). Each batch is
one `DELETE` of at most `batch_size` rows (default 1000), located by `ctid`
from a read of the retention predicate's partial index, oldest first:

| Prune | Predicate | Index (`0003_prune_indexes.sql`) |
| --- | --- | --- |
| `pruneDelivered` | `delivered_at <= cutoff` | `idx_audit_outbox_delivered (delivered_at) WHERE delivered_at IS NOT NULL` |
| `pruneIdempotencyKeys`, completed | `status = 'completed' AND completed_at <= cutoff` | `idx_idempotency_key_completed (completed_at) WHERE status = 'completed'` |
| `pruneIdempotencyKeys`, dead claims | `status = 'in_flight' AND lease_expires_at <= cutoff` | `idx_idempotency_key_lease (lease_expires_at) WHERE status = 'in_flight'` |
| `pruneNotifications` | `outcome_at <= cutoff` | `idx_notifications_outcome (outcome_at) WHERE outcome_at IS NOT NULL` (the rendered notifications migration) |
| `pruneChangeMarks` | `at <= cutoff AND xid < horizon`, with the watermark raised in the same statement | `idx_change_marks_at (at)` (the rendered change-marks migration) |

A call loops until a batch comes back short or it has removed `max_rows`
(default 1,000,000), and returns the rows removed; a call that returns
`max_rows` may have left older rows for the next run, so size it to the
backlog one tick can clear. Run them on a connection outside a transaction,
so each batch commits on its own. The `DELETE` repeats the predicate beside
the `ctid` match, so a row a concurrent claim or drain changed after the read
is left alone. The prune role reads `ctid` on `idempotency_key` for this, and
no other column beyond the predicate's.

`pruneIdempotencyKeys` is what bounds the stored response of an erased record
(`DATA-20`). A hard delete does not reach `idempotency_key`: the response of
the keyed write that made the record stays in `output`, and a repeat of that
request inside `retention_seconds` is answered with it. Past retention no
repeat is answered with it, and the row stays until the key is claimed again
or the prune deletes it. An app that hard-deletes therefore schedules
`pruneIdempotencyKeys`, with the `retention_seconds` its store was made with,
and its deletion procedure states the window: retention, plus the job's
period, jitter and one missed run (`ARCH-22a`). `retention_seconds` has a
floor of 24 hours and no ceiling, so the window is the one the app states.
The reference job is
`packages/capability/src/examples/cross-domain-briefing/jobs/prune-idempotency.ts`.

## Stored files

A domain that stores files keeps their rows in its own files table
(`DATA-23`); the objects live in the app's bucket under `<domain>/`, through
the capability package's `ObjectStore` port.

**The table.** `renderFilesMigration({ domain, schema?, visibility?, open? })`
renders `<schema>.files` for the app's migrations directory, committed as a
numbered file. Each row holds the governing record (type and id), the object
key, the declared and sniffed types, the declared byte size, the sender's
filename, the state, the data class and `created_at`, `updated_at`,
`deleted_at`. The key, size, state and class are held by check constraints;
`object_key` is unique and in byte order, as the store lists keys.
`filesTableGrants({ runtime, read_only }, filesTable(schema))` renders the
domain roles' grants for `role-split.sql`.

**Visibility.** Where the app activates visibility for the files' governing
records, pass `visibility` as the search read is given it (each governing
resource type and its relationships) and `open` for governing types under
none. The table is then under row-level security: a row is reached where a
relationship row links the effective principal to its governing record, read
in the same statement, or under the bypass, for every command (`DATA-21`).
Without `visibility` the read scope alone admits a file. The DATA-21a check
(`checkRowLevelSecurity`) owes `<domain>.files` wherever a capability declares
visibility and a file kind.

**The state queries.** `createPgStoredFiles({ domain, handleOf, search? })`
runs on the unit's handle:

| Query | Does |
| --- | --- |
| `reserve` | Writes the row `reserved`; refuses a key `newObjectKey(domain)` did not draw, a size past the ceiling, a type with parameters. |
| `confirm` | `reserved` to `quarantined`, `ready` or `rejected`, with the sniffed type. |
| `mark` | A scan verdict: `quarantined` to `ready` or `blocked`. |
| `get` | A row not soft-deleted. |
| `forLink` | The link-issuing read: a `ready` row not soft-deleted. |
| `softDelete` | Stamps `deleted_at`, by id or for a governing record, and removes the files' search entries. |
| `erase` | Hard-deletes the rows and their search entries in the caller's unit; answers the object keys. |
| `prune` | One run of the domain's prune. |

No query deletes an object. `erase` and `prune` answer the keys; the caller
stages their deletion and `deleteStoredObjects(store, keys)` runs it after the
unit commits (`DATA-14`).

**The prune.** A scheduled job per domain invokes a capability whose handler
calls `prune` in its unit, under a principal holding the visibility bypass
where the table is under row-level security; without it the call refuses,
since every object would look orphaned. One run:

1. removes rows left `reserved` past `RESERVE_WINDOW_SECONDS`, and
   soft-deleted rows past `soft_deleted_retention_seconds`, in bounded batches
   through their partial indexes, answering their keys;
2. lists the domain's prefix a page at a time and reads the rows of the same
   keys by the unique index: an object with no row and older than the window
   is an orphan, whose key it answers;
3. marks `missing` a `ready` row whose key falls in a page's range unlisted,
   if it was ready before the listing began, and logs `stored_file_missing`
   at error level with the file's id alone. The row is never deleted.

The window is `STORED_FILE_PRUNE`'s: the 15-minute upload link, the
1-hour period, 5 minutes of jitter and one missed run, 2 hours 20 minutes
(`ARCH-22a`); `test/files.test.ts` holds the relation. A run lists the whole
prefix: a bucket too large for one run is a scaling step this module does
not take.

## Upload tickets

An app that declares file intake (`defineFileIntake`, `SEC-29`, `MCP-33`)
keeps its upload tickets and the file references they become in one table
of the domain that takes files in; an app that declares none renders
nothing.

`renderUploadTicketsMigration({ schema })` renders `<schema>.upload_tickets`
for the app's migrations directory, committed as a numbered file. Each row
holds the file reference, the ticket's SHA-256 (never the ticket; `NULL` on
a host file's row), the issuing principal, the kind, the declared name,
type, size and hash, the state (`issued`, `ready`, `refused`, `attached`),
the expiry, and the stored id, sniffed type and upload and attach times. The
hash is unique; check constraints hold the formats and that a row past its
upload names its type, and an attached one its stored id.
`uploadTicketsTableGrants({ runtime }, uploadTicketsTable(schema))` renders
the domain runtime role's grants for `role-split.sql`.
`createPgUploadTickets({ handleOf: pgHandleOf, table })` is the port
`createFileIntake` takes. Its `prune` deletes up to `limit` rows past use in
one statement, skipping locked rows: refused tickets once expired, unspent
ones 24 hours after expiry (a direct upload's object is written before its
ticket expires and may be resolved after), and references 24 hours after
their upload or attach. It answers the stored ids of references left
unattached, whose bytes `FileIntake.prune` removes through the app's store,
and every deleted row a ticket named, whose direct upload object it removes
through `direct.remove`; run it on an existing tick.

## Interactions

An app whose own agent is offered the interaction tools
(`defineInteractionTools`, `MCP-34`) keeps one row per interaction surface
it issued in a table of the domain whose agent asks; an app that offers
none renders nothing.

`renderInteractionsMigration({ schema })` renders `<schema>.interactions`
for the app's migrations directory, committed as a numbered file. Each row
holds the interaction id, the subject it was issued to, the conversation it
supersedes within, the interaction that issued it, its `spec` (the tool's
checked input, the surface composed for it, and what an answer may be),
the state (`issued`, `answered`, `superseded`), the issue and expiry times,
and the answer once given; a check holds that only an answered row carries
an answer. `interactionsTableGrants({ runtime }, interactionsTable(schema))`
renders the domain runtime role's grants for `role-split.sql`: whole-row
inserts, and updates to the state and answer columns alone, so what was
asked and whom it was asked of are never rewritten.
`createPgInteractions({ handleOf: pgHandleOf, table })` is the port
`defineInteractionTools` and `answerInteraction` take. Its `issued` lists a
subject's open rows in one context, over the partial index on open rows. Its `prune` deletes
up to `limit` rows whose expiry has passed, skipping locked rows; run it on
an existing tick.

## Transactions

For an app whose database lends one connection per unit (`PgDatabase`:
`query` for a statement that commits alone, `connect` for a held
connection):

- `beginTransaction(db)` opens a transaction on its own connection; its
  `commit` and `rollback` are exclusive and release the connection once, and
  a failed `BEGIN` releases it too. `inTransaction(db, fn)` commits on
  success and rolls back on a throw, for writes with no unit to ride
  (`AUD-10`).
- `enclosedIn(outer)` makes every unit on the returned database a savepoint
  inside the transaction `outer` holds, so an operator command's several
  invocations commit together or not at all when its owner ends `outer`. A
  unit's exact `BEGIN`, `COMMIT` and `ROLLBACK` become `SAVEPOINT`,
  `RELEASE` and `ROLLBACK TO`, and its own `savepoint` passes through; any
  other transaction control is refused, as is a unit ending out of order,
  and a connection released inside its savepoint rolls back to it.
- `connectionsOf(db)` hands such a database to `createPgDomainHandles` or the
  rate limiter. With `enclosedIn`, give the handles `openAt: "begin"`, so the
  savepoints are taken in the order the units began.

A unit from `createPgDomainHandles`:

- A read unit that releases between statements runs one statement at a time,
  in the order they were issued: statements awaited in parallel on one unit
  take one connection after another, so a fan-out never takes the pool.
- `pgOneTransaction(handle, run)` runs a group in one transaction; inside
  `run`, query the session it gives. The unit's handle is refused there on a
  releasing unit, since its statement would wait behind the group; a group
  nested in it (a search or a metric read inside a group) runs on the same
  session, part of the one transaction.
- A handle that decorates an issued one (a recorder, a tracer) calls
  `forwardGroup(wrapper, inner, decorate?)`, so `pgOneTransaction` and
  `pgBeforeFirstStatement` on the wrapper reach the unit and a group stays
  one transaction; `decorate` wraps the group's session the same way. Without
  it the wrapper is a foreign handle: a group on it runs each statement in its
  own transaction, a setting apart from the statement that reads it.
- `snapshot: true` is ignored under `readOnly: "ignored"`: every unit there
  holds one connection in one read-write `BEGIN` at `READ COMMITTED`, so its
  reads do not share one snapshot; each statement reads its own.

## A full pool

A caller that waits out the pool's connection timeout, or meets a server
with no connection slot free (SQLSTATE `53300`, `SERVER_FULL_SQLSTATE`), gets
`ServiceUnavailable`, which every surface answers `503 service_unavailable`
with `Retry-After`, and one `pool_exhausted` line (`ARCH-21d`), never a `500`.
`openConnection(connect, logger)` maps one connection factory, `guardPool(db,
logger)` maps a `PgDatabase`'s `connect` and `query`, and
`createPgDomainHandles` maps its own `connect` and logs through its `logger`.
`isPoolExhausted` reads `pg-pool`'s wait timeout
(`POOL_WAIT_TIMEOUT_MESSAGE`) and the server's `53300`; any other failure to
open a connection is rethrown as it came. `poolExhausted(logger)` logs the
line and answers the `ServiceUnavailable`, for a pool of another shape that
detects its own exhaustion.

## Job subject leases

A scheduled job leases each subject before it dispatches work for it, so two
runs of the job never claim the same subject at once (`ARCH-22l`):
`claimSubject(db, { job, subject, leaseSeconds })` takes the subject's row in
`runtime.job_subject_lease` (migration 0006) in one upsert when it is free or
its lease expired, and answers a release, or `undefined` while another run
holds it. The release deletes the row only while this claim still holds it; a
run that crashed leaves a lease the next run reclaims once it expires, and after
each claim a statement of its own deletes up to `SWEEP_LIMIT` of the job's other
expired leases, skipping a row another session locked, so a row on a subject no run
claims again does not stand. `db` is a pool: a unit's handle is refused. Times
are the database's clock, so every replica reads one. `jobSubjectLeaseGrants({ job })`
gives the job's login role what a claim and a release run, for the app's role split.

A per-subject quota check takes the subject's lock in the unit that inserts
(`DATA-27`): `lockSubject(handle, { resource_type, subject })` takes a
transaction-scoped advisory lock keyed on both, so a second unit's count
waits until the first unit's insert commits.

## Effect intents

An external effect's durable intent lives in `runtime.effect_intent`
(migration 0007), one row per provider and idempotency key (`DATA-14`,
`CAP-35`). The app writes only what reaches its vendor:

```ts
const effects: EffectsPort = {
  ...createPgEffectIntents({ client, handleOf: pgHandleOf }),
  send: async (effect, ctx) => mailer.send(effect, ctx),
  // Only where the provider can say what happened to a key (CONN-19).
  reconcile: async (key) => mailer.lookup(key),
};
```

`stage` inserts on the unit's handle, so the intent commits or rolls back with
the business write, and keeps the effect's `payload`, the staging capability
and the actor's `sub` and type; never an email, a token or a secret. A second
stage of the same provider and key keeps the first row; a `respond`
capability's stage is exclusive, and onto a row another capability or actor
staged it answers `"foreign"`, which the pipeline refuses as a 409 and rolls
back (`CAP-35`). `record` writes the outcome once:
a row already `sent` or `failed` is never rewritten, and a record ends any
keep. `read` returns the row for a same-key replay of a capability declaring
`respond`, and the payload and actor the held-effect drain sends with.
`keep` and `dueReconcile` hold an `indeterminate` intent of a `respond`
capability for the reconciliation drain, which asks `reconcile` about it once
per retry until its window ends. Only a port-level `reconcile` keeps: a
provider answered through the reconciliation drain's `steps` alone keeps no
intent, and its replay stays `indeterminate`. `payload` and `result` are
content: no audit row or log line carries them (`SEC-05`).

`effectIntentGrants({ invocation, domains, prune, erasure })` renders the
grants for the app's role split: each domain role inserts and reads a row's
key, capability and actor alone, never its payload or result; each erasure
role, one of the domain roles, also deletes; the invocation role (step 7b, a
replay, and the effect drains) reads and writes the outcome and keep columns
alone; and the prune role reads only what its delete filters on.

A domain role's read reaches every row of the table, not only its own
domain's: a `respond` capability's exclusive stage compares the existing
row's capability and actor, and an erasure's delete filters on the actor and
key, which PostgreSQL lets a role do only with SELECT on those columns. So
every domain role can see which capability staged which provider and key for
which `sub`. That is identifiers only: `payload`, `result`, `refusal` and
`target` stay unreadable to it.

`pruneEffectIntents({ client }, olderThanSeconds)` deletes rows recorded past
the age that no drain still owes, and rows staged past it whose record never
landed: a `held` row and a kept row stay. Keep the retention at least the
idempotency store's (`API-13a`), the reconcile window (`CONN-19`) and the
longest an agent's envelope runs; inside it a replay answers as recorded.

### Erasure

`eraseEffectIntents({ handleOf }, unit, { actor_sub, effects })` deletes, on
the erasure capability's unit, every intent the erased actor staged and every
intent of the erased record's effects by provider and derived key
(`DATA-14`, `DATA-20`), so the payload and result go with the record or
neither does. Its domain role is one `effectIntentGrants` names in
`erasure`. A replay of an erased effect answers `indeterminate`, and the held
effect drain abandons, unsent, a held effect whose row is gone.

## Tests

`test/*.test.ts` need no server. `test/live/` needs PostgreSQL
(`pnpm run test:live`, on the server the root `compose.yaml` starts); the end-to-end
pipeline test is
`packages/capability/test/live/runtime-pg-pipeline.test.ts`.
