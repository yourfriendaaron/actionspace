/**
 * The clinical domain's sponsors: `clinical.sponsors`, on the unit's handle.
 * Every statement is fixed text with each value bound (`SEC-06`).
 */
import { sqlOf } from "../sql.js";
import type { SponsorRow } from "./schema.js";

export type NewSponsor = Pick<SponsorRow, "id" | "name" | "email_domain">;

export interface SponsorStore {
  insert(sponsor: NewSponsor): Promise<SponsorRow>;
}

export function sponsorStore(handle: unknown): SponsorStore {
  const db = sqlOf(handle);
  return {
    async insert(sponsor) {
      const made = await db.query(
        `INSERT INTO clinical.sponsors (id, name, email_domain)
         VALUES ($1, $2, $3)
         RETURNING id, name, email_domain, created_at, updated_at`,
        [sponsor.id, sponsor.name, sponsor.email_domain],
      );
      return made.rows[0] as unknown as SponsorRow;
    },
  };
}
