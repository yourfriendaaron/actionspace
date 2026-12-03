/**
 * The example's visibility registry (`AUTHZ-11`): an invoice is seen by its
 * members, the people who work on it, each a row of `billing.invoice_members` until it is revoked.
 *
 * `INVOICE_RELATIONSHIPS` is what the files table's row-level security joins
 * (`renderFilesMigration`'s `visibility`), and `createInvoiceRelationStore`
 * answers the pipeline's check of a capability that declares the invoice's
 * visibility (`CAP-19`). The policy on `billing.invoices` reads the same
 * table (`migrations/0000_invoices.sql`), the second check behind both
 * (`DATA-21`).
 */
import { InternalError } from "../../index.js";
import type { DomainHandles, RelationStore, SearchRelationship, VisibilitySession } from "../../index.js";
import { RESOURCE_TYPES } from "./capability.js";

export const INVOICE_MEMBER: SearchRelationship = {
  table: "billing.invoice_members",
  resource_column: "invoice_id",
  subject_column: "user_sub",
  revoked_column: "revoked_at",
};

export const INVOICE_RELATIONSHIPS: readonly SearchRelationship[] = [INVOICE_MEMBER];

const APPROVER = "SELECT 1 FROM billing.invoice_members WHERE invoice_id = $1 AND user_sub = $2 AND revoked_at IS NULL";

interface Sql {
  query(text: string, values?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

function sqlOf(handle: unknown): Sql {
  if (typeof handle !== "object" || handle === null || !("query" in handle) || typeof handle.query !== "function") {
    throw new InternalError("The unit of work carries no PostgreSQL handle.");
  }
  return handle as Sql;
}

/**
 * Each lookup is one read-only unit in the billing domain, under the
 * subject's own visibility session and never the bypass. Anything but the
 * invoice's `member` relation, or an id that is not text, relates nobody.
 */
export function createInvoiceRelationStore(deps: { handles: DomainHandles; session: VisibilitySession }): RelationStore {
  return {
    async isRelated({ resource, id, relations, subjectSub }) {
      if (resource !== RESOURCE_TYPES.invoice || !relations.includes("member") || typeof id !== "string" || id === "") return false;
      const unit = await deps.handles.begin({ domain: "billing", read_only: true });
      try {
        await deps.session.begin({ effectiveSub: subjectSub, bypass: false, unit });
        const found = await sqlOf(unit.handle).query(APPROVER, [id, subjectSub]);
        return found.rows.length > 0;
      } finally {
        await unit.rollback();
      }
    },
  };
}
