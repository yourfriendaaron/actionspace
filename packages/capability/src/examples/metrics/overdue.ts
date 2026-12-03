/**
 * `count_overdue_invoices`'s SQL, written once beside its capability
 * (`DATA-01`). `queryMetric` of `@yourfriendaaron/runtime-pg` takes this shape;
 * the type is written out here because the capability package does not
 * import runtime-pg, and a binding that passes it to `queryMetric` is checked
 * against that type where it is written.
 *
 * An invoice is overdue when it is not approved and its `due_at` is past. The
 * period and the buckets read `due_at`, so a bucket counts the invoices that
 * fell due in it. The caller's visibility is the invoice's member relation
 * (`visibility.ts`): `queryMetric` puts it in every aggregate's own `WHERE`.
 */
import type { SearchRelationship, VisibilityPredicate } from "../../index.js";
import { RESOURCE_TYPES } from "../invoice-approval/capability.js";
import { INVOICE_MEMBER } from "../invoice-approval/visibility.js";
import { OVERDUE } from "./capability.js";

export interface OverdueQuery {
  readonly table: string;
  readonly time_column: string;
  readonly aggregate: { readonly fn: "count" };
  readonly dimensions: Readonly<Record<string, string>>;
  readonly where: (bind: (value: unknown) => string) => readonly string[];
  readonly visibility: {
    readonly predicate: VisibilityPredicate | undefined;
    readonly resource: string;
    readonly resource_column: string;
    readonly relationships: Readonly<Record<string, SearchRelationship>>;
  };
  readonly cap: number;
}

export function overdueQuery(visible: VisibilityPredicate | undefined): OverdueQuery {
  return {
    table: "billing.invoices",
    time_column: "due_at",
    aggregate: { fn: "count" },
    dimensions: { region: "region" },
    where: () => ["m.state <> 'approved'", "m.due_at < now()"],
    visibility: {
      predicate: visible,
      resource: RESOURCE_TYPES.invoice,
      resource_column: "id",
      relationships: { member: INVOICE_MEMBER },
    },
    cap: OVERDUE.cap,
  };
}
