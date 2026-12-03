/**
 * The app's visibility registry (`AUTHZ-11`): each visibility-bearing resource
 * type, and the table and columns that resolve each of its relations.
 *
 * One registration serves both checks the pipeline makes. `createRelationStore`
 * answers the single-resource check of a capability that declares
 * `visibility` (`CAP-19`), and `BOOK_RELATIONSHIPS` is what the search
 * permission check joins for a resource type a book governs (`CAP-20`), and
 * the store's own lookups are derived from the same registration, so one
 * declaration feeds all three. The row-level security on the same tables is
 * the second check behind both (`DATA-21`). A draft is no searchable
 * resource type, so search joins none of its relations; its capabilities'
 * owner check reads its own registration the same way.
 */
import type {
  DomainHandles,
  RelationStore,
  SearchRelationship,
  VisibilitySession,
} from "../../../index.js";
import { sqlOf } from "../db/sql.js";

/** The one governing resource: a book of contacts. */
export const BOOK = "contacts.book";

/** A book's relations, each where its rows live. */
export const BOOK_RELATIONS = {
  owner: { table: "contacts.books", resource_column: "id", subject_column: "owner_sub" },
  member: { table: "contacts.book_members", resource_column: "book_id", subject_column: "user_sub" },
} as const satisfies Record<string, SearchRelationship>;

/** Every relation that admits a principal to what a book governs. */
export const BOOK_RELATIONSHIPS: readonly SearchRelationship[] = [BOOK_RELATIONS.member, BOOK_RELATIONS.owner];

/** A staged draft: seen by the user it was staged for, and by nobody else. */
export const DRAFT = "briefings.draft";

/** A draft's one relation: its owner is a column of the draft. */
export const DRAFT_RELATIONS = {
  owner: { table: "briefings.drafts", resource_column: "id", subject_column: "owner_sub" },
} as const satisfies Record<string, SearchRelationship>;

/**
 * One lookup per registered relation, derived from the same declaration the
 * search join and the lists read: the governing resource's id, then the
 * principal's `sub`.
 */
const LOOKUPS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  [BOOK]: lookupsOf(BOOK_RELATIONS),
  [DRAFT]: lookupsOf(DRAFT_RELATIONS),
};

function lookupsOf(relations: Readonly<Record<string, SearchRelationship>>): Readonly<Record<string, string>> {
  return Object.fromEntries(
    Object.entries(relations).map(([name, relation]) => [
      name,
      `SELECT 1 FROM ${relation.table} WHERE ${relation.resource_column} = $1 AND ${relation.subject_column} = $2`,
    ]),
  );
}

export interface RelationStoreDeps {
  handles: DomainHandles;
  /** The lookup reads tables under row-level security, so it runs as the principal it asks about. */
  session: VisibilitySession;
}

/**
 * The relation store over the registered tables. Each lookup is one read-only
 * unit in the resource's own domain, under the subject's own visibility
 * session and never the bypass. A resource, relation or id that is not
 * registered or not text relates nobody.
 */
export function createRelationStore(deps: RelationStoreDeps): RelationStore {
  return {
    async isRelated({ resource, id, relations, subjectSub }) {
      const lookups = Object.hasOwn(LOOKUPS, resource) ? LOOKUPS[resource] : undefined;
      if (lookups === undefined || typeof id !== "string" || id === "") return false;
      const statements = relations.flatMap((relation) => {
        const statement = Object.hasOwn(lookups, relation) ? lookups[relation] : undefined;
        return statement === undefined ? [] : [statement];
      });
      if (statements.length === 0) return false;
      const unit = await deps.handles.begin({ domain: resource.slice(0, resource.indexOf(".")), read_only: true });
      try {
        await deps.session.begin({ effectiveSub: subjectSub, bypass: false, unit });
        const db = sqlOf(unit.handle);
        for (const statement of statements) {
          const found = await db.query(statement, [id, subjectSub]);
          if (found.rows.length > 0) return true;
        }
        return false;
      } finally {
        await unit.rollback();
      }
    },
  };
}
