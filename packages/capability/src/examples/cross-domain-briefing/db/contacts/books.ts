/**
 * The contacts domain's persistence for books and their members, on the
 * unit's handle. Row-level security decides which rows each statement
 * reaches (`DATA-21`); nothing here repeats it.
 */
import { sqlOf } from "../sql.js";
import type { BookRow } from "./schema.js";

export interface BookStore {
  insert(book: Pick<BookRow, "id" | "name" | "owner_sub">): Promise<BookRow>;
  /** True when the row is new. */
  addMember(bookId: string, userSub: string): Promise<boolean>;
  /** True when a row went. */
  removeMember(bookId: string, userSub: string): Promise<boolean>;
}

export function bookStore(handle: unknown): BookStore {
  const db = sqlOf(handle);
  return {
    async insert(book) {
      const made = await db.query(
        `INSERT INTO contacts.books (id, name, owner_sub) VALUES ($1, $2, $3)
         RETURNING id, name, owner_sub, created_at, updated_at`,
        [book.id, book.name, book.owner_sub],
      );
      return made.rows[0] as unknown as BookRow;
    },
    async addMember(bookId, userSub) {
      const made = await db.query(
        `INSERT INTO contacts.book_members (book_id, user_sub) VALUES ($1, $2)
         ON CONFLICT (book_id, user_sub) DO NOTHING
         RETURNING book_id`,
        [bookId, userSub],
      );
      return made.rows.length > 0;
    },
    async removeMember(bookId, userSub) {
      const gone = await db.query(
        "DELETE FROM contacts.book_members WHERE book_id = $1 AND user_sub = $2 RETURNING book_id",
        [bookId, userSub],
      );
      return gone.rows.length > 0;
    },
  };
}
