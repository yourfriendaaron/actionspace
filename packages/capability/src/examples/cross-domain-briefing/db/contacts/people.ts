/**
 * The contacts domain's persistence for people, on the unit's handle. A list
 * drives from the caller's own relationship rows inside the query (`CAP-19`,
 * `AUTHZ-06`): `p.book_id IN` the books each admitted relation names, read
 * from the table `authz/visibility.ts` registers it on, so the indexes on
 * those rows and on `people.book_id` serve it. The bypass holder's statement
 * holds no relationship filter (`AUTHZ-13`). Row-level security is the second
 * check behind both (`DATA-21`); the policy's `OR EXISTS` shape is never what
 * a list relies on. Each statement is composed from fixed fragments, one per
 * filter given and one `ORDER BY` per declared sort key, so a declared index
 * serves each (`DATA-10`), and every value is bound (`SEC-06`).
 */
import type { VisibilityPredicate } from "../../../../index.js";
import { BOOK, BOOK_RELATIONS } from "../../authz/visibility.js";
import { bindings, sqlOf, totalOf } from "../sql.js";
import type { Page, Window } from "../sql.js";
import type { PersonRow } from "./schema.js";

export type NewPerson = Pick<
  PersonRow,
  "id" | "book_id" | "full_name" | "email" | "role_title" | "firm_name" | "country" | "city" | "city_name"
>;

export interface PersonFilters {
  country?: string | undefined;
  city?: string | undefined;
  email_domain?: string | undefined;
  email?: string | undefined;
  /** The one sortable field (`API-12`). */
  sort?: "full_name" | undefined;
  order: "asc" | "desc";
}

/** How a linked person is related to the given one: by the firm their addresses share, else by the book that holds both. */
export type PersonRelation = "same_firm" | "same_book";

export interface PersonStore {
  insert(person: NewPerson): Promise<PersonRow>;
  /** The hard delete (`DATA-20`): the row that went, or nothing where the book holds no such person. */
  erase(bookId: string, id: string): Promise<PersonRow | undefined>;
  /** The people in the books `visible` admits, each filter an indexed column or expression (`DATA-10`). */
  list(filters: PersonFilters, visible: VisibilityPredicate | undefined, window: Window): Promise<Page<PersonRow>>;
  /**
   * The other people `visible` admits who share the email domain or the book
   * of `personId`, the same firm first. A person `visible` does not admit is
   * related to nobody.
   */
  linkedTo(
    personId: string,
    visible: VisibilityPredicate | undefined,
    window: Window,
  ): Promise<Page<PersonRow & { relation: PersonRelation }>>;
}

/** The columns a person row returns, in order. */
const COLUMNS = "p.id, p.book_id, p.full_name, p.email, p.role_title, p.firm_name, p.country, p.city, p.city_name, p.created_at, p.updated_at";

/** The `ORDER BY` of each declared sort key and direction, each served by its own index (`DATA-10`), and of no sort. */
const ORDERS = {
  none: "p.id",
  "full_name asc": "p.full_name ASC, p.id",
  "full_name desc": "p.full_name DESC, p.id",
} as const;

/**
 * The books `visible` admits, as a subquery over the indexed relationship rows
 * the caller's relations name: `null` for the bypass holder, whose statement
 * holds no relationship filter, and `undefined` where no predicate over a book
 * or no registered relation stands, so the list is empty.
 */
function relatedBooks(visible: VisibilityPredicate | undefined, bind: (value: unknown) => string): string | null | undefined {
  if (visible === undefined || visible.resource !== BOOK) return undefined;
  if (visible.bypass) return null;
  const relations = Object.entries(BOOK_RELATIONS).filter(([name]) => visible.relations.includes(name));
  if (relations.length === 0) return undefined;
  const subject = bind(visible.subject);
  return relations
    .map(([, relation]) => `SELECT ${relation.resource_column} FROM ${relation.table} WHERE ${relation.subject_column} = ${subject}`)
    .join(" UNION ");
}

export function personStore(handle: unknown): PersonStore {
  const db = sqlOf(handle);
  return {
    async insert(person) {
      const made = await db.query(
        `INSERT INTO contacts.people (id, book_id, full_name, email, role_title, firm_name, country, city, city_name)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING id, book_id, full_name, email, role_title, firm_name, country, city, city_name, created_at, updated_at`,
        [
          person.id,
          person.book_id,
          person.full_name,
          person.email,
          person.role_title,
          person.firm_name,
          person.country,
          person.city,
          person.city_name,
        ],
      );
      return made.rows[0] as unknown as PersonRow;
    },
    async erase(bookId, id) {
      const gone = await db.query(
        `DELETE FROM contacts.people WHERE book_id = $1 AND id = $2
         RETURNING id, book_id, full_name, email, role_title, firm_name, country, city, city_name, created_at, updated_at`,
        [bookId, id],
      );
      return gone.rows[0] as unknown as PersonRow | undefined;
    },
    async list(filters, visible, window) {
      const { values, bind } = bindings();
      const books = relatedBooks(visible, bind);
      if (books === undefined) return { rows: [], total: 0 };
      const held: string[] = books === null ? [] : [`p.book_id IN (${books})`];
      if (filters.country !== undefined) held.push(`p.country = ${bind(filters.country)}`);
      if (filters.city !== undefined) held.push(`p.city = ${bind(filters.city)}`);
      if (filters.email_domain !== undefined) held.push(`split_part(p.email, '@', 2) = ${bind(filters.email_domain)}`);
      if (filters.email !== undefined) held.push(`p.email = ${bind(filters.email)}`);
      const where = held.length === 0 ? "" : ` WHERE ${held.join(" AND ")}`;
      // Fixed fragments and placeholders alone are assembled: every value is bound.
      const count = `SELECT count(*) AS total FROM contacts.people p${where}`;
      const counted = await db.query(count, [...values]);
      const order = ORDERS[filters.sort === undefined ? "none" : (`${filters.sort} ${filters.order}` as const)];
      const statement = `SELECT ${COLUMNS} FROM contacts.people p${where} ORDER BY ${order} LIMIT ${bind(window.limit)} OFFSET ${bind(window.offset)}`;
      const found = await db.query(statement, values);
      return { rows: found.rows as unknown as PersonRow[], total: totalOf(counted) };
    },
    async linkedTo(personId, visible, window) {
      const { values, bind } = bindings();
      const books = relatedBooks(visible, bind);
      if (books === undefined) return { rows: [], total: 0 };
      // The given person is read under the same visibility as the people related to it.
      const given = bind(personId);
      const from = `FROM contacts.people p
           JOIN contacts.people g ON g.id = ${given}${books === null ? "" : ` AND g.book_id IN (${books})`}
          WHERE p.id <> g.id
            AND (p.book_id = g.book_id OR split_part(p.email, '@', 2) = split_part(g.email, '@', 2))${books === null ? "" : `
            AND p.book_id IN (${books})`}`;
      // Fixed fragments and placeholders alone are assembled: every value is bound.
      const count = `SELECT count(*) AS total ${from}`;
      const counted = await db.query(count, [...values]);
      const statement = `SELECT ${COLUMNS},
                CASE WHEN split_part(p.email, '@', 2) = split_part(g.email, '@', 2) THEN 'same_firm' ELSE 'same_book' END AS relation
           ${from}
          ORDER BY (split_part(p.email, '@', 2) = split_part(g.email, '@', 2)) DESC, p.id
          LIMIT ${bind(window.limit)} OFFSET ${bind(window.offset)}`;
      const found = await db.query(statement, values);
      return { rows: found.rows as unknown as (PersonRow & { relation: PersonRelation })[], total: totalOf(counted) };
    },
  };
}
