/**
 * The clinical domain's tables (`DATA-02`): the row type of each. Indexes and
 * constraints live in the migrations alone.
 */

/** `clinical.sites`. */
export interface SiteRow {
  id: string;
  name: string;
  /** The sponsoring firm, as the site's own record names it: text, never a key into another domain. */
  sponsor_name: string;
  /** ISO 3166-1 alpha-2. */
  country: string;
  /** UN/LOCODE. */
  city: string;
  city_name: string;
  /** The soft delete (`DATA-20`). */
  closed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

/** `clinical.sponsors`: a firm as the clinical domain records it, the sponsor of sites. */
export interface SponsorRow {
  id: string;
  name: string;
  /** The sponsor's shared key: lowercase, as `KEY_KINDS.email_domain` normalises it. */
  email_domain: string;
  created_at: Date;
  updated_at: Date;
}
