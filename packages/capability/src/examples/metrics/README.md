# Metrics

This example is one question every business asks, "how many invoices are
overdue, and where?", declared once as a **metric**: a read **capability**
that returns a number for a period, the number for the period before it and
a series by time bucket and region. It builds on the
[invoice approval](../invoice-approval/README.md) example's invoices and
adds a region and a due date to them. The declaration in
[`capability.ts`](./capability.ts) is the only place `count_overdue_invoices`
is described. The API route, the tool an AI assistant sees, the scheduled
job and the command line all come from it.

Two people who ask get two different numbers, because each is a count of the
invoices that person works on. The number is never a total with someone
else's rows taken out afterwards: the asker's visibility is a condition of
the count's own `WHERE`.

A second metric, `count_attached_files`, counts the files attached to the
invoices the asker sees, by week. Both sit on one **dashboard**, the billing
overview, declared in [`app.ts`](./app.ts): a person opens it as one page
and an agent reads it through `describe_dashboard`.

A person sees the number on a page with a tile, a chart and a table, and
asks to be told when it moves: when it crosses a number they choose, or on a
schedule. That request is a **metric subscription**. A job on the app's tick
evaluates each one as the person who made it, and the one email it owes goes
out with a link back to the chart.

The example is teaching code and is not deployed: no app in this repository
serves the page. The page is a Storybook story over the example's own calls,
and its live tests run the migrations, the roles, the numbers, the
subscription, the tick and an MCP client on Postgres.

## The parts

```mermaid
flowchart LR
  subgraph surfaces["Surfaces: one projection of the registry per kind of caller"]
    REST["REST: GET /v1/metrics/overdue-invoices,<br/>/v1/metrics/attached-files, /v1/dashboards/{name}"]
    MCP["MCP tools billing_count_overdue_invoices,<br/>billing_count_attached_files, billing_describe_dashboard"]
    JOB["Scheduled job"]
    CLI["Command line"]
  end
  REG["the app's registry<br/>app.ts"]
  PIPE["createInvoker pipeline<br/>authenticate, authorize, admit,<br/>validate, execute, audit, commit"]
  DASH["describe_dashboard<br/>billing_overview, app.ts"]
  CAP["count_overdue_invoices<br/>capability.ts"]
  CAPF["count_attached_files<br/>capability.ts"]
  Q["overdue.ts<br/>the count's SQL, written once"]
  QF["attached-files.ts<br/>the files count's SQL"]
  QM["queryMetric<br/>runtime-pg, bound at the composition root"]
  DB[("billing.invoices<br/>under row-level security")]
  FILES[("billing.files<br/>under row-level security")]
  MEM[("billing.invoice_members<br/>who sees which invoice")]
  surfaces -->|"walk the registry"| REG
  surfaces -->|"invoke"| PIPE
  PIPE -->|"the panels the reader may read, and each one's input"| DASH
  PIPE -->|"calls handler with ctx.visible"| CAP
  PIPE -->|"calls handler with ctx.visible"| CAPF
  CAP --> Q
  CAPF --> QF
  Q --> QM
  QF --> QM
  QM -->|"one statement: value, previous, series"| DB
  QM -->|"one statement: value, previous, series"| FILES
  QM -->|"member rows inside the WHERE"| MEM
```

| File | What it holds | What it never holds |
| --- | --- | --- |
| [`capability.ts`](./capability.ts) | The two declarations: `metricInput`, `metricOutput`, the list form of visibility, and a handler that wraps the numbers in the declared label, unit, direction and definition; the dashboard's scope | SQL, a database client |
| [`overdue.ts`](./overdue.ts) | The count's table, time column, region dimension, overdue conditions and the invoice's member relation | Transport, scopes |
| [`attached-files.ts`](./attached-files.ts) | The files count's table, time column, the states it counts and the invoice's member relation, joined on the file's invoice | Transport, scopes |
| [`app.ts`](./app.ts) | The registry: the two metrics, the billing overview dashboard, the five subscription capabilities, the job's due read and the notification drain, over the ports the composition root binds | The bindings themselves |
| [`page.ts`](./page.ts) | The page's calls over the REST routes, its period and grain choices, and the subscribe control's input | A rule of its own: what the capability refuses comes back as its issues |
| [`dashboard-page.ts`](./dashboard-page.ts) | The billing overview page's calls: `describe_dashboard` in the reader's time zone, then each panel's metric with the input it gave; each metric's route; each call's query key | A number or a panel of its own: both are the capabilities' answers |
| [`exchange.ts`](./exchange.ts) | The kernel token exchange the job evaluates through, and the consent check subscribing makes | The client secret's value, the kernel's response text |
| [`jobs.ts`](./jobs.ts) | The tick: the evaluation job, then the notification drain | A write of the job's own |
| [`seed.ts`](./seed.ts) | Sixteen synthetic invoices with regions, dates and members, on the boundaries the tests need; a second set in two regions no one else works in; the files on both; and who signs in, with their scopes | Real data |
| [`migrations/`](./migrations/) | `0001_invoice_region.sql` (the region and due date, and the index the count reads), `0002_notifications.sql`, `0003_metric_subscriptions.sql`, `0004_notification_envelopes.sql` and `0005_metric_subscriptions_uuidv7.sql` (runtime-pg's renders; a test holds `0004`'s statements to `renderNotificationsEnvelopeMigration`'s) | The invoices and files tables themselves (invoice approval's `0000` and `0001`) |
| [`role-split.sql`](./role-split.sql) | A runtime and a read-only role that read invoices, their files and members; the runtime role's subscriptions and staged notices; the notifications domain's roles | A write grant on an invoice or a file: a metric only reads |

## What is counted

An invoice is overdue when it is not approved and its due date has passed.
The period and the buckets read the due date, so a bucket counts the invoices
that fell due in it.

| Input | Meaning |
| --- | --- |
| `start`, `end` | The period as two local dates, both inclusive |
| `grain` | `day`, `week`, `month` or `quarter` |
| `time_zone` | An IANA zone: dates and buckets are read at local midnight there |
| `dimension` | Optional: `region` splits every bucket by region |

The answer carries `label`, `unit` (`invoices`), `better` (`down`), the
`value` for the period, `previous` for the period of the same length before
it, and a `series`. With a region, every region the period holds has a row in
every bucket, a bucket with no invoice counting 0. A period whose series
would pass 400 rows is refused as `invalid_input` when the input is parsed.

An AI assistant picks the tool by its description, which the surface builds
from the declaration: the unit, the grains and the dimensions.

```mermaid
sequenceDiagram
  participant S as Surface
  participant P as Pipeline
  participant H as Handler
  participant Q as queryMetric
  participant D as Postgres
  S->>P: count_overdue_invoices, March to April, by region
  P->>P: check token and scope billing:invoice.read
  P->>P: parse the period, grain, zone and dimension
  P->>D: begin the unit as the runtime role, set the effective sub
  P->>H: handler with ctx.visible(billing.invoice)
  H->>Q: the period and overdue.ts
  Q->>D: one statement, the asker's member rows in every aggregate
  D-->>Q: value, previous, series, as_of
  Q-->>H: numbers
  H-->>P: label, unit, better, definition, visibility and the numbers
  P-->>S: 200
```

## The billing overview

`defineDashboards` declares the dashboard once, in code, and checks each
panel against its metric when the app starts. `billing_overview` holds five
panels, all this quarter: overdue invoices as a tile, a chart by region and
week and a table by region and month, and attached files as a tile and a
chart by week. Every seeded person holds `billing:dashboard.read`
([`seed.ts`](./seed.ts)).

`describe_dashboard` computes no number. It answers the panels the reader
may read, each with its metric's name, label and definition and the exact
input this quarter resolves to today in the reader's time zone. The reader,
a page or an agent, then calls each metric with that input, so every number
goes through the metric's own scope, visibility, rate limit and audit. A
reader who may read invoices but not their files is shown the three overdue
panels; one who may read neither metric is refused as `forbidden`.

```mermaid
sequenceDiagram
  participant A as Agent or page
  participant P as Pipeline
  participant D as describe_dashboard
  participant M as count_overdue_invoices, count_attached_files
  A->>P: describe_dashboard billing_overview, time zone
  P->>P: check scope billing:dashboard.read
  P->>D: handler with the reader's scopes
  D-->>A: title, summary, the panels the reader may read and each input
  loop each panel
    A->>P: the panel's metric with its input
    P->>M: scope, visibility, rate limit, audit
    M-->>A: the numbers, definition, as_of and visibility
  end
```

A trend over a field's past values (time in stage, pipeline over time)
needs a history table the capability writes in the same transaction as the
change, from the day the field exists; never the audit log, which records
what happened for accountability and is no store of business facts
(`AUD-12`).

## An asker sees their own invoices

The declaration says `visibility: { resource: "billing.invoice", relation:
["member"], list: true }`. The list form reaches the handler as
`ctx.visible(resource)`, and `queryMetric` turns it into `id IN (the asker's
member rows)` in the `WHERE` of the value, the previous value and the series
alike. Row-level security on `billing.invoices` is the second check behind it.
A holder of the bypass scope (`AUTHZ-13`), such as a reporting service, is
counted over every invoice.

## The page

The overdue-invoices page is
[`OverdueInvoicesPage.stories.tsx`](../../../../design-system/src/OverdueInvoicesPage.stories.tsx),
built from the design system's `StatTile` and `MetricChart` and Carbon's own
components. It shows:

- the period (this quarter, last quarter, this year) and the grain (day,
  week, month, quarter), which become the metric's input;
- the count for the period and its change from the period before;
- the chart by region, one switch from a table of the same numbers;
- the subscribe control: when this quarter's count goes above or below a
  number, or every day, every Monday or on the 1st at a local hour;
- the person's own subscriptions, each ended from its row.

The page decides nothing. [`page.ts`](./page.ts) turns the choices into the
capabilities' inputs and calls the REST routes; a number the subscription
cannot take comes back as the capability's `invalid_input` issue on that
field, and every other refusal is a screen state by its code. Each story is
one state: the overview, one region, loading, empty, error, denied, consent
needed, subscribing, subscribed, a schedule, the number refused and the
limit reached.

```mermaid
flowchart LR
  subgraph page["The page (Storybook story)"]
    CH["Period and grain"]
    TILE["StatTile"]
    CHART["MetricChart<br/>chart or table"]
    SUB["Subscribe control"]
    LIST["Your subscriptions"]
  end
  CLIENT["page.ts<br/>createMetricsPageClient"]
  CH --> CLIENT
  SUB --> CLIENT
  LIST -->|"End"| CLIENT
  CLIENT -->|"GET /v1/metrics/overdue-invoices"| M["count_overdue_invoices"]
  CLIENT -->|"POST /v1/metric-subscriptions"| S["subscribe_metric"]
  CLIENT -->|"GET /v1/metric-subscriptions"| L["list_metric_subscriptions"]
  CLIENT -->|"POST /v1/metric-subscriptions/{id}/end"| E["end_metric_subscription"]
  M --> TILE
  M --> CHART
```

### The billing overview page

The billing overview is
[`DashboardPage.stories.tsx`](../../../../design-system/src/DashboardPage.stories.tsx),
the design system's `Dashboard` over
[`dashboard-page.ts`](./dashboard-page.ts). The page asks
`describe_dashboard` for the billing overview in the browser's time zone,
then calls each panel's metric with the exact input that answer gave, one
call per panel, so each panel loads and fails alone. Which panels a person
sees is `describe_dashboard`'s answer, and every number is its metric's: the
page counts nothing. Each call's query key starts with the `resource_type`
its capability declares, so an app that mounts the design system's live
layer keeps the page current. Each read carries the live layer's deadline
and its query's signal, goes through `answerOf` and shows through
`heldOutcome`: a refetch that fails for a passing reason leaves the answer
on screen, and a refusal saying the reader may no longer read it replaces
the answer until a read answers again. Each story is one reader: everyone's regions,
one region, and a reader who may not read invoice files.

```mermaid
flowchart LR
  subgraph dpage["The page (Storybook story)"]
    DB2["Dashboard"]
  end
  DCLIENT["dashboard-page.ts<br/>createDashboardPageClient"]
  DB2 --> DCLIENT
  DCLIENT -->|"1. GET /v1/dashboards/billing_overview?time_zone"| DD["describe_dashboard"]
  DCLIENT -->|"2. one GET per panel, with its input"| DM["count_overdue_invoices<br/>count_attached_files"]
```

## Subscriptions

`defineMetricSubscriptions` gives the app five capabilities under one scope,
`billing:metric_subscription.manage`: subscribe, change, end and list one's
own, and `record_metric_evaluation`, which only the job calls. A
subscription belongs to the person who made it, and nobody subscribes
someone else. It stores the metric's input without its period, the time zone
and the trigger. A threshold subscription watches this quarter to date.

Evaluating while the person is away needs the person's consent for the app,
which the kernel keeps and an app cannot read. So before it subscribes, the
page asks the kernel through the same exchange the job uses
(`subscribeConsent`). With no consent, the answer is the kernel's consent
page, and the person grants it there before the subscription is made.

```mermaid
sequenceDiagram
  participant P as Page
  participant A as App
  participant K as Kernel /token
  P->>A: subscribe: above 20
  A->>K: act_sub, the app's client credentials
  K-->>A: invalid_grant (no consent)
  A-->>P: the kernel's consent page
  P->>K: the person grants consent
  P->>A: subscribe: above 20
  A->>K: act_sub
  K-->>A: a token acting for the person
  A->>A: subscribe_metric as the person
  A-->>P: the subscription, armed
```

## The tick and the job

The host calls the tick once a minute ([`jobs.ts`](./jobs.ts)). It runs two
jobs in order, each under its own service principal, so a notice staged in
a tick is sent in the same tick:

1. `evaluate_metric_subscriptions` reads the due subscriptions through
   `list_due_metric_subscriptions`, which only a holder of the visibility
   bypass may call. For each, it exchanges at the kernel for a token acting
   for the subscriber ([`exchange.ts`](./exchange.ts)), asks the metric under
   that token, and calls `record_metric_evaluation` under it with the
   result. That capability records the evaluation and stages the
   notification in one transaction, keyed on the subscription and its fire
   time, so a retried or overlapping run sends nothing twice. The job writes
   nothing itself.
2. `deliver_notifications` sends what is staged. Locally and in the tests the
   message provider is the capture provider, which records each message and
   reaches no address, and the address lookup is a seeded double.

A threshold notifies when the count crosses the line and when it comes back,
and sends nothing while it stays over. The metric is confidential, so the
email names it and says it crossed, with no number in it. Its one link is the
app's page for the subscription, `/metric-subscriptions/{id}` on the app's
configured origin. A subscriber who withdraws consent or loses the read scope
gets no number: the subscription ends and one `metric.subscription_ended`
says so. A failed tick job does not stop the other: the tick runs both and
then fails with the first failure.

```mermaid
sequenceDiagram
  participant T as Tick
  participant J as Evaluation job
  participant K as Kernel /token
  participant R as Registry and pipeline
  participant D as Drain
  participant C as Capture inbox
  T->>J: run as svc_metric_evaluation
  J->>R: list_due_metric_subscriptions (bypass)
  R-->>J: due subscriptions
  J->>K: act_sub = subscriber
  K-->>J: token acting for the subscriber
  J->>R: count_overdue_invoices as the subscriber
  R-->>J: value
  J->>R: record_metric_evaluation (keyed on the fire time)
  R->>R: record and stage metric.threshold_crossed, one transaction
  T->>D: deliver_notifications as the drain service
  D->>C: one email, one link to /metric-subscriptions/{id}
```

## Walk the journeys

No app in this repository serves the page or connects an assistant through
the kernel's sign-in, so each journey is walked here as far as the
repository goes:

| Journey | Walk it |
| --- | --- |
| See the count, the chart by region and the same numbers in the table | `pnpm run storybook`, then open `http://localhost:6006/?path=/story/metrics-overdueinvoicespage--overview` and switch to the table |
| A person who sees one region gets that region alone | The `one-region` story; `live/metrics.test.ts` proves each person's count against a hand count |
| Subscribe above a number and get one email | The `consent-needed` and `subscribed` stories; `live/metrics-journeys.test.ts` subscribes through the page's calls, crosses the line and finds one notice in the capture inbox |
| Ask an assistant how many invoices are overdue by region | `live/metrics-journeys.test.ts` connects a real MCP client over HTTP and gets the numbers the page shows |
| Open the billing overview and read what each number counts | `pnpm run storybook`, then open `http://localhost:6006/?path=/story/metrics-dashboardpage--overview` and open "What this counts" on a tile |
| A person who sees one region gets that region alone on every panel | The `one-region` story; `live/metric-visibility.test.ts` proves each panel's input answers what a direct metric call answers |
| A person who may not read invoice files sees the overdue panels alone | The `overdue-only` story; `dashboard-page.test.ts` calls only the metrics `describe_dashboard` answered |
| Ask an assistant for the billing overview | `node scripts/model-probe.mjs test/live/metrics-dashboard-probe.test.ts`: a real model reads `describe_dashboard`, calls each metric and names it beside its number |

## Run the tests

| Test | What it proves |
| --- | --- |
| [`metrics-example.test.ts`](../../../test/metrics-example.test.ts) | Both metrics build, declare the list form, and are projected as MCP tools whose descriptions name unit, grains and dimensions, then definition, owner and version; `describe_dashboard` lists the billing overview, and every seeded person may call it |
| [`live/metric-visibility.test.ts`](../../../test/live/metric-visibility.test.ts) | `checkMetricVisibility` passes over the registry, pipeline and seed with two people of disjoint regions and a bypass holder; each asker's attached-files count equals a count written by hand; the billing overview follows the reader's scopes, and each panel's input answers what a direct metric call answers |
| [`metrics-dashboard-probe.test.ts`](../../../../../test/live/metrics-dashboard-probe.test.ts) | The model probe (`scripts/model-probe.mjs`): asked for the billing overview, a real model calls `describe_dashboard`, then each metric, and answers with their numbers and names |
| [`live/metrics.test.ts`](../../../test/live/metrics.test.ts) | Alice, Bob, a person with no invoices and a bypass holder each get a value, a previous value and every month and region equal to a count written by hand from the seed, in UTC and Asia/Dubai; an ended membership counts nothing |
| [`live/metrics.at-scale.test.ts`](../../../test/live/metrics.at-scale.test.ts) | The same, with the value checked against plain SQL, at a few thousand invoices; at 100,000 when `LIVE_METRICS_AT_SCALE` is set, with the table below |
| [`dashboard-page.test.ts`](../../../test/dashboard-page.test.ts) | The billing overview page asks `describe_dashboard` in the browser's time zone, then each panel's metric with the input it returned, one call per panel so each fails alone; a refusal by its code; the routes and query keys the capabilities declare; and imports that reach no server code |
| [`metrics-page.test.ts`](../../../test/metrics-page.test.ts) | The page's periods and input; each state of the subscribe control from what the routes answer; the exchange's request and the refusals it reads; the tick's order |
| [`live/metrics-journeys.test.ts`](../../../test/live/metrics-journeys.test.ts) | No consent sends the person to the kernel's consent page; then a threshold subscription, invoices falling due past it, one tick and exactly one `metric.threshold_crossed` in the capture inbox with its link; the next tick sends nothing; a real MCP client gets the page's numbers |

```sh
pnpm exec vitest run --project test-node packages/capability/test/metrics-example.test.ts packages/capability/test/metrics-page.test.ts packages/capability/test/dashboard-page.test.ts
pnpm exec vitest run --project test-live packages/capability/test/live/metrics.test.ts packages/capability/test/live/metrics-journeys.test.ts packages/capability/test/live/metric-visibility.test.ts
node scripts/model-probe.mjs test/live/metrics-dashboard-probe.test.ts
```

## Measured at 100,000 invoices

`contracts/guides/scale.md` holds a list to p95 under 300 ms for a narrow, a
middle and a wide caller. This is the metric at that size, run once, through
the pipeline over REST as the billing runtime role, a period of 20 months by
month and region (the widest series a caller asks for):

```sh
LIVE_METRICS_AT_SCALE=1 pnpm exec vitest run --project test-live packages/capability/test/live/metrics.at-scale.test.ts
```

Machine: a desktop processor (16 threads), 30 GB RAM, load under 3
and 16 GB available, PostgreSQL 17.11, `shared_buffers` 512MB. Seed: 100,000
invoices over 600 due dates and five regions, one in five approved. 40 timed
calls after 3 untimed.

| caller | sees | overdue value | p50 ms | p95 ms |
| --- | --- | --- | --- | --- |
| narrow | 0.5% | 500 | 25.1 | 26.0 |
| middle | 10% | 10,000 | 54.4 | 59.1 |
| half | 50% | 40,000 | 84.9 | 90.1 |
| wide | every invoice (bypass) | 80,000 | 35.3 | 37.9 |

Every caller is far under 300 ms. The cost follows the number of rows a
caller counts, not the table: the narrow caller reads their member rows and
the partial index on `due_at`, so the table could grow without moving their
number. The wide caller is quicker than the half caller because the bypass
holder's statement carries no member filter at all.

## Read the code

| Concern | File |
| --- | --- |
| The declaration and handler | [`capability.ts`](./capability.ts) |
| The count's SQL | [`overdue.ts`](./overdue.ts) |
| The registry and the dashboard | [`app.ts`](./app.ts) |
| The files count's SQL | [`attached-files.ts`](./attached-files.ts) |
| The page's calls | [`page.ts`](./page.ts) |
| The page | [`OverdueInvoicesPage.stories.tsx`](../../../../design-system/src/OverdueInvoicesPage.stories.tsx) |
| The kernel exchange | [`exchange.ts`](./exchange.ts) |
| The tick | [`jobs.ts`](./jobs.ts) |
| The subscription capabilities and notices | [`metric-subscription.ts`](../../metric-subscription.ts) |
| The evaluation job | [`metric-evaluation-job.ts`](../../metric-evaluation-job.ts) |
| The seed | [`seed.ts`](./seed.ts) |
| The metric's input, output and define-time checks | [`metric.ts`](../../metric.ts) |
| The query and the time-zone bucketing | [`metric-query.ts`](../../../../runtime-pg/src/metric-query.ts) |
| The composition root of the live tests | [`live/metrics-compose.ts`](../../../test/live/metrics-compose.ts) |
