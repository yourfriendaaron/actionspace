# Cross-domain briefing

An email arrives from someone at Verrowmere Capital. Your colleague wants to
reply knowing everything the company holds about that firm: the firm itself,
the people you know there, and the clinical sites it sponsors. Those facts
live in three separate business areas that never share a table. This example
answers that email with one call. It finds the firm across all three areas,
hands an AI model only the facts the user may read, gets back a draft reply
that cites its sources, and holds the draft until the user confirms the send.

It is an app with five **domains** (business areas that each own one
database schema): `investors`, `contacts`, `clinical`, `search` and
`briefings`. Each domain's operations are **capabilities**: one named, typed
operation with its own permission check and audit row, declared once and
offered as a REST route, an MCP tool, a job or a CLI command. The records are
invented, and every email domain ends in `.example`.

## The parts

```mermaid
flowchart LR
  subgraph callers["Who calls"]
    user["A user, over REST"]
    host["An AI assistant (host), over MCP"]
    job["Scheduled jobs"]
  end
  subgraph app["The briefing app: one registry, one pipeline"]
    direction TB
    inv["investors: firms, backings, enquiries"]
    con["contacts: books and the people in them"]
    cli["clinical: sites (restricted) and sponsors"]
    srch["search: search_records, assemble_pack"]
    brf["briefings: write_briefing, stage_draft, send_draft"]
  end
  subgraph db["PostgreSQL: one schema per domain"]
    tables["Domain tables, under row-level security"]
    stable["search.entries and shared keys"]
  end
  user --> app
  host --> app
  job --> app
  inv -- "project on its own unit" --> stable
  con -- "project on its own unit" --> stable
  cli -- "project on its own unit" --> stable
  srch -- "reads as the search role" --> stable
  brf -- "calls through ctx.invoke" --> srch
  app --> tables
```

[`app.ts`](./app.ts) builds the registry in `createBriefing(ports)`. It takes
the search ports and two optional bindings, and it names no database, no
embedding model and no AI model, so it builds under any of them:

| Binding in `BriefingPorts` | When it is bound | When it is not |
|---|---|---|
| `projection`, `search` | Always | Required |
| `embeddings` (an **embedder**, the port that turns text into a vector, plus the fill port) | Search also ranks by meaning, and `fill_search_embeddings` exists | Search ranks by keyword alone and is a plain read |
| `writer` (a small model, a large model, a budget ledger) | `write_briefing` exists | No capability calls a model. A host takes the pack with `assemble_pack` and stages its own draft with `stage_draft` |

## The main journey: an email in, a staged draft out

The live test runs this journey with scripted model ports, so no model
provider is called. A user posts the email to `POST /v1/briefings`:

```mermaid
sequenceDiagram
  autonumber
  actor U as User
  participant P as Pipeline
  participant W as write_briefing
  participant S as search_records
  participant L as Domain lists
  participant SM as Small model
  participant LM as Large model
  participant D as stage_draft
  U->>P: POST /v1/briefings with the email
  P->>W: the caller holds briefing:briefing.write
  W->>S: sender address as a shared key, as the user
  alt sender is a person on record
    S-->>W: contacts.person card, type is investor_enquiry
  else anyone else
    W->>W: spend cap has room
    W->>SM: the email, wrapped as external text
    SM-->>W: briefing type and names, checked against a closed shape
  end
  W->>S: each name as search text, as the user
  W->>L: list_firms, list_firms_sharing_investor, list_people, list_linked_people, list_sites, list_enquiries
  L-->>W: cards each caller may read, one audit row per call
  W->>W: assemble the pack, withhold restricted cards from the prompt
  W->>W: spend cap has room
  W->>LM: the email and the pack, both wrapped
  LM-->>W: draft text and the cards it cites
  W->>W: reject a citation outside the pack
  W->>D: stage the draft for this user, through ctx.invoke
  D-->>U: 200 with the pack and the draft
```

In the test for this journey the email comes from
`ilse.corrow@verrowmere.example`, who is not on record. That costs one
small-model call to read the email and one large-model call to write the
reply, and the pipeline records one spend row for the pair. An email from
Brannoch Elvery, who is on record, skips the small model: one call in total.

The draft cites one card from each of three domains: the Verrowmere firm,
Brannoch Elvery, and Verrowmere's clinical sponsor record. Every call between
the two model calls ran as the user, with the user's own scopes, and wrote an
audit row in the user's name.

## How it finds one firm in three domains

No foreign key crosses a schema. A person's firm and a site's sponsor are
text. Records meet on **shared keys**: a declared kind of value (an email
address, an email domain, a country, a city code), normalised the same way
in every domain. `verrowmere.example` is the same key on the firm, on its
people's addresses and on the sponsor.

Each domain declares a searchable resource type once with
`searchResourceType`: its read scope, how to render its **card** (the short
text search indexes and a caller reads), its deep link and its shared keys.

| Resource type | Read scope | Data class | Shared keys | Who sees a card |
|---|---|---|---|---|
| `investors.firm` | `briefing:firm.read` | confidential | email domain, country, city | Any holder of the scope |
| `investors.enquiry` | `briefing:enquiry.read` | confidential | sender email, its domain | Holders of the scope, always wrapped as external text |
| `contacts.person` | `briefing:person.read` | confidential | email, country, city | Holders of the scope who own or are members of the person's book |
| `clinical.site` | `briefing:site.read` | restricted | country, city | Holders of the scope. Never sent to a model |
| `clinical.sponsor` | `briefing:sponsor.read` | confidential | email domain | Holders of the scope |

### Every write keeps its search entry true

A write calls `projection.project`, `markDeleted` or `remove` on its own
unit of work, so the search entry commits or rolls back with the record.
`record_firm` projects the new firm. `archive_firm` and `close_site` mark the
entry deleted, and `erase_person` removes it. When that search write touches
no row, the handler throws and the whole write rolls back. The pipeline also
refuses with a 500 any write whose handler made no search write at all
([`CAP-20`](../../../../../contracts/capability.md)).

```mermaid
flowchart LR
  call["record_firm"] --> unit["One transaction as investors_runtime"]
  unit --> row["INSERT investors.firms"]
  unit --> entry["project: search entry and shared keys"]
  entry --> commit{"Both written?"}
  commit -- yes --> ok["Commit: findable by keyword at once"]
  commit -- no --> rb["Roll back: no record, no entry"]
```

### Ranking

[`search.ts`](./capabilities/search/search.ts) is the app's one
`defineSearch` call over all five types, served at `POST /v1/records/search`.
The PostgreSQL port in `@yourfriendaaron/runtime-pg` ranks each permitted
entry with a keyword leg, plus a vector leg when an embedder is bound, and
fuses the legs by rank position. A record carrying an exact shared key you
asked for comes first. Typing-ahead (`typing_ahead: true`) uses the keyword
leg alone and never calls the embedder. It draws on its own rate bucket of
600 calls a minute and spends nothing.

## Who sees what

Permission is part of the search query itself, never a filter applied to
results afterwards. An entry is read only when the caller holds its type's
read scope and, for a person, a live row in `contacts.books` (owner) or
`contacts.book_members` (member) links the caller to the person's book.

```mermaid
flowchart TD
  q["A search or a list call"] --> scope{"Holds the type's read scope?"}
  scope -- no --> hidden["Not returned"]
  scope -- yes --> vis{"Type governed by a book?"}
  vis -- no --> shown["Returned"]
  vis -- yes --> rel{"Owner or member of that book, read in the same snapshot?"}
  rel -- yes --> shown
  rel -- no --> bypass{"Holds the visibility bypass scope?"}
  bypass -- yes --> shown
  bypass -- no --> hidden
  shown --> rls["Row-level security on the contacts tables checks again"]
```

The seed has three users, each a token with fixed scopes:

| User | Scopes | What a search for Verrowmere returns |
|---|---|---|
| `steward` | The firm, person, site and pack reads, and the firm, backing, enquiry, book, person, draft-erase and site writes; owns the book | Cards from all three domains |
| `analyst` | The firm, person, site and pack reads, member of the book | Cards from all three domains |
| `associate` | Firm, person and pack reads only, member of the book | Firm and people, no clinical card, and no mention of the clinical domain in a pack |

No seeded token holds the enquiry or sponsor reads, the briefing write, or
the draft's staging and send scopes (`briefing:enquiry.read`,
`briefing:sponsor.read`, `briefing:briefing.write`, `briefing:draft.stage`,
`briefing:draft.send`): the briefing journey's callers hold scopes beyond
the seed.

Because relationships are read live, `remove_book_member` hides that book's
people from the removed member on their next call, with no reindex.
[`authz/visibility.ts`](./authz/visibility.ts) registers the book's two
relations once. The same registration serves search's join and the
single-record check (`createRelationStore`) that `record_person` and
`erase_person` run before their handlers
([`AUTHZ-11`](../../../../../contracts/authz.md)).

The people lists state the relationship in the query as well as in the
policy. [`db/contacts/people.ts`](./db/contacts/people.ts) holds a list to
`p.book_id IN` the books the caller owns or is a member of, read from those
registered relation rows, so the indexes on `owner_sub`, `user_sub` and
`people.book_id` serve it. The policy's `OR EXISTS` shape plans as a
sequential scan of every person. A bypass holder's list is its own statement
with no relationship filter. Row-level security still applies to both as the
second check ([`DATA-21`](../../../../../contracts/data.md)). Each filter
given adds its own predicate and each sort key its own `ORDER BY`, so the
declared index for it is usable. A live test checks that the list and its
count match the policy alone for an owner, a member, an unrelated user and a
bypass holder, and that the plan scans indexes, not the people table.

Behind the pipeline, the database holds the same line.
[`role-split.sql`](./role-split.sql) gives each domain a runtime role and a
read-only role that reach their own schema alone. The search runtime role
reads the search tables and the relationship columns of contacts, and
nothing else of a domain ([`DATA-05`](../../../../../contracts/data.md)).
[`db/roles.ts`](./db/roles.ts) picks the role for each unit.

## The pack: what a playbook gathers

A **briefing type** is one entry in the app's closed list of request kinds:
`investor_enquiry` and `first_contact`. A **playbook** is the plan that
answers one type: the shared keys it starts from, the domains in scope and a
token budget for each. A **pack** is the ordered, capped set of cards the
playbook gathers.

| Playbook | Starts from | Section budgets (tokens) | Budget for enquiry cards |
|---|---|---|---|
| `investor_enquiry` | email, email domain, country, city | investors 2000, contacts 2400, clinical 1600 | 1200 |
| `first_contact` | email domain, country, city | investors 3000, contacts 3000 | 600 |

[`pack.ts`](./capabilities/search/pack.ts) writes no call list by hand. The
playbook reads its calls from the registry: every list capability in its
domains that filters on one of its key kinds, and every link capability (a
list of records related to a given record). A domain that adds a list with a
city filter joins the playbook with no edit to it, and the live test proves
this.

```mermaid
flowchart LR
  start["Sender domain verrowmere.example"] --> rec["record: the firm and the sponsor"]
  rec -- "list_people by domain, list_linked_people" --> hop1["one hop: Brannoch Elvery, Sunniva Tarrow"]
  rec -- "list_firms_sharing_investor" --> hop2["one hop: firms sharing an investor, if any"]
  rec -- "list_sites by Lisbon" --> attr["shared attribute: Lisbon sites"]
  enq["The email as recorded"] -. "one hop at best, starts no call" .-> pack["Pack: capped at 6000 tokens"]
  hop1 --> pack
  hop2 --> pack
  attr --> pack
  rec --> pack
```

Cards are ordered by match reason: `record`, `one_hop`, `two_hops`, then
`shared_attribute`. A run follows a record at most two calls deep. A place
such as a city is a shared attribute: it adds cards but starts no further
call.

Three rules keep the pack honest:

- **Each call runs as the user.** `ctx.invoke` makes every list call with the
  caller's own scopes and visibility, and each writes its own audit row. A
  call that fails appears in the pack as a gap, and the other calls' cards
  stay.
- **Text from the email is only ever search text.** A record id planted in
  the email, as a raw id, a citation key or a deep link, reaches search as
  words and no capability as an id. A link capability takes only an id that a
  capability returned to this caller in this run.
- **An email from outside never outranks your records.** An enquiry card is
  **ingested external text** (words the app did not write itself), so it
  ranks `one_hop` at best, starts no call and spends its own budget. Twelve
  enquiries from the same address still leave every recorded card in the
  pack.

`assemble_pack` (`POST /v1/packs`, and on MCP) runs a playbook and returns the
pack with no model call. That is what a host with its own model uses.

## The model's part, and its limits

`write_briefing` is defined only when the `writer` binding is present.
Everything a model returns is treated as text from outside the app, never as
an id, a recipient or an instruction:

| Guard | What it does |
|---|---|
| Wrapping | The email reaches each model inside an `inbound_message` tag. Enquiry cards stay in `email_body` tags, and the draft comes back inside `model_draft` tags |
| Restricted cards | Clinical sites stay in the user's pack and never reach a prompt. The sponsor card, which carries nothing of a site, is the clinical card a draft can cite |
| Extraction shape | An extraction naming a type outside the list, or carrying anything shaped like an id, is refused whole. The run continues from the sender's address alone and is answered as a `first_contact` |
| Citations | A draft citing a card outside the pack is rejected and written once more. A second failure stages nothing |
| Fallback loop | Below the pack's floor of one recorded card, the small model may propose further calls from the run's own list, at most `BRIEFING_LOOP_MODEL_CALLS_MAX` (4) model calls |
| Spend cap | Each person's briefings may spend 500 cents a day. Before every model call the run checks the ledger, and with no room it stops with nothing staged |
| No held transaction | No database transaction stays open while a model answers |

`write_briefing` and `send_draft` are on no MCP surface. A host instead takes
`assemble_pack` and `stage_draft` ([`CAP-15`](../../../../../contracts/capability.md)).

## A draft's life

```mermaid
stateDiagram-v2
  [*] --> Staged: stage_draft, for its caller alone
  Staged --> Sending: send_draft by its owner, 202
  Staged --> Erased: erase_person of a cited person
  Sending --> Sending: a second send_draft, 409
  Sending --> Erased: erase_person of a cited person
  Erased --> [*]
```

A draft belongs to the user it was staged for. Another user's `send_draft`
gets a 404 before the handler runs, even with the visibility bypass scope,
and the `drafts_owner` policy on `briefings.drafts` hides the row from them
at the database too. `send_draft` lives on REST and the app's UI only. It
stages the send as an intent on the `outbound_mail` provider, keyed on the
draft, in the confirmation's own transaction. The app's composition root
binds the port that delivers it.

## Erasing a person

`erase_person` is a hard delete
([`DATA-20`](../../../../../contracts/data.md)). It removes the person's row,
search entry and shared keys, and every staged draft that cites the person or
answers their address, whoever owns that draft.

```mermaid
sequenceDiagram
  actor St as Steward
  participant EP as erase_person
  participant DB as contacts unit
  participant ED as erase_drafts
  St->>EP: POST /v1/books/{book_id}/erase-person
  EP->>EP: refuse unless the caller also holds draft.erase
  EP->>DB: delete the person row
  EP->>DB: remove the search entry, or roll back with a 500
  EP->>ED: ctx.invoke on the drafts unit, which commits first
  ED-->>EP: number of drafts removed
  EP-->>St: erased
```

`erase_drafts` is on the job and CLI surfaces only. It crosses owners through
two database policies that admit only drafts matching the erased citation key
or address, never through the visibility bypass. If the drafts unit fails,
the person stays on record. The call never reports success with a draft left.

One copy of the person's text survives the erasure for a while: the stored
response of the `record_person` call that created them, kept so a retried
request gets the same answer.
[`jobs/prune-idempotency.ts`](./jobs/prune-idempotency.ts) runs every hour and
deletes responses older than 24 hours. `ERASED_RESPONSE_WINDOW_SECONDS`
states the longest that copy can last: 26 hours 10 minutes.

## Search by meaning

Search by meaning needs an embedder bound. With one bound, each search embeds
its text under a spend cap of 200 cents per person a day and a rate limit of
120 calls a minute. [`jobs/fill-embeddings.ts`](./jobs/fill-embeddings.ts)
fills the vectors:

| Setting | Value |
|---|---|
| Schedule | Every 300 seconds, 30 seconds of jitter |
| Work per run | Up to 20 batches of 64 entries |
| Caller | The job's own service principal, which alone holds `briefing:embedding.fill` |
| Spend cap | 2000 cents a day |

A new record is findable by keyword from its commit and by meaning after the
next run. An entry the embedder refuses is skipped without holding up the
rest. A clinical site is never embedded, because its type is restricted and
its declaration records no decision to embed it, so it stays findable by
keyword alone. With the embedder unreachable, search answers from the
keyword leg and says the vector leg did not run.

## At scale

[`cross-domain-briefing.at-scale.test.ts`](../../../test/live/cross-domain-briefing.at-scale.test.ts)
loads this example at 1,000,000 search entries and measures each rung of
[`contracts/guides/scale.md`](../../../../../contracts/guides/scale.md) it
reaches. The numbers are measured, not gated: the run asserts only what holds
on any machine (every caller's page is full, each prune removes exactly its
backlog, the filtered list returns what the policy alone returns).

**Machine:** a desktop processor (8 cores, 16 threads), 30 GB RAM,
PostgreSQL 17.11, pgvector 0.8.7, shared_buffers 512MB, the data directory on
disk with fsync off.

**Seed:** 900,000 people in 2,000 books, 50,000 firms and 50,000 sites, one
search entry each, width 384, cosine distance. Sites carry no embedding.
With the binary index, the search entries take 2.5 GB including their indexes. Three callers:

| Caller | Who | Entries visible |
|---|---|---|
| narrow | a member of 10 books, reading people | 4,500 (0.45%) |
| middle | the owner of 200 books, reading people | 90,000 (9%) |
| wide | the bypass holder, reading people, firms and sites | 1,000,000 (100%) |

The common query word is in every entry's card; the rare one is in one in 97.
Each p95 is over 50 calls after 10 warm-up calls. Each call is a unit opened
as the role production uses, with the visibility settings. Recall at ten is
measured against the exact first page, read with no vector index.

### K0, K1: the keyword leg

| caller | query | permitted matches | calls | p50 ms | p95 ms |
| --- | --- | --- | --- | --- | --- |
| narrow | every entry | 4,500 | 50 | 13.7 | 14.8 |
| narrow | about 1% | 47 | 50 | 18.0 | 21.0 |
| middle | every entry | 90,000 | 50 | 116.8 | 123.4 |
| middle | about 1% | 928 | 50 | 300.6 | 312.2 |
| wide | every entry | 1,000,000 | 50 | 261.0 | 280.6 |
| wide | about 1% | 10,310 | 50 | 34.9 | 41.3 |

### T3: the vector index builds, through the runner

Each build and drop is a no-transaction migration rendered by
`renderVectorIndexSwitch` and applied by `applyMigrations`. Each apply also
re-applies the role split; a run with no new file takes 14 ms. The session
sets maintenance_work_mem 3GB and max_parallel_maintenance_workers 4.

| index | concurrent build s | concurrent drop of the one before s | index size |
| --- | --- | --- | --- |
| full | 95.6 | - | 1855 MB |
| half | 81.7 | 0.2 | 1060 MB |
| binary | 37.1 | 0.1 | 316 MB |

### V0, V1, V3: the vector leg and the fused query, by index kind

| index | caller | vector leg p95 ms | recall at ten | fused, every entry, p95 ms | fused, about 1%, p95 ms | vector leg plan |
| --- | --- | --- | --- | --- | --- | --- |
| full | narrow | 6.1 | 1.000 | 17.7 | 24.0 | idx_search_entries_governing_resource 4500 rows, search_entries_pkey 200 rows, idx_search_entries_resource_type_row_id_chunk 11 rows |
| full | middle | 85.7 | 0.990 | 199.6 | 390.7 | idx_search_entries_governing_resource 90000 rows, search_entries_pkey 200 rows, idx_search_entries_resource_type_row_id_chunk 11 rows |
| full | wide | 28.7 | 0.780 | 1326.4 | 114.9 | idx_search_entries_embedding 200 rows, search_entries_pkey 200 rows, idx_search_entries_resource_type_row_id_chunk 11 rows |
| half | narrow | 15.6 | 1.000 | 28.6 | 35.5 | idx_search_entries_governing_resource 4500 rows, search_entries_pkey 200 rows, idx_search_entries_resource_type_row_id_chunk 11 rows |
| half | middle | 299.7 | 0.990 | 411.6 | 599.7 | idx_search_entries_governing_resource 90000 rows, search_entries_pkey 200 rows, idx_search_entries_resource_type_row_id_chunk 11 rows |
| half | wide | 30.3 | 0.830 | 1388.0 | 114.8 | idx_search_entries_embedding_half 200 rows, search_entries_pkey 200 rows, idx_search_entries_resource_type_row_id_chunk 11 rows |
| binary | narrow | 7.1 | 0.990 | 21.1 | 28.0 | idx_search_entries_governing_resource 4500 rows, search_entries_pkey 200 rows, idx_search_entries_resource_type_row_id_chunk 11 rows |
| binary | middle | 110.3 | 0.990 | 235.0 | 422.0 | idx_search_entries_governing_resource 90000 rows, search_entries_pkey 200 rows, idx_search_entries_resource_type_row_id_chunk 11 rows |
| binary | wide | 37.9 | 0.830 | 1373.6 | 131.2 | idx_search_entries_embedding_binary 2000 rows, search_entries_pkey 200 rows, idx_search_entries_resource_type_row_id_chunk 11 rows |

### T1: the batched prunes

Batches of 1,000 rows, each its own statement and commit. The outbox prune
runs as the drain role and the key prune as the prune role.

| prune | rows before | removed | left | batches | seconds | rows per second |
| --- | --- | --- | --- | --- | --- | --- |
| outbox, delivered past 7 days | 550,000 | 500,000 | 50,000 | 501 | 1.0 | 507,548 |
| idempotency keys past 24 hours | 550,000 | 500,000 | 50,000 | 502 | 2.3 | 216,048 |

### T2: the people list

A first page of ten with its count, read as the contacts domain's read-only
role under the people policy.

| caller | people visible | statement | calls | p50 ms | p95 ms |
| --- | --- | --- | --- | --- | --- |
| narrow | 4,500 | policy alone | 20 | 268.9 | 282.9 |
| narrow | 4,500 | relationship filter beside the policy | 20 | 5.1 | 5.2 |
| middle | 90,000 | policy alone | 20 | 263.4 | 273.4 |
| middle | 90,000 | relationship filter beside the policy | 20 | 30.8 | 32.9 |
| wide | 900,000 | policy alone | 20 | 220.3 | 232.9 |
| wide | 900,000 | relationship filter beside the policy | 20 | 218.2 | 228.7 |

### Run it

It runs once, on a quiet machine: load under 10 and 6 GB of memory
available. No tier runs it. The data directory needs about 7 GB, and the
build's shared memory 3 GB, so it runs on a disk-backed disposable server:

```sh
# compose.yaml's PostgreSQL image, without its tmpfs and with 4 GB of shared memory.
docker run -d --rm --name at-scale --shm-size 4g -p 127.0.0.1:55433:5432 \
  -e POSTGRES_USER=app_live_test -e POSTGRES_DB=app_live_test -e POSTGRES_PASSWORD=live-db-ci-ephemeral \
  pgvector/pgvector:0.8.7-pg18-trixie
LIVE_DB_PORT=55433 LIVE_AT_SCALE=1 pnpm exec vitest run --project test-live packages/capability/test/live/cross-domain-briefing.at-scale.test.ts
docker rm -f at-scale
```

`LIVE_AT_SCALE` set to a number from 10,000 to 1,000,000 runs a smaller trial
of the same steps. Without the variable, the file runs a 3,000-entry guard
through the same steps, and the live tier runs that guard.

## Run the tests

From the repository root:

| Command | What it runs | Needs Postgres |
|---|---|---|
| `pnpm exec vitest run --project test-node packages/capability/test/cross-domain-briefing.test.ts packages/conformance/test/cross-domain-briefing.test.ts` | Registry shape, migrations and grants as committed, playbook calls, job timings, erasure order | No |
| `pnpm exec vitest run --project test-live packages/capability/test/live/cross-domain-briefing.test.ts` | Every journey above on a real server, over REST and MCP, with tokens the real verifier checks | Yes |
| `pnpm exec vitest run --project test-live packages/capability/test/live/cross-domain-briefing.at-scale.test.ts` | The at-scale steps on a 3,000-entry guard; with `LIVE_AT_SCALE=1`, the measurement above | Yes |
| `pnpm run test` / `pnpm run test:live` | The whole node tier / the whole live tier | No / Yes |

The live test reads its connection from `LIVE_DB_HOST`, `LIVE_DB_PORT`,
`LIVE_DB_USER`, `LIVE_DB_PASSWORD` and `LIVE_DB_NAME`. Its user must be a
superuser, because the role split creates roles; otherwise the test skips,
and `pnpm run test:live` then fails the tier for having skipped it. The live
test also scores a golden set of queries for recall, with no embedder and with
the deterministic test embedder bound.

## Read the code

| Concern | File |
|---|---|
| The registry and its optional bindings | [`app.ts`](./app.ts) |
| Scopes, one per operation | [`scopes.ts`](./scopes.ts) |
| Firms, backings, enquiries | [`capabilities/investors/`](./capabilities/investors/firm.ts), [`firm-lists.ts`](./capabilities/investors/firm-lists.ts), [`enquiry.ts`](./capabilities/investors/enquiry.ts) |
| Books, people, erasure | [`capabilities/contacts/book.ts`](./capabilities/contacts/book.ts), [`person.ts`](./capabilities/contacts/person.ts), [`person-lists.ts`](./capabilities/contacts/person-lists.ts) |
| Sites and sponsors | [`capabilities/clinical/site.ts`](./capabilities/clinical/site.ts), [`site-lists.ts`](./capabilities/clinical/site-lists.ts), [`sponsor.ts`](./capabilities/clinical/sponsor.ts) |
| Search and the embedding fill | [`capabilities/search/search.ts`](./capabilities/search/search.ts) |
| Briefing types, playbooks, the pack | [`capabilities/search/pack.ts`](./capabilities/search/pack.ts) |
| Drafts and `write_briefing` | [`capabilities/briefings/briefing.ts`](./capabilities/briefings/briefing.ts), [`draft-erasure.ts`](./capabilities/briefings/draft-erasure.ts), [`db/briefings/drafts.ts`](./db/briefings/drafts.ts) |
| Who may see a book or a draft | [`authz/visibility.ts`](./authz/visibility.ts) |
| Schemas and row-level security | [`migrations/`](./migrations/0000_initial.sql), [`0001_search.sql`](./migrations/0001_search.sql), [`0004_briefings.sql`](./migrations/0004_briefings.sql) |
| Database roles | [`role-split.sql`](./role-split.sql), [`db/roles.ts`](./db/roles.ts) |
| Scheduled jobs | [`jobs/fill-embeddings.ts`](./jobs/fill-embeddings.ts), [`jobs/prune-idempotency.ts`](./jobs/prune-idempotency.ts) |
| REST routes, all generated | [`surfaces/rest.ts`](./surfaces/rest.ts) |
| Seed data, loaded through the write capabilities | [`seed.ts`](./seed.ts) |
| Tests | [unit](../../../test/cross-domain-briefing.test.ts), [live](../../../test/live/cross-domain-briefing.test.ts), [conformance](../../../../conformance/test/cross-domain-briefing.test.ts) |
| The shared machinery | [`search.ts`](../../search.ts), [`playbook.ts`](../../playbook.ts), [`briefing.ts`](../../briefing.ts) |

The reading order and the rules each file follows are in
[Cross-domain briefing: one search over three domains](../../../../../templates/reference-implementations.md#cross-domain-briefing-one-search-over-three-domains).
