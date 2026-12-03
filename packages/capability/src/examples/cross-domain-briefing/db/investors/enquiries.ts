/**
 * The investors domain's enquiries: `investors.enquiries`, on the unit's
 * handle. The list statement is composed from fixed fragments, one per
 * filter given, so a declared index serves each (`DATA-10`), and every
 * value is bound (`SEC-06`).
 */
import { bindings, sqlOf, totalOf } from "../sql.js";
import type { Page, Window } from "../sql.js";
import type { EnquiryRow } from "./schema.js";

export type NewEnquiry = Pick<EnquiryRow, "id" | "sender_email" | "subject" | "body">;

/** An enquiry as a list names it: what the app generated, and nothing its sender wrote. */
export type EnquiryRef = Pick<EnquiryRow, "id" | "created_at">;

export interface EnquiryStore {
  insert(enquiry: NewEnquiry): Promise<EnquiryRow>;
  /** The enquiries on record, the newest first; the filter is an indexed column (`DATA-10`). */
  list(filters: { email?: string | undefined }, window: Window): Promise<Page<EnquiryRef>>;
}

export function enquiryStore(handle: unknown): EnquiryStore {
  const db = sqlOf(handle);
  return {
    async insert(enquiry) {
      const made = await db.query(
        `INSERT INTO investors.enquiries (id, sender_email, subject, body)
         VALUES ($1, $2, $3, $4)
         RETURNING id, sender_email, subject, body, created_at, updated_at`,
        [enquiry.id, enquiry.sender_email, enquiry.subject, enquiry.body],
      );
      return made.rows[0] as unknown as EnquiryRow;
    },
    async list(filters, window) {
      const { values, bind } = bindings();
      const held: string[] = [];
      if (filters.email !== undefined) held.push(`e.sender_email = ${bind(filters.email)}`);
      const where = held.length === 0 ? "" : ` WHERE ${held.join(" AND ")}`;
      // Fixed fragments and placeholders alone are assembled: every value is bound.
      const count = `SELECT count(*) AS total FROM investors.enquiries e${where}`;
      const counted = await db.query(count, [...values]);
      const statement = `SELECT e.id, e.created_at FROM investors.enquiries e${where}
          ORDER BY e.created_at DESC, e.id
          LIMIT ${bind(window.limit)} OFFSET ${bind(window.offset)}`;
      const found = await db.query(statement, values);
      return { rows: found.rows as unknown as EnquiryRef[], total: totalOf(counted) };
    },
  };
}
