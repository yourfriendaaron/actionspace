# Scaling guide

> Tier 2 guide · Status: stable
> Governs: an app passing a measured size or latency signal, or choosing its
> next scaling step: memory, pooling, replicas, partitioning, pages, the
> keyword leg or the vector leg

What an app does next as it grows, for each kind of data, on a signal it can
measure. Four ladders: memory and infrastructure, relational tables, the
keyword leg and the vector leg. Every rung keeps the permission in the SQL,
migrations forward-only and every write audited.

## How to climb

- **Rungs are taken in order.** Within a ladder, take the lowest rung whose
  signal fires. Skipping a rung is allowed with its reason logged in one line,
  "Decided: skip X, because Y", on the bead that takes the higher rung.
- **Each rung states five things:** its signal (a number, or a measurement an
  app can run), its mechanism by generic name, what it touches here with rule
  ids, its cost, and its reverse trigger. Keeping a rung after its reverse
  trigger fires is a defect, as is taking one before its signal.
- **Each rung's product, minimum version and host availability** is a row in
  `guides/platform-adapters.md` "Scaling rungs" (`ARCH-19`). This file names
  mechanisms only.
- **Status** says who does the work: *core* (the shared packages ship it),
  *app* (the adopter's own operation), or *amendment* (it changes a contract,
  so it waits for the director's word, `WF-05`).
- **The tolerances** are the search spec's: p95 under 300 ms for a narrow,
  a middle and a wide caller (one who may see a two-hundredth, a tenth, or
  every entry); recall at ten of 0.90 against the exact answer; the app's
  golden set scoring no lower than before the rung.

**Measure first.** Every signal below is read from three sources the host
provides: per-statement query statistics, per-table statistics (live and dead
rows, scans, last vacuum, freeze age, relation sizes), and the plan of the
slow query run with timing and buffer counts. An alert per signal fires on
the observability port. A list total too slow to afford is T5's signal
(`DATA-10`). An agent turn's latency is not on these ladders: its measure is
model calls per task (`guides/agent.md` "The budget counts model calls").

---

## Ladder 1: memory and infrastructure

### M1. Size the instance to the working set

- **Signal:** buffer cache hit ratio on the hot tables below 99% with p95
  rising, or a hot index less than a third resident; or the working set above
  about 70% of RAM. The working set is the hot share of each domain's tables
  and indexes, the search table with its keyword and vector indexes, and the
  control tables (outbox, idempotency, jobs).
- **Mechanism:** vertical scaling: a larger instance, shared buffers near a
  quarter of RAM, the cache prewarmed after a restart. Drop unused indexes
  first: they cost memory and buy nothing.
- **Touches:** the instance-size row of `guides/platform-adapters.md`
  "Database host", which records the class, RAM, hit ratio and idle cost; the
  quarterly restore time (`DATA-18`). Policy columns stay indexed (`DATA-21`).
- **Cost:** price grows with RAM; a failover blip on resize. It does not fix
  the connection count or a single writer's limits.
- **Reverse when:** the hit ratio holds its target with p95 headroom for a
  quarter at a smaller class.
- **Status:** app.

### M2. Pool connections per transaction

- **Signal:** client connections above 70% of the server's ceiling at peak,
  or pool wait time rising. The adapter already requires a pooler; this rung
  is sizing it and choosing its mode.
- **Mechanism:** a connection multiplexer in transaction mode: a server
  connection serves one client for one transaction. Settings scoped to the
  transaction travel with it; session settings, session locks, listeners and
  held cursors do not.
- **Touches:** the unit of work's role switch (`DATA-05`) and the principal
  setting (`DATA-21`) are scoped to the transaction, so they work unchanged;
  so do the vector leg's scan settings. Migrations run on a direct connection, never through the pooler.
  A scheduled drain opens short transactions (`ARCH-21`).
- **Cost:** another component to run; prepared statements depend on the
  pooler's support, recorded in the adapter; overload turns into queueing
  unless a statement timeout bounds it.
- **Reverse when:** never removed. When the pooler saturates, add pooler
  instances; when the server's ceiling is reached with pooling, climb.
- **Status:** app.

### M3. A read replica for read-only units

- **Signal:** read capabilities hold the primary's CPU above 70% while
  writes stay modest, after M1; replica replay lag stays under the bound the
  app sets. A connection limit is M2's signal and a write limit is M6's.
- **Mechanism:** physical streaming replication to a hot standby. The handle
  provider routes a read-only unit to the replica; a unit that writes never
  gets one (`DATA-05`, `CAP-08`).
- **Touches:**
  - A read's audit row is a separate insert after the work; its client stays
    on the primary, or every audited read fails (`AUD-10`).
  - A lagging replica can still show rows whose relationship was just
    removed. That makes the lag a staleness bound on an authorization fact
    (`AUTHZ-08`): an alert and an automatic fall back to the primary past a
    few seconds, the freeze check never on the replica, and the bound set by
    the director, because it loosens a guard on real user data.
  - The embedding fill reads and writes on the primary, or it re-embeds rows
    the replica has not yet seen filled.
  - A standby cancels a long read when replay needs its rows; that maps to a
    retryable error, not an internal failure.
- **Unknown:** a transaction-local role switch and principal setting on a hot
  standby is untested. Prove it with a live test on the host before routing.
- **Cost:** a second instance as large as the primary; stale reads; the
  audited reads still write to the primary.
- **Reverse when:** lag alerts or cancellations repeat, or the primary has
  cache and CPU headroom at a class cheaper than primary plus replica. The
  reversal is a routing change with no schema change.
- **Status:** amendment: `AUTHZ-08` names replica lag as a cached
  authorization fact with its bound, and `DATA-05` names the units that may
  read a replica.

### M4. Analytics on its own store

- **Signal:** the first cross-app trend question (`contracts/architecture.md`
  "Hardening triggers"), or scan-heavy reports pushing the hit ratio and p95
  of the request path down during their window. Try summary tables refreshed
  by a scheduled job first.
- **Mechanism:** change-data capture or batch export into a columnar store,
  holding derived data only, never a source a decision reads.
- **Touches:** deletes and erasure propagate to the copy (`DATA-19`,
  `DATA-20`); row-level security does not travel, so the store holds only
  data classes its readers may see, or aggregates; the audit log is never its
  source (`AUD-12`); a stalled capture slot retains write-ahead log until the
  primary's disk fills.
- **Cost:** a second system to secure, back up, delete from and keep in step
  with every migration.
- **Reverse when:** the question was answered once: a one-off export, then
  delete the copy and the slot.
- **Status:** amendment: a new store is a new infrastructure primitive
  (`guides/architecture.md` "What we explicitly defer").

### M5. Extract a domain into its own app

- **Signal:** a contract extraction trigger fires (`contracts/architecture.md`
  "Hardening triggers"). One domain dominating the working set, the
  write-ahead log or write I/O is a size reason the trigger list does not
  admit alone.
- **Mechanism:** vertical partitioning: the domain's schema moves to its own
  database behind its own app, copied by logical replication and cut over.
- **Touches:** `guides/new-app-runsheet.md`; one database per app
  (`DATA-01`); each domain's tables already move as one unit
  (`DATA-05a`). A search that read the domain's relationship table in one
  statement cannot span two databases: the domain's entries move with it.
  A transaction that wrote both domains becomes two.
- **Cost:** cross-domain atomicity, a network hop, a second deployment and
  restore test. One-way in practice.
- **Reverse when:** a second extraction from the same app shows the
  granularity was wrong; re-merging is an expand and contract (`DATA-07`).
- **Status:** app; a size-only extraction is an amendment.

### M6. Shard by a tenant key

- **Signal:** a single writer's limits after M5: vacuum stalling or freeze
  age nearing wraparound on a multi-terabyte table, write I/O at the largest
  volume's ceiling, a table past 500 GB or a database past 10 TB, or a working
  set the largest instance cannot hold.
- **Mechanism:** horizontal partitioning of rows across several primaries by
  a shard key, behind a router.
- **Touches:** one database per app (`DATA-01`); a shard key on every table
  and in every key; a visibility policy with a subquery (`DATA-21`) may be
  refused by a distributed engine; foreign keys only within a shard; the outbox on the business row's shard (`AUD-10`); the
  permitted set held per shard and in the merge (`AUTHZ-06`); a global vector
  top set does not exist across shards.
- **Cost:** multi-quarter work; cross-shard joins, transactions and
  uniqueness are lost.
- **Reverse when:** never in practice. Treat it as one-way.
- **Status:** amendment (`contracts/architecture.md` "Forbidden patterns").

---

## Ladder 2: relational tables

### T1. Indexed, batched prunes

- **Signal:** a prune's duration grows with its table, a prune run adds a
  sequential scan on the outbox or the idempotency table, or dead rows stay
  above a fifth of live rows between vacuums.
- **Mechanism:** a partial index matching each retention predicate, and
  deletes in bounded batches looped within the tick, so no prune holds one
  long transaction.
- **Touches:** the outbox (`AUD-10`), the idempotency store's prune
  (`API-13a`), the job's tick (`ARCH-21`). An app's own table with no stated
  retention (jobs, effect intents) takes a prune of the same shape.
- **Cost:** one index per predicate; slightly more write work on a claim.
- **Reverse when:** never.
- **Status:** core: the outbox and idempotency prunes read by index in
  bounded batches.

### T2. The relationship filter in the query, beside the policy

- **Signal:** a list or count plan removes by filter close to the table's
  row count, or list p95 grows with the table rather than with the caller's
  visible set (around a million rows in a visibility-bearing table).
- **Measured:** on 2,000,000 rows with 200 visible, a policy of the form
  "owner, or an existing membership" planned as a sequential scan and took
  424 ms; the same count with the relationship stated in the query took
  1.3 ms, an index nested loop, with the policy still applied after it.
  A policy whose bypass arm names no column cannot use an index, so it plans
  as a sequential scan even with the owner column indexed.
- **Mechanism:**
  - The repository query drives from the caller's indexed relationship rows:
    an `IN` or join on the rows that link the principal to the record.
  - The bypass holder runs its own query text with no relationship filter,
    never an `OR` inside one statement.
  - Optional filters are composed into the statement, never written as
    "parameter is null or column equals parameter".
  - The sort is emitted per declared sort key, so the index serves it.
  - The policy stays as the second check. Inside it, a setting read wrapped
    in a scalar subquery is evaluated once per statement.
- **Touches:** `DATA-21` (the policy is unchanged), `AUTHZ-11` (the relation
  the query drives from), `DATA-10` (the index has to be usable, not only
  present), `AUTHZ-13` (bypass keeps its scope; only the text differs).
- **Cost:** the visibility predicate lives in the query and the policy. A
  mismatch fails safe (the policy still filters, so the page shows fewer
  rows), and a test asserting the explicit-filter result equals the
  policy-only result closes it.
- **Reverse when:** never; the policy-only shape is never faster.
- **Status:** core: the cross-domain briefing example's list query carries
  the shape, and an app copies it.

### T3. Migrations on large tables

- **Signal:** an index build on a table takes longer than the writes it
  blocks can wait (from about a million rows), or a schema change queues
  behind a long reader and blocks everything behind it.
- **Mechanism:**
  - A migration file marked as needing no transaction holds one concurrent
    index build, written to be re-run: it drops an invalid index a failed
    build left before building again.
  - A lock timeout on every migration, so a blocked change fails and retries
    instead of queueing writes.
  - A constraint added unvalidated, then validated in a later file.
  - A backfill as a scheduled job in keyed batches, each its own
    transaction, resumable from the last key, each batch inside the host's
    invocation limit.
- **Touches:** forward-only files (`DATA-04`), migration order (`DATA-06`),
  expand and contract (`DATA-07`), the backfill as a job calling a
  capability (`ARCH-23`), a backfill script's dry run and confirmation
  (`DATA-15`, `DATA-16`).
- **Cost:** a file with no transaction is not atomic with its ledger row, so
  it is idempotent by construction. Migrations need a direct connection.
- **Reverse when:** never for the lock timeout; a file goes without a
  transaction only when its statement requires it.
- **Status:** core: the migration runner applies a no-transaction file and
  sets a lock timeout (`runtime-pg` README).

### T4. Vacuum and fill factor on high-churn tables

- **Signal:** dead rows above a tenth to a fifth of live rows for days; a
  table growing while its live count is flat; a low share of in-place updates
  on an update-heavy table; freeze age nearing the host's limit on an
  append-only table.
- **Mechanism:** per-table vacuum thresholds near 1–5% of rows; a fill factor
  of 70–90 on tables updated in place, so updates stay on the page;
  insert-triggered vacuum on append-only tables; an online rebuild of a
  bloated table or index.
- **Touches:** the control tables, the jobs table (`ARCH-24`), the search
  table (the fill updates indexed columns). A column in any index, a partial
  index's predicate included, prevents in-place updates.
- **Cost:** more vacuum I/O; a lower fill factor makes a larger table; an
  online rebuild needs about twice the table's disk for a while.
- **Reverse when:** the dead-row ratio stays low on defaults.
- **Status:** app.

### T5. Pages without an exact total, or keyset pages

- **Signal:** list p95 over its budget with a visible set above about a
  million rows, or a page index above about a thousand. The count costs the
  whole visible set on every page, so it bites before the offset does.
  Measured: a page at offset 900,000 read 900,050 index entries in 68 ms;
  the keyset form took 0.017 ms.
- **Mechanism:** a page that reports whether more rows exist instead of a
  total (the search response's shape); a seek on the sort key and the
  primary key; or a count capped at a depth ("10,000+").
- **Touches:** the list shape (`API-10`), the sort (`API-12`), the total's
  query (`DATA-10`, `AUTHZ-06`), the pagination component in
  `contracts/design.md`. A changed response shape is a versioning event.
- **Cost:** the page-number control loses its total; a seek cannot jump to
  page N.
- **Reverse when:** the visible set stays small, or users need random page
  access.
- **Status:** closed in core by `API-10`. A capped count stays app.

### T6. Time partitioning for append-only tables

- **Signal:** a table with its indexes larger than the server's RAM; a
  retention delete longer than its tick, or leaving dead rows vacuum cannot
  clear; restore time nearing the recovery time objective. The first
  candidate is the kernel's audit table: a million envelopes a day is about
  730 million rows across the two-year retention.
- **Mechanism:** declarative range partitioning, one partition per period;
  retention by detaching a whole partition concurrently, exporting it and
  dropping it; partitions created ahead by the app's tick job.
- **Touches:**
  - The audit id's uniqueness (`AUD-01`): a unique key must contain the
    partition key, so the table partitions by a range of its sortable id,
    which is a time range, and redelivery still dedupes.
  - The chain's sequence (`AUD-13`) becomes unique per partition; the chain
    itself crosses partitions.
  - Whole expired periods (`AUD-15a`) map onto partitions. Dropping one needs
    table ownership, which the pruning role does not hold (`AUD-02a`): the
    rung needs an amendment admitting a drop function owned by the migration
    owner and callable by the pruning role, or an operator step.
  - Policies bind through the parent alone, so no partition is read around
    them (`DATA-21`, `DATA-05a`).
  - A live table becomes partitioned only by expand and contract
    (`DATA-07`); premade partitions cover a period, its jitter and one missed
    run (`ARCH-22a`).
- **Cost:** no global uniqueness on columns outside the key; a query without
  the key reads every partition; an index on the parent is built per
  partition and attached (T3).
- **Reverse when:** the table stays under RAM and a delete fits the tick.
- **Status:** amendment to `AUD-02a` for audit partition drops; app for a
  domain table.

### T7. Archive cold periods

- **Signal:** detached or expired partitions exist; scans on old partitions
  read zero; storage cost or restore time is driven by data no query reads.
- **Mechanism:** export each detached period to write-once object storage
  with a manifest and checksum; restore on demand into a scratch database.
- **Touches:** the anchor and export before a prune (`AUD-14`, `AUD-15a`):
  the archive is that export, kept with its rows; the kernel console reads
  it, no app does (`AUD-12`); an archive of personal data is covered by the
  deletion procedure (`DATA-19`, `DATA-20`); reaching it from an agent is
  production access (`DATA-17`).
- **Cost:** archived data needs a restore to query; a second store to secure.
- **Reverse when:** routine queries need the old data again.
- **Status:** app.

**Beyond the ladder.** Every audit insert takes the chain head's lock
(`AUD-13`), so audit write throughput is one commit at a time; partitioning
does not move it, and batching inserts in the kernel's write capability does.

---

## Ladder 3: the keyword leg

A one-word query for a common term matches a large share of a real table:
the text configuration stems nothing and drops no stop words. The keyword
leg's cost grows with the caller's permitted matches, not with the table.
Measure with two queries: one matching about 1% of entries and one matching
all of them.

### K0. Bounded ranking of the permitted matches

- **Signal:** the default. Each scored match is scored once (its tier, then
  the title terms, the trigram term and the text rank), the best 200 are taken
  by a bounded sort, and only those are ranked. Positions are identical to
  ranking every scored match.
- **Mechanism:** a top-N sort before the window, with the permission branch
  in the same SELECT as the order and limit.
- **Touches:** nothing beyond the search statement.
- **Cost:** none on its own; with K1 it scores only the cut.
- **Reverse when:** never.
- **Status:** core.

### K1. A recency-ordered candidate cut

- **Signal:** the default with K0: without it a caller who sees everything
  passed 300 ms at 100,000 entries on a common term.
- **Mechanism:** per permission branch, read the newest 2,000 matches by an
  ordered index on resource type and source time, plus the newest 2,000
  matches by the title's words and the newest 2,000 holding the text in the
  title or typed inexactly, and score only
  those. Recency is already a term of the fused order, so the cut aligns
  with it.
- **Touches:** one additive index, rendered in the first search migration;
  an app installed without it adds it as a no-transaction migration built
  concurrently (T3, `DATA-06`); the golden set's "older but better" cases at
  the longest age the app keeps.
- **Cost:** an approximation: an old entry that outranks every newer match is
  missed unless the title cut holds it.
- **Reverse when:** the golden set's ordering cases fail and widening the cut
  to repair them takes p95 back over 300 ms; climb to K3.
- **Status:** core.

### K2. An index-ordered trigram read

- **Signal:** after K1, the plan shows trigram work above a tenth of the
  leg's time.
- **Mechanism:** a nearest-neighbour trigram index ordered by distance; the
  inexact-typing term becomes its own ordered ranking leg with its own fusion
  weight. Its word-distance form serves typing ahead.
- **Touches:** a new fusion weight tuned on the golden set; one additive
  index (T3).
- **Cost:** a larger index, slower to update than the match index.
- **Reverse when:** trigram work falls under a tenth of the leg.
- **Status:** app.

### K3. Index-ordered ranked text

- **Signal:** the golden set fails at the cut that holds 300 ms, or a
  common-term p95 passes 300 ms after K1; expected between 1,000,000 and
  10,000,000 entries for wide callers.
- **Mechanism:** an inverted index storing positions or per-block score
  bounds, so matches come back in score order and a limit reads only the top
  of the lists. The leg returns the ordered shape the vector leg uses, and
  the permission stays in the same SELECT.
- **Touches:**
  - The threat model: ranking with corpus-wide term statistics lets a caller
    infer how often a known term occurs in entries they cannot see. A ranking
    computed per entry has no such channel. A corpus-statistics ranking needs
    the director's threat-model decision.
  - A host-specific extension, so a new dependency with its decision record,
    a host restart for a preloaded library, and a rendered migration per
    adopter (T3).
  - The golden set's full re-score: field weighting and the any-term match
    change order.
- **Cost:** slower writes; a licence review; lock-in to one host's catalogue.
- **Reverse when:** K1 holds the tolerances at the app's real size, or the
  host withdraws the extension; the existing match index stays a valid
  binding until it is dropped in a later deploy.
- **Status:** app, per host; never the core default.

### K4. Partition the search table along the permission

- **Signal:** between 10,000,000 and 100,000,000 entries: the middle
  caller's ordered scan passes 300 ms because the permission discards most of
  what it scores, or index builds and vacuum on the one table pass their
  window.
- **Mechanism:** declarative partitioning of the search table by resource
  type (or a hash of the governing record); each permission branch prunes to
  its partitions and the ordered reads merge.
- **Touches:** the primary key, the unique key and the shared-key reference
  gain the partition key; the table is rebuilt by expand and contract
  (`DATA-07`); row-level security and grants stay on the parent (`DATA-21`,
  `DATA-05a`). The vector leg gains the same partitions (V4).
- **Cost:** the heaviest search migration, for every adopter that takes it.
- **Reverse when:** the app falls back under 10,000,000 entries, or K3 holds
  every caller breadth.
- **Status:** app.

**A separate search engine is not a rung.** Visibility is decided from the
relationship rows in the app's database (`AUTHZ-10`, `AUTHZ-11`), and an
engine-side filter is a lagging copy of them. An engine can at most propose
candidate ids that PostgreSQL re-reads through the permission, at the price
of short pages for narrow callers, a sync pipeline and a second datastore.
A search read on a replica is M3.

---

## Ladder 4: the vector leg

Two walls bound the vector leg. **Memory:** the full-precision graph index
takes about 7.8 GB per million entries at width 1536 and 1.95 GB at width 384;
once it and the hot rows leave the cache, latency falls by orders of
magnitude. **Selectivity:** a walk fills a page only for a caller who may see
more than about 0.2% of the entries; below that the exact read sorts the
caller's permitted set, about 4.5 µs per cached entry, so about 65,000
entries fit the budget. Callers between the two exist only past about
30,000,000 entries.

Never move the permission into an index label or a side table, never apply
the distance ceiling to a quantized distance, and never re-rank in
application code after a limit taken before the permission.

### V0. A memory-resident graph index, sized

- **Signal:** stay while index bytes plus the hot rows stay under 70% of the
  cache, every caller breadth meets p95, and recall at ten is 0.90 or better.
- **Mechanism:** a graph index walked with an iterative filtered scan; the
  scan's tuple ceiling raised to widen the share a walk fills; M1 for memory.
- **Touches:** the scan settings, set per transaction (M2). The host's
  extension version is recorded in the adapter; a version without the
  graph-vacuum repair fixes is a known risk, because every card-text change
  clears an embedding and keeps vacuum busy.
- **Cost:** memory, linear in entries times width.
- **Reverse when:** never; this is the floor.
- **Status:** core.

### V1. A half-precision index

- **Signal:** index plus hot rows would pass 70% of the cache at the next
  growth step, and full-precision recall has headroom above 0.90.
- **Mechanism:** a half-precision expression index on a cast of the column;
  full precision stays in the row. The leg orders by the same cast, so the
  planner uses the index, and the scan settings follow the index kind.
- **Touches:** a new forward migration with no column retype (`DATA-04`),
  built concurrently (T3); the indexed width ceiling rises from 2,000 to
  4,000; the exact read and the permission stay in the statement; the golden
  set and the vector measurement are re-run.
- **Cost:** a re-index; recall loss near zero in published measurements.
- **Reverse when:** recall at ten falls under 0.90 or the golden set falls:
  build the full-precision index, deploy the leg on it, then drop this one.
  Above width 2,000 the full-precision index cannot exist, so the reverse
  path there is V2 or V3.
- **Status:** core, opt-in per app and gated by the app's golden set.

### V2. A narrower embedding

- **Signal:** memory pressure after V1, and the golden set shows a smaller
  model, or a truncated embedding, holds recall at 0.90.
- **Mechanism:** dimensionality reduction: a smaller model, or truncating an
  embedding trained for it and re-normalising.
- **Touches:** a width change is a column retype (`DATA-07`); the embedding
  fill re-embeds every entry at the provider's rate; the distance ceiling
  belongs to the model and is re-derived on the golden set.
- **Cost:** a full re-embed's spend and calendar time; several deploys.
- **Reverse when:** the narrow model loses records the wide one found.
- **Status:** app.

### V3. Binary quantization with a full-precision re-rank

- **Signal:** the index still exceeds half of shared buffers after V1,
  typically tens of millions of entries at width 768 to 1536, and a sample
  shows the model quantizes well. Below width 768 the codes are coarse.
- **Mechanism:** one sign bit per dimension in a Hamming-distance graph
  index; the walk takes 10 times the leg's 200 as candidates (2,000 by
  default, 200 to 10,000), inside the permission's SELECT; an outer step
  re-ranks them by full-precision distance and keeps 200.
- **Touches:** the reported distance and the ceiling are full precision only;
  the exact read stays exact; identical codes clump more often than
  identical vectors, so the fallback fires more and is measured; the golden
  set and recall are re-run at several candidate counts.
- **Cost:** re-rank reads the full rows, so they share the cache; one
  published model needed so many candidates that p99 passed a second, so a
  recall study per model comes first.
- **Reverse when:** recall stays under 0.90 at a candidate count that meets
  p95: return to V1 and buy memory.
- **Status:** core, opt-in per app and gated by the app's golden set.

### V4. Partition the graph along the filter

- **Signal:** the selectivity wall: a caller who may see 0.065% to 0.2% of a
  table past 30,000,000 entries misses 300 ms, the exact read fires on a
  measurable share of calls, or one resource type dominates the table.
- **Mechanism:** the search table partitioned by resource type (K4), one
  graph per partition, so each permission branch walks a smaller graph.
- **Touches:** as K4. Relationship visibility (`AUTHZ-10`) is per principal,
  so it is never a partition key; partitioning helps only where the
  permission follows resource type.
- **Cost:** a schema change per adopter; more graphs to build and vacuum.
- **Reverse when:** the skew disappears, or V5 clears the wall without it.
- **Status:** app.

### V5. A disk-resident or filter-aware index

- **Signal:** the quantized index does not fit at the target size, the walk
  cannot fill pages for selective callers after V4, or a rebuild blocks a
  model change.
- **Mechanism:** a disk-resident graph with compressed codes in memory and a
  built-in re-score, or a quantized inverted-file index with re-rank. Labels
  some of them filter on can carry resource type or model, never the
  relationship check, which stays in SQL.
- **Touches:** a host-specific extension and its decision record; scan
  settings per access method; builds measured in hours at 100,000,000
  entries.
- **Cost:** lock-in to one host; longer builds.
- **Reverse when:** V3 meets the tolerances on the same host, or the host
  drops the extension.
- **Status:** app, per host.

Past 100,000,000 entries the vector leg's next steps are M3 for query rate
and M6.
