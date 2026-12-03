/**
 * `count_attached_files`'s SQL, written once beside its capability
 * (`DATA-01`), in the shape `queryMetric` of `@yourfriendaaron/runtime-pg`
 * takes (`OverdueQuery` says why the type is written out here).
 *
 * A file counts when it is on an invoice, in a state the invoice's file list
 * shows (`LISTED_STATES`: confirmed, whatever its scan said since) and not
 * removed. The period and the buckets read `created_at`, the moment its
 * upload began. A file takes its invoice's permission (`DATA-23`): the
 * caller's visibility is the invoice's member relation, joined on the file's
 * `governing_resource_id`, and `queryMetric` puts it in every aggregate's own
 * `WHERE`. Row-level security on `billing.files` is the second check behind
 * it (`DATA-21`).
 */
import type { VisibilityPredicate } from "../../index.js";
import { RESOURCE_TYPES } from "../invoice-approval/capability.js";
import { LISTED_STATES } from "../invoice-approval/files.js";
import { INVOICE_MEMBER } from "../invoice-approval/visibility.js";
import { ATTACHED_FILES } from "./capability.js";
import type { OverdueQuery } from "./overdue.js";

/** `OverdueQuery`'s shape, with no dimension. */
export type AttachedFilesQuery = OverdueQuery;

export function attachedFilesQuery(visible: VisibilityPredicate | undefined): AttachedFilesQuery {
  return {
    table: "billing.files",
    time_column: "created_at",
    aggregate: { fn: "count" },
    dimensions: {},
    where: (bind) => [
      `m.governing_resource_type = ${bind(RESOURCE_TYPES.invoice)}`,
      `m.state = ANY(${bind(LISTED_STATES)}::text[])`,
      "m.deleted_at IS NULL",
    ],
    visibility: {
      predicate: visible,
      resource: RESOURCE_TYPES.invoice,
      resource_column: "governing_resource_id",
      relationships: { member: INVOICE_MEMBER },
    },
    cap: ATTACHED_FILES.cap,
  };
}
