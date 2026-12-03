# Invoice approval

This example is one business operation, "approve an invoice", declared once
as a **capability** (a named, typed, permission-checked and audited
operation) and run through the real `@yourfriendaaron/capability` pipeline.
The declaration in [`capability.ts`](./capability.ts) is the only place
`approve_invoice` is described. The API route, the tool an AI assistant
sees, the web app's adapter, scheduled jobs and the command line all come
from it, and every one of them reaches the same permission check, the same
transaction and the same audit row. Beside it sits `request_invoice_summary`,
which shows the other half of the idea: when a declaration says an operation
uses the app's own AI model, the AI assistant surface leaves it out without
anyone writing that rule twice.

The example also lets the people who work on an invoice attach a PDF to it
and download it again. The file is seen by exactly the people who see the
invoice, it is checked to really be a PDF and scanned before anyone can
download it, and every download link is audited. "A file on the invoice"
below walks through it.

The example is teaching code and is not deployed. Its unit tests run the
approval against an in-memory double that behaves like a transaction; its
live test runs the files on Postgres and an S3-compatible store.

## The parts

```mermaid
flowchart LR
  subgraph surfaces["Surfaces: one projection of the registry per kind of caller"]
    REST["REST: POST /v1/invoices/{invoice_id}/approval"]
    MCP["MCP tool for AI assistants"]
    UI["Web app UI adapter"]
    JOB["Scheduled job"]
    CLI["Command line"]
  end
  REG["the app's registry<br/>app.ts"]
  PIPE["createInvoker pipeline<br/>authenticate, authorize, admit,<br/>validate, execute, audit, commit"]
  DOM["domain.ts<br/>approveSubmittedInvoice"]
  PER["persistence.ts<br/>InvoiceTransaction interface"]
  DB[("Your app's transaction<br/>you implement this")]
  OUT[("Audit outbox<br/>same transaction")]
  surfaces -->|"walk the registry"| REG
  surfaces -->|"invoke"| PIPE
  PIPE -->|"calls handler"| DOM
  DOM --> PER
  PER --> DB
  PIPE -->|"stages one row"| OUT
```

Each file holds one concern (the stored files have their own table under
"A file on the invoice"):

| File | What it holds | What it never holds |
| --- | --- | --- |
| [`capability.ts`](./capability.ts) | The two declarations: scopes, input and output schemas, REST route, failure states, audit settings, and a one-line handler | Business rules |
| [`domain.ts`](./domain.ts) | The approval rules: what may be approved, what counts as a retry, what is a conflict | Transport, scopes, audit, clock, a global connection |
| [`persistence.ts`](./persistence.ts) | The `InvoiceTransaction` and `SubmissionTransaction` interfaces, the notification staging port, and the invoice's erasure statement (`pgInvoiceRecords`) | The approval's database implementation: your app supplies it |
| [`notifications.ts`](./notifications.ts) | The notification kind that tells the approver, and the approval window's timing | Sending: the drain job does that |

## One approval, end to end

Here a user's AI assistant approves invoice version 4. The assistant is the
acting service; the user it acts for is the approver.

```mermaid
sequenceDiagram
  participant S as Surface
  participant P as Pipeline
  participant U as Unit of work
  participant H as Handler and domain
  participant O as Audit outbox
  S->>P: approve_invoice with invoice_id and expected_version 4
  P->>P: check token, then scope billing:invoice.approve
  P->>P: parse input against the strict schema
  P->>U: begin on domain billing, read-write
  P->>U: audit_state.before reads the invoice state
  P->>H: handler with the effective user
  H->>U: find the invoice
  H->>U: approveIfVersion compares and increments in one write
  U-->>H: approved invoice, version 5
  H-->>P: invoice
  P->>P: parse output, dropping private fields
  P->>O: stage the success row inside the unit
  P->>U: commit the approval and the row together
  P-->>S: 201 with the approved invoice
```

The steps run in this order on every surface, and no surface can reorder or
skip them. The full list is "The pipeline" in
[`contracts/capability.md`](../../../../../contracts/capability.md).

## What each mechanism guarantees

### Permission is checked before anything is read

The pipeline checks `required_scope` (`billing:invoice.approve`) against the
caller's token before it opens a transaction. A scope is a named permission
the token carries; roles are never consulted. A caller without the scope gets
`403 forbidden`, the invoice is never read, and a `denied` row with
`denied_reason: missing_scope` is still written. Invalid input stops the same
way: an unknown field is rejected rather than stripped, and nothing is
opened.

### The approval rules

`approveSubmittedInvoice` decides in this order. The retry check comes before
the version check: a retry carries the version the caller saw before its own
approval, so checking the version first would turn every honest retry into a
conflict.

```mermaid
flowchart TD
  A["find the invoice"] --> B{"found?"}
  B -->|no| NF["404 not_found"]
  B -->|yes| C{"already approved?"}
  C -->|yes| D{"same approver and<br/>same version approved from?"}
  D -->|yes| R["return the approval<br/>no new write"]
  D -->|no| C1["409 conflict<br/>already_approved"]
  C -->|no| E{"version matches<br/>expected_version?"}
  E -->|no| C2["409 conflict<br/>version_mismatch"]
  E -->|yes| F{"state is submitted?"}
  F -->|no, still a draft| NS["422 billing.invoice_not_submitted"]
  F -->|yes| G["approveIfVersion"]
  G -->|"row changed underneath"| C3["409 conflict<br/>version_mismatch"]
  G -->|written| OK["approved, version + 1"]
```

The invoice has three states, and approval is final:

```mermaid
stateDiagram-v2
  [*] --> draft
  draft --> submitted: submit_invoice
  submitted --> approved: approve_invoice
  approved --> [*]
```

A retry is recognised by `(invoice, version approved from, approver)`. A
retry still passes the scope check and still writes its own audit row; only
the business write is skipped. Adding notes, reopening or payment would break
that identity, so the model would need revisiting first.

### No lost updates

The declaration names `expected_version` as its concurrency field, which the
registry requires of a write that targets an existing record
([`CAP-22`](../../../../../contracts/capability.md)). The domain's early read
is not a lock. `approveIfVersion` must compare the version, increment it and
record the approver in one statement, and return nothing when the row moved.
The domain turns that into `409 conflict` instead of overwriting.

### The approval and its audit row commit together, or neither does

One unit of work spans the handler, the output check and the audit row. On
success the row is staged into that unit and commits with the approval. When
anything fails, the unit rolls back and the error row is written outside it,
so a failure is recorded but leaves no business change behind.

| What goes wrong | Transaction opened? | Business write kept? | Audit row |
| --- | --- | --- | --- |
| Missing scope | no | no | `denied`, `missing_scope` |
| Invalid input | no | no | `error`, `invalid_input` |
| Unknown invoice, draft, stale version | yes, rolled back | no | `error`, with the code |
| Lost race at the conditional write | yes, rolled back | no | `error`, `conflict` |
| Output fails its schema | yes, rolled back | no | `error`, `internal_error` |
| Outbox refuses the row | yes, rolled back | no | `error`, `internal_error` |
| Handle is not an `InvoiceTransaction` | yes, rolled back | no | `error`, `internal_error` |

The audit row records what changed without recording content. `audit_state`
reads the invoice's `state` inside the unit before the handler runs and again
from the output, and the row carries only their SHA-256 digests and the
versions (`4` and `5`). The words `submitted` and `approved` never appear in
it ([`AUD-16`](../../../../../contracts/audit.md)).

### Who approved it

When a service acts for a user, the token names both: the acting service
(`principal`) and the user it acts for (`acting_for`). The handler passes
`ctx.acting_for.sub` to the domain, so the user owns the approval. The audit
row keeps both, so you can always see that an agent did it on the user's
behalf.

### Which surfaces offer it

`approve_invoice` lists all five surfaces. `request_invoice_summary` lists
none, so the registry derives them from its declared facts
([`CAP-15`](../../../../../contracts/capability.md)). Its `side_effects`
include `inference` (the queued work calls the app's own model), and the
derivation withholds MCP. An AI assistant brings its own model, so it never
gets the app's model behind a tool; it would get a separate capability
instead ([`MCP-15`](../../../../../contracts/mcp.md)).

| Capability | REST | MCP | UI | Job | CLI |
| --- | --- | --- | --- | --- | --- |
| `approve_invoice` | offered | offered | offered | offered | offered |
| `request_invoice_summary` | offered: it has a route | withheld: `inference` | not named | offered | offered |

The file capabilities' surfaces are in "A file on the invoice" below.

Every adapter mounts by walking the registry, so this example writes no
route, tool or command handler of its own
([`CAP-13`](../../../../../contracts/capability.md)). The MCP adapter names
the tool `<app>_approve_invoice` and derives its hints from `side_effects`.

### An invoice is seen by its members alone

Every capability on an invoice, and on a file it holds, declares the
invoice's visibility: a caller who is not one of the invoice's members, the
people who work on it, gets `404 not_found`, exactly as if the invoice did
not exist. The members are rows of `billing.invoice_members`; [`visibility.ts`](./visibility.ts)
answers the pipeline's check, and row-level security on the invoices and the
files is the second check
([`migrations/`](./migrations/)).

## A file on the invoice

A person attaches a PDF in two steps, and the file's bytes never pass
through the app: the browser sends them straight to the object store on a
short-lived link (the docs call it a presigned link).

```mermaid
sequenceDiagram
  participant B as Browser
  participant A as App
  participant S as Object store
  participant X as Scanner
  B->>A: reserve_invoice_file (name, type, size)
  A-->>B: upload link, 15 minutes, this size and type only
  B->>S: PUT the PDF
  B->>A: confirm_invoice_file
  A->>S: read its size and first 4 KiB
  A-->>B: "Scanning" (quarantined)
  A->>X: scan it, after the commit
  X->>A: record_invoice_file_scan: clean
  B->>A: issue_invoice_file_link
  A-->>B: download link, 5 minutes, as an attachment
  B->>S: GET the PDF, under its own name
```

| What goes wrong | What the person sees | What is kept |
| --- | --- | --- |
| An HTML page renamed to `.pdf` | `415 unsupported_media_type` | The file is marked rejected and the upload deleted |
| An upload of another size | `413 payload_too_large` | The same |
| A download before the scan says clean | `409 billing.file_not_ready` | Nothing changes |
| The scanner finds malware | The file shows as blocked | The upload is deleted, the verdict audited and logged by the file's id |
| Someone who is not a member of the invoice asks | `404 not_found` | A `denied` audit row |
| More than 30 reserves a minute | `429 rate_limited` | A `denied` audit row |

The audit row of each step names the invoice and the file's id. The file's
name, its storage key and the links never reach an audit row or a log line.

An AI assistant can list an invoice's files and see each one's name, type,
size and state, and never a link: a link in its transcript would let anyone
who reads it download the file. It points the person to the invoice instead.

| Part | File |
| --- | --- |
| The file kind (PDF, 10 MiB, scanned) and its capabilities | [`files.ts`](./files.ts) |
| The scanner port, the two after-commit effects and the scan drain | [`scanning.ts`](./scanning.ts) |
| The files table the app binds | [`persistence.ts`](./persistence.ts) `InvoiceFileRows`, bound to runtime-pg's `createPgStoredFiles` |
| Erasing an invoice, files and all | [`erasure.ts`](./erasure.ts), and `pgInvoiceRecords` in [`persistence.ts`](./persistence.ts) |
| The scheduled files prune and its timing | [`jobs/prune-invoice-files.ts`](./jobs/prune-invoice-files.ts) |
| The registry over its ports | [`app.ts`](./app.ts) |

The example binds no real scanner: the scanner is a provider a client
contracts, so its tests bind a fake that records what it was sent, and play
the scanner's verdict themselves. A confirm stages the scan; if that send
fails, the file waits quarantined and the scheduled drain
(`resend_invoice_file_scans`, every 10 minutes) sends it again.

Surfaces left out on purpose, because a link or a verdict is
security-sensitive:

- `reserve_invoice_file` and `issue_invoice_file_link` are on `rest` and `ui` only (CAP-15 (a)): each issues a link, a bearer credential, so no agent, job or command line is handed one.
- `record_invoice_file_scan` is on `job` and `cli` only, never `mcp` (CAP-15 (a)): a verdict is what lets a file be downloaded.
- `erase_invoice` is on `rest`, `ui` and `cli` only, never `mcp` or `job` (CAP-15 (b)): a hard delete keeps nothing to restore from.
- `prune_invoice_files` is on `job` and `cli` only, never `mcp` (CAP-15 (b)): it hard-deletes rows and stored copies.
- `resend_invoice_file_scans` is on `job` and `cli` only, never `mcp` (CAP-15 (b)): the drain's own send runs as a scheduled job or an operator's command.

### Removing a file, and erasing an invoice

Removing a file (`delete_invoice_file`) is a soft delete: from that moment
nobody can list it or get a download link to it (`404 not_found`), and its
row and stored copy stay for 30 days in case it was a mistake. Erasing the
invoice (`erase_invoice`) is the declared erasure path
([`DATA-20`](../../../../../contracts/data.md)): one transaction removes the
invoice, its members, and every file row with its search entries, and each
file's stored copy is deleted once that transaction commits. A download link
handed out just before stops working at once, because the object it points to
is gone.

A scheduled prune ([`jobs/prune-invoice-files.ts`](./jobs/prune-invoice-files.ts),
`prune_invoice_files`, every hour) keeps the store and the table in step:

| What it finds | What it does |
| --- | --- |
| A file reserved but never confirmed, older than 2 hours 20 minutes | Deletes the row and anything uploaded |
| A removed file past its 30 days | Deletes the row and the stored copy |
| A stored copy under `billing/` that no row holds, older than 2 hours 20 minutes | Deletes it |
| A ready file whose stored copy vanished | Marks it `missing` and logs `stored_file_missing` at error level by the file's id; never deletes the row |

The 2 hours 20 minutes is the upload link's 15 minutes, then one hour's
period, the 5 minutes' jitter and one missed run, so a file uploaded at the
last moment of its link is never pruned before it can be confirmed.

**Deletion procedure** ([`DATA-19`](../../../../../contracts/data.md)): an
erased invoice's file rows and search entries go in the erasure's
transaction, and its stored copies are deleted once it commits. A deletion
that fails then leaves a copy no row holds, which the prune deletes once it
is older than the 2 hours 20 minutes, at the next run after that: within 4
hours 25 minutes of the erasure. The bucket keeps versions, and the store
expires noncurrent versions after 7 days, so no version of an erased file's
bytes outlives the erasure by more than 7 days, 4 hours and 25 minutes
(`ERASED_FILE_WINDOW_SECONDS`).

### Changes to the declaration are caught

The serialized registry and the surface matrix above are committed as
[`capability-snapshot.json`](../../../../conformance/test/capability-snapshot.json)
and [`surface-matrix.json`](../../../../conformance/test/surface-matrix.json).
[`capability-snapshot.test.ts`](../../../../conformance/test/capability-snapshot.test.ts)
fails when the live registry moves, and names a change that makes a
capability more permissive: a widened scope, an added surface, a lower data
class, a dropped audit row, or `inference` dropped from the summary
capability ([`CAP-14`](../../../../../contracts/capability.md)).

## Submitting tells the approver

When you submit a draft invoice, you pick its approver from the people the
app has recorded as approvers, and that person gets an email: "An invoice
from Ada Lovelace waits for your approval", with one link to the invoice.
Your submit never waits for the email, and a mail outage never fails it.

```mermaid
sequenceDiagram
  participant S as Submitter
  participant P as Pipeline
  participant U as Billing unit of work
  participant J as Scheduled drain job
  participant K as Kernel address lookup
  participant M as Mail provider
  S->>P: submit_invoice with an approver_id
  P->>U: begin on domain billing
  U->>U: the recorded approver, draft to submitted
  U->>U: stage one notification row for the approver's sub
  P->>U: commit the invoice, the row and the audit row together
  P-->>S: 201, naming who will be told
  J->>J: deliver_notifications, once a minute
  J->>K: resolve the approver's address at send time
  J->>M: send under the row's key
  J->>J: record sent on the row
```

What each part guarantees:

| Guarantee | How |
| --- | --- |
| The right person is told | The input picks a recorded approver; the email goes to the kernel subject on that record, never to anything typed in ([`NTF-01`](../../../../../contracts/notifications.md)) |
| Told only if the submit happened | The notification row commits with the invoice or rolls back with it ([`NTF-03`](../../../../../contracts/notifications.md)) |
| A mail outage never fails the submit | Nothing is sent on the request; the drain retries a failure later under the same key ([`NTF-08`](../../../../../contracts/notifications.md)) |
| Nothing confidential leaves in the email | The kind is `internal`: the submitter's name and a link; the invoice itself stays behind sign-in ([`NTF-04`](../../../../../contracts/notifications.md), [`NTF-05`](../../../../../contracts/notifications.md)) |
| You can see whether they were told | `read_invoice`, the invoice's page, reads the notice's status through the notifications domain's `read_notification_status`, so its caller holds `notifications:notification.read` beside `billing:invoice.read`, and only an invoice's members see either |

The notification kind `billing.invoice_awaits_approval` and the approval
window are in [`notifications.ts`](./notifications.ts). The window is how
long the notice may wait to reach the approver: seven days, after which the
drain records it `expired` instead of sending it late, and the invoice's page
says so. It covers the drain's one-minute period, its jitter, one missed run
and the approver's two working days to react, and a test fails if a change
breaks that relation
([`ARCH-22a`](../../../../../contracts/architecture.md)).

The drain job is
[`jobs/deliver-notifications.ts`](./jobs/deliver-notifications.ts). The
tests bind it to a capture provider that records each email in memory and a
seeded stand-in for the kernel's address lookup, so no real address is ever
reached. In your app you bind your mail provider's service integration, the
kernel's lookup, and the PostgreSQL notifications store of
[`@yourfriendaaron/runtime-pg`](../../../../runtime-pg/README.md).

## Run the tests

From the repository root, after `pnpm install`:

```sh
pnpm exec vitest run --project test-node \
  packages/capability/test/invoice-approval.test.ts \
  packages/capability/test/invoice-files.test.ts \
  packages/conformance/test/capability-snapshot.test.ts
```

`pnpm test` runs them with everything else. They drive the real invoker and
the real `runCli` adapter, with synthetic callers, a copy-on-write
transaction and outbox double, the fake object store and an in-memory files
table. They assert committed state and audit rows, not calls to `commit()`.
They prove no SQL isolation, grants or row-level security.

The live test proves those, for the files: the migrations under created
roles, row-level security, and the real S3-compatible store with a fake
scanner. It needs the live Postgres and the store, both from the root `compose.yaml`:

```sh
docker compose up -d --wait   # with the LIVE_* values compose.yaml's header names
pnpm exec vitest run --project test-live packages/capability/test/live/invoice-approval.test.ts
docker compose down -v
```

The approval's `InvoiceTransaction` has no Postgres implementation here; only
its in-memory double runs it.

## Read the code

| Concern | File |
| --- | --- |
| The declarations, scopes and handler | [`capability.ts`](./capability.ts) |
| Approval rules, retry identity, summary queueing | [`domain.ts`](./domain.ts) |
| The approval notice and the approval window | [`notifications.ts`](./notifications.ts) |
| The drain job that sends it | [`jobs/deliver-notifications.ts`](./jobs/deliver-notifications.ts) |
| The transaction interface you implement | [`persistence.ts`](./persistence.ts) |
| Pipeline, outbox, CLI and failure tests | [`invoice-approval.test.ts`](../../../test/invoice-approval.test.ts) |
| The files' decisions and audit rows | [`invoice-files.test.ts`](../../../test/invoice-files.test.ts) |
| The files end to end on Postgres and the store | [`live/invoice-approval.test.ts`](../../../test/live/invoice-approval.test.ts) |
| Registry snapshot and surface matrix gate | [`capability-snapshot.test.ts`](../../../../conformance/test/capability-snapshot.test.ts) |
| The pipeline itself | [`pipeline.ts`](../../pipeline.ts) |
| How surfaces are derived | [`descriptor.ts`](../../descriptor.ts) |
| The CLI and MCP adapters | [`surfaces/cli.ts`](../../surfaces/cli.ts), [`surfaces/mcp.ts`](../../surfaces/mcp.ts) |

In your own app the three concerns live in `src/capabilities/billing/`,
`src/domain/billing/` and `src/db/billing/`, and your `InvoiceTransaction`
implementation stages the audit outbox row in the same transaction. The
example's boundaries and adoption notes are in
[`templates/reference-implementations.md`](../../../../../templates/reference-implementations.md#invoice-approval-a-domain-decision-through-the-real-pipeline).
