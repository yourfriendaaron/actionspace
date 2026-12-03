/**
 * The clinical domain's persistence: `clinical.sites`, on the unit's handle.
 * Each list statement is composed from fixed fragments, one per filter given
 * and one `ORDER BY` per declared sort key, so a declared index serves each
 * (`DATA-10`), and every value is bound (`SEC-06`): a filter not given
 * appears in no statement, so no generic plan loses the index to an
 * `IS NULL` guard.
 */
import { bindings, sqlOf, totalOf } from "../sql.js";
import type { Page, Window } from "../sql.js";
import type { SiteRow } from "./schema.js";

export type NewSite = Pick<SiteRow, "id" | "name" | "sponsor_name" | "country" | "city" | "city_name">;

export interface SiteFilters {
  country?: string | undefined;
  city?: string | undefined;
  /** The one sortable field (`API-12`). */
  sort?: "name" | undefined;
  order: "asc" | "desc";
}

export interface SiteStore {
  insert(site: NewSite): Promise<SiteRow>;
  /** Stamps the soft delete once; a closed site comes back as it stands. */
  close(id: string): Promise<SiteRow | undefined>;
  /** The open sites, each filter an indexed column (`DATA-10`). */
  list(filters: SiteFilters, window: Window): Promise<Page<SiteRow>>;
  /** The other open sites of the sponsor of `siteId`, by name. */
  linkedTo(siteId: string, window: Window): Promise<Page<SiteRow>>;
}

/** The columns a site row returns, in order. */
const COLUMNS = "s.id, s.name, s.sponsor_name, s.country, s.city, s.city_name, s.closed_at, s.created_at, s.updated_at";

/** The `ORDER BY` of each declared sort key and direction, each served by its own index (`DATA-10`), and of no sort. */
const ORDERS = {
  none: "s.id",
  "name asc": "s.name ASC, s.id",
  "name desc": "s.name DESC, s.id",
} as const;

export function siteStore(handle: unknown): SiteStore {
  const db = sqlOf(handle);
  return {
    async insert(site) {
      const made = await db.query(
        `INSERT INTO clinical.sites (id, name, sponsor_name, country, city, city_name)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, name, sponsor_name, country, city, city_name, closed_at, created_at, updated_at`,
        [site.id, site.name, site.sponsor_name, site.country, site.city, site.city_name],
      );
      return made.rows[0] as unknown as SiteRow;
    },
    async close(id) {
      const marked = await db.query(
        `UPDATE clinical.sites SET closed_at = coalesce(closed_at, statement_timestamp()) WHERE id = $1
         RETURNING id, name, sponsor_name, country, city, city_name, closed_at, created_at, updated_at`,
        [id],
      );
      return marked.rows[0] as unknown as SiteRow | undefined;
    },
    async list(filters, window) {
      const { values, bind } = bindings();
      const held: string[] = ["s.closed_at IS NULL"];
      if (filters.country !== undefined) held.push(`s.country = ${bind(filters.country)}`);
      if (filters.city !== undefined) held.push(`s.city = ${bind(filters.city)}`);
      const where = ` WHERE ${held.join(" AND ")}`;
      // Fixed fragments and placeholders alone are assembled: every value is bound.
      const count = `SELECT count(*) AS total FROM clinical.sites s${where}`;
      const counted = await db.query(count, [...values]);
      const order = ORDERS[filters.sort === undefined ? "none" : (`${filters.sort} ${filters.order}` as const)];
      const statement = `SELECT ${COLUMNS} FROM clinical.sites s${where} ORDER BY ${order} LIMIT ${bind(window.limit)} OFFSET ${bind(window.offset)}`;
      const found = await db.query(statement, values);
      return { rows: found.rows as unknown as SiteRow[], total: totalOf(counted) };
    },
    async linkedTo(siteId, window) {
      const counted = await db.query(
        `SELECT count(*) AS total FROM clinical.sites s
           JOIN clinical.sites g ON g.id = $1 AND g.closed_at IS NULL
          WHERE s.closed_at IS NULL AND s.id <> g.id AND s.sponsor_name = g.sponsor_name`,
        [siteId],
      );
      const found = await db.query(
        `SELECT s.id, s.name, s.sponsor_name, s.country, s.city, s.city_name, s.closed_at, s.created_at, s.updated_at
           FROM clinical.sites s
           JOIN clinical.sites g ON g.id = $1 AND g.closed_at IS NULL
          WHERE s.closed_at IS NULL AND s.id <> g.id AND s.sponsor_name = g.sponsor_name
          ORDER BY s.name, s.id
          LIMIT $2 OFFSET $3`,
        [siteId, window.limit, window.offset],
      );
      return { rows: found.rows as unknown as SiteRow[], total: totalOf(counted) };
    },
  };
}
