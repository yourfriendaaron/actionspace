/**
 * The contacts domain's tables (`DATA-02`): the row type of each. Indexes,
 * constraints and the row-level security policies live in the migrations
 * alone.
 */

/** `contacts.books`: the governing resource of the people it holds (`AUTHZ-10`). */
export interface BookRow {
  id: string;
  name: string;
  /** The `owner` relation (`AUTHZ-11`). */
  owner_sub: string;
  created_at: Date;
  updated_at: Date;
}

/** `contacts.people`. */
export interface PersonRow {
  id: string;
  book_id: string;
  full_name: string;
  /** The person's shared key, as `KEY_KINDS.email` normalises it. */
  email: string;
  role_title: string;
  /** The firm the person works at, as the contact was recorded: text, never a key into another domain. */
  firm_name: string;
  /** ISO 3166-1 alpha-2. */
  country: string;
  /** UN/LOCODE. */
  city: string;
  city_name: string;
  created_at: Date;
  updated_at: Date;
}
