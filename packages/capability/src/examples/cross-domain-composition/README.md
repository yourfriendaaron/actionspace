# Cross-domain composition

Billing issues an invoice, and it needs a fact that purchasing owns: is this
purchase order approved, and for how much? This example shows the one way
one domain (a part of an app with its own data and its own database role)
gets that fact from another. Billing calls purchasing's capability (one
business operation, described once) through `ctx.invoke`. It never imports
purchasing's code or queries purchasing's tables.

That matters because the nested call is a full call. Purchasing checks its
own permission, opens its own read-only database handle, validates its own
output and writes its own audit row, all for the same person and the same
request. Composition can never be a back door around a check.

## The parts

```mermaid
flowchart LR
  subgraph billing["billing domain"]
    II["issue_invoice<br/>capabilities/billing/issue-invoice.ts"]
    DOM["issueForApprovedPurchaseOrder<br/>domain/billing/invoice.ts"]
    BW["invoiceWriter<br/>db/billing/persistence.ts"]
  end
  subgraph purchasing["purchasing domain"]
    RPO["read_purchase_order<br/>capabilities/purchasing/read-purchase-order.ts"]
    PR["purchaseOrderReader<br/>db/purchasing/persistence.ts"]
  end
  P(["pipeline: invoke()"])
  II -- "ctx.invoke(readPurchaseOrder)" --> P
  P --> RPO
  RPO --> PR
  II --> DOM
  DOM --> BW
```

The only arrow between the two boxes runs through the pipeline. Both
capabilities live in one private `Registry`, `compositionRegistry`, defined in
`issue-invoice.ts`.

| Part | What it does |
|---|---|
| `read_purchase_order` | Reads one purchase order. Scope `purchasing:purchase_order.read`, `side_effects: ["read"]`, `GET /v1/purchase-orders/{purchase_order_id}`. Throws `not_found` when no order carries the id. |
| `issue_invoice` | Issues one invoice from an approved order. Scope `billing:invoice.issue`, `side_effects: ["write"]`, `POST /v1/invoices`. Its handler invokes the read, then calls billing's domain function. |
| `issueForApprovedPurchaseOrder` | Billing's own rule. The order arrives as validated data, never as a purchasing object. Refuses an unapproved order, returns an existing invoice on retry, creates otherwise. |
| `invoiceWriter`, `purchaseOrderReader` | Each domain's persistence boundary. Each checks the handle it is given has the methods it needs, and throws `internal_error` if not. |

## The main journey

A caller with both scopes posts `{ invoice_id: "inv_01", purchase_order_id: "po_01" }`.

```mermaid
sequenceDiagram
  autonumber
  participant C as Caller (REST)
  participant P as Pipeline
  participant B as issue_invoice handler
  participant R as read_purchase_order handler
  participant A as Audit outbox
  C->>P: invoke(issue_invoice, input, ctx, meta)
  P->>P: billing scope check
  P->>P: begin billing unit (read-write)
  P->>B: handler(input, ctx)
  B->>P: ctx.invoke(readPurchaseOrder, { purchase_order_id })
  P->>P: purchasing scope check
  P->>P: begin purchasing unit (read-only)
  P->>R: handler
  R-->>P: { purchase_order }
  P->>A: stage purchasing row (not on any unit)
  P->>P: commit purchasing unit
  P-->>B: validated purchase_order
  B->>B: issueForApprovedPurchaseOrder: create invoice
  P->>A: stage billing row on the billing unit
  P->>P: commit billing unit
  P-->>C: 201 { invoice }
```

The test pins this exact order: `begin:billing`, `begin:purchasing`,
`audit_unattached`, `commit:purchasing`, `create:invoice`, `audit_in_unit`,
`commit:billing`. Two units of work, two audit rows, one correlation id.

## What the nested call keeps and what it redoes

`ctx.invoke` takes only a capability and its input. It has no parameter for a
principal, a surface or a correlation id, so a handler cannot swap them. The
pipeline (`packages/capability/src/pipeline.ts`) calls `run` again with the
caller's verified context and the original request metadata.

| Carried over from the caller | Done again, by the callee's own declaration |
|---|---|
| Verified principal (who is acting) | Scope check against `purchasing:purchase_order.read` |
| `correlation_id` | Input validation against its own schema |
| Originating surface (`rest` here) | A unit of work bound to the `purchasing` domain, read-only because it declares no write |
| | Output validation |
| | Its own audit row, `purchasing.read_purchase_order` |
| | `ctx.invoked_by` set to `issue_invoice` |

No authorization is inherited and no transaction is shared. The domain of
each unit comes from the first segment of the capability's `resource_type`
(`purchasing.purchase_order`, `billing.invoice`). The rule is
[`CAP-02`](../../../../../contracts/capability.md) "Between domains in one
app, the same path".

## Two transactions, and why that is the right line

The purchasing read commits before billing writes. Nothing makes the read
and the write atomic. If you need a write in one domain to be atomic with
another domain's effect, that is one capability in one domain, not a
composition: [`CAP-20`](../../../../../contracts/capability.md) splits
operations that cannot commit in one local transaction.

The read's audit row is staged outside any unit, because a read-only handle
cannot write the outbox. The write's row is staged on the billing unit, so it
commits or rolls back with the invoice.

## When something fails

Every failure rolls billing back, and both audit rows still land.

```mermaid
flowchart TD
  S["issue_invoice called"] --> Q1{"caller holds<br/>purchasing scope?"}
  Q1 -- no --> F1["nested read denied: 403 forbidden<br/>purchasing row: denied, missing_scope<br/>billing row: error, forbidden<br/>billing rolled back"]
  Q1 -- yes --> Q2{"purchase order exists?"}
  Q2 -- no --> F2["404 not_found<br/>both units rolled back<br/>both rows: error"]
  Q2 -- yes --> Q3{"state is approved?"}
  Q3 -- no --> F3["422 billing.purchase_order_not_approved<br/>purchasing committed, billing rolled back<br/>purchasing row: success, billing row: error"]
  Q3 -- yes --> Q4{"invoice id already used?"}
  Q4 -- "same order" --> OK2["return existing invoice<br/>no second write"]
  Q4 -- "different order" --> F4["409 conflict"]
  Q4 -- no --> OK["201 invoice issued"]
```

A denied nested read never opens a purchasing handle: the scope check runs
before any database access. The composing row still names the invoice, so
you can see from the audit log what the caller was trying to do.

A retry with the same input re-runs the read and returns the invoice it
already created, with one write in total and four audit rows. That retry
safety comes from the domain function's `find` check, not from an
idempotency key: `issue_invoice` declares `concurrency: { none: true }`.

## What `ctx.invoke` refuses

| Attempt | Result |
|---|---|
| A value shaped like a capability that never passed through `registry.define()` | Refused by `assertRegistered` |
| A capability invoking itself | `internal_error`, at the nested call |
| A capability reaching a destructive one without declaring `invokes_destructive` | `internal_error`, logged as `nested_invocation_refused` |
| A call after the outer invocation has settled | Refused |
| A billing handle wired without `create` | `internal_error` from `invoiceWriter`, billing rolled back |

Self-invocation is caught only when it is direct. `ctx.invoke` does not
detect an indirect cycle (A calls B calls A), so keep composition one way.

`define()` withholds the handler: `issueInvoice` has no `handler` property, so
the only way to run its code is through the pipeline.

## Placing this in your app

In an adopting app, the files go under `apps/<app>/src/capabilities/<domain>/`,
`src/domain/<domain>/` and `src/db/<domain>/`. The `no-cross-domain-import`
lint rule in `@yourfriendaaron/conformance` then reports an error when a file
in one domain imports another domain's `domain/`, `db/` or `connectors/`
code. Importing another domain's `capabilities/` file, as `issue-invoice.ts`
imports `read-purchase-order.ts`, is the one import it allows. The rule
matches only paths under `apps/`, so it does not run on this example in
place.

## Run the tests

```sh
pnpm exec vitest run --project test-node packages/capability/test/cross-domain-composition.test.ts
```

The test needs no database. It drives the real pipeline (`createInvoker`)
with in-memory handle doubles keyed by domain, so it proves the call order,
the scope checks, the rollbacks and the audit rows, not SQL or grants. The
whole suite runs with `pnpm test`. This example has no live test.

## Read the code

| Concern | File |
|---|---|
| The composing write and the shared registry | [`capabilities/billing/issue-invoice.ts`](./capabilities/billing/issue-invoice.ts) |
| The capability billing is allowed to import | [`capabilities/purchasing/read-purchase-order.ts`](./capabilities/purchasing/read-purchase-order.ts) |
| Billing's rule: approved only, retry, conflict | [`domain/billing/invoice.ts`](./domain/billing/invoice.ts) |
| Billing's persistence boundary | [`db/billing/persistence.ts`](./db/billing/persistence.ts) |
| Purchasing's persistence boundary | [`db/purchasing/persistence.ts`](./db/purchasing/persistence.ts) |
| `ctx.invoke` and the nested run | [`pipeline.ts`](../../pipeline.ts) |
| The tests | [`cross-domain-composition.test.ts`](../../../test/cross-domain-composition.test.ts) |
| The lint rule | [`no-cross-domain-import.ts`](../../../../conformance/src/eslint/rules/no-cross-domain-import.ts) |

This example's entry in the reference implementations:
[Cross-domain composition](../../../../../templates/reference-implementations.md#cross-domain-composition-ctxinvoke-is-the-only-arrow).
