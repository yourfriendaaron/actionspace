/**
 * The investors domain's persistence: `investors.firms` and
 * `investors.backings`, on the unit's handle. Each list statement is
 * composed from fixed fragments, one per filter given and one `ORDER BY`
 * per declared sort key, so a declared index serves each (`DATA-10`), and
 * every value is bound (`SEC-06`): a filter not given appears in no
 * statement, so no generic plan loses the index to an `IS NULL` guard.
 */
import { bindings, sqlOf, totalOf } from "../sql.js";
import type { Page, Window } from "../sql.js";
import type { FirmRow } from "./schema.js";

export type NewFirm = Pick<FirmRow, "id" | "name" | "email_domain" | "country" | "city" | "city_name" | "focus">;

export interface FirmFilters {
  country?: string | undefined;
  city?: string | undefined;
  email_domain?: string | undefined;
  /** The one sortable field (`API-12`). */
  sort?: "name" | undefined;
  order: "asc" | "desc";
}

export interface FirmStore {
  insert(firm: NewFirm): Promise<FirmRow>;
  /** Stamps the soft delete once; an archived firm comes back as it stands. */
  archive(id: string): Promise<FirmRow | undefined>;
  /** The firms on record, archived ones left out, each filter an indexed column (`DATA-10`). */
  list(filters: FirmFilters, window: Window): Promise<Page<FirmRow>>;
  /** The other firms that a backer of `firmId` also backs, by name; an archived firm is no given firm, no backer and no result. */
  sharingInvestor(firmId: string, window: Window): Promise<Page<FirmRow>>;
  /** Which of `ids` are on record, and whether each is archived; the rows are held against an archive until the unit ends. */
  standing(ids: readonly string[]): Promise<{ id: string; archived: boolean }[]>;
  /** True when the backing is new. */
  recordBacking(firmId: string, backerFirmId: string): Promise<boolean>;
}

/** The columns a firm row returns, in order. */
const COLUMNS = "f.id, f.name, f.email_domain, f.country, f.city, f.city_name, f.focus, f.archived_at, f.created_at, f.updated_at";

/** The `ORDER BY` of each declared sort key and direction, each served by its own index (`DATA-10`), and of no sort. */
const ORDERS = {
  none: "f.id",
  "name asc": "f.name ASC, f.id",
  "name desc": "f.name DESC, f.id",
} as const;

export function firmStore(handle: unknown): FirmStore {
  const db = sqlOf(handle);
  return {
    async insert(firm) {
      const made = await db.query(
        `INSERT INTO investors.firms (id, name, email_domain, country, city, city_name, focus)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, name, email_domain, country, city, city_name, focus, archived_at, created_at, updated_at`,
        [firm.id, firm.name, firm.email_domain, firm.country, firm.city, firm.city_name, firm.focus],
      );
      return made.rows[0] as unknown as FirmRow;
    },
    async archive(id) {
      const marked = await db.query(
        `UPDATE investors.firms SET archived_at = coalesce(archived_at, statement_timestamp()) WHERE id = $1
         RETURNING id, name, email_domain, country, city, city_name, focus, archived_at, created_at, updated_at`,
        [id],
      );
      return marked.rows[0] as unknown as FirmRow | undefined;
    },
    async list(filters, window) {
      const { values, bind } = bindings();
      const held: string[] = ["f.archived_at IS NULL"];
      if (filters.country !== undefined) held.push(`f.country = ${bind(filters.country)}`);
      if (filters.city !== undefined) held.push(`f.city = ${bind(filters.city)}`);
      if (filters.email_domain !== undefined) held.push(`f.email_domain = ${bind(filters.email_domain)}`);
      const where = ` WHERE ${held.join(" AND ")}`;
      // Fixed fragments and placeholders alone are assembled: every value is bound.
      const count = `SELECT count(*) AS total FROM investors.firms f${where}`;
      const counted = await db.query(count, [...values]);
      const order = ORDERS[filters.sort === undefined ? "none" : (`${filters.sort} ${filters.order}` as const)];
      const statement = `SELECT ${COLUMNS} FROM investors.firms f${where} ORDER BY ${order} LIMIT ${bind(window.limit)} OFFSET ${bind(window.offset)}`;
      const found = await db.query(statement, values);
      return { rows: found.rows as unknown as FirmRow[], total: totalOf(counted) };
    },
    async sharingInvestor(firmId, window) {
      const counted = await db.query(
        `SELECT count(*) AS total FROM investors.firms f
          WHERE f.archived_at IS NULL AND f.id <> $1
            AND EXISTS (
              SELECT 1 FROM investors.backings mine
                JOIN investors.firms given ON given.id = mine.firm_id AND given.archived_at IS NULL
                JOIN investors.firms backer ON backer.id = mine.backer_firm_id AND backer.archived_at IS NULL
                JOIN investors.backings theirs ON theirs.backer_firm_id = mine.backer_firm_id
               WHERE mine.firm_id = $1 AND theirs.firm_id = f.id
            )`,
        [firmId],
      );
      const found = await db.query(
        `SELECT f.id, f.name, f.email_domain, f.country, f.city, f.city_name, f.focus, f.archived_at, f.created_at, f.updated_at
           FROM investors.firms f
          WHERE f.archived_at IS NULL AND f.id <> $1
            AND EXISTS (
              SELECT 1 FROM investors.backings mine
                JOIN investors.firms given ON given.id = mine.firm_id AND given.archived_at IS NULL
                JOIN investors.firms backer ON backer.id = mine.backer_firm_id AND backer.archived_at IS NULL
                JOIN investors.backings theirs ON theirs.backer_firm_id = mine.backer_firm_id
               WHERE mine.firm_id = $1 AND theirs.firm_id = f.id
            )
          ORDER BY f.name, f.id
          LIMIT $2 OFFSET $3`,
        [firmId, window.limit, window.offset],
      );
      return { rows: found.rows as unknown as FirmRow[], total: totalOf(counted) };
    },
    async standing(ids) {
      const found = await db.query(
        "SELECT id, archived_at IS NOT NULL AS archived FROM investors.firms WHERE id = ANY($1::text[]) FOR SHARE",
        [[...ids]],
      );
      return found.rows as unknown as { id: string; archived: boolean }[];
    },
    async recordBacking(firmId, backerFirmId) {
      const made = await db.query(
        `INSERT INTO investors.backings (firm_id, backer_firm_id) VALUES ($1, $2)
         ON CONFLICT (firm_id, backer_firm_id) DO NOTHING
         RETURNING firm_id`,
        [firmId, backerFirmId],
      );
      return made.rows.length > 0;
    },
  };
}
