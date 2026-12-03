/**
 * The investors domain's tables (`DATA-02`): the row type of each. Indexes
 * and constraints live in the migrations alone.
 */

/** `investors.firms`. */
export interface FirmRow {
  id: string;
  name: string;
  /** The firm's shared key: lowercase, as `KEY_KINDS.email_domain` normalises it. */
  email_domain: string;
  /** ISO 3166-1 alpha-2. */
  country: string;
  /** UN/LOCODE. */
  city: string;
  city_name: string;
  focus: string;
  /** The soft delete (`DATA-20`). */
  archived_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

/** `investors.enquiries`: an email a sender outside the app wrote in. */
export interface EnquiryRow {
  id: string;
  /** Ingested: the address the sender declared, as `KEY_KINDS.email` normalises it. */
  sender_email: string;
  /** Ingested. */
  subject: string;
  /** Ingested. */
  body: string;
  created_at: Date;
  updated_at: Date;
}
