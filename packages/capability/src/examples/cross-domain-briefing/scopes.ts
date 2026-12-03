/** The app's canonical scope enum (`AUTHZ-03`, `JWT-11`, `JWT-12`). */
import { visibilityBypassScope } from "../../index.js";

export const APP = "briefing";

export const SCOPES = {
  FIRM_READ: "briefing:firm.read",
  FIRM_RECORD: "briefing:firm.record",
  FIRM_ARCHIVE: "briefing:firm.archive",
  BACKING_RECORD: "briefing:backing.record",
  ENQUIRY_READ: "briefing:enquiry.read",
  ENQUIRY_RECORD: "briefing:enquiry.record",
  BOOK_OPEN: "briefing:book.open",
  BOOK_SHARE: "briefing:book.share",
  PERSON_READ: "briefing:person.read",
  PERSON_RECORD: "briefing:person.record",
  PERSON_ERASE: "briefing:person.erase",
  /** Held by no unrestricted capability or resource type: a clinical site is `restricted` (`JWT-15a`). */
  SITE_READ: "briefing:site.read",
  SITE_RECORD: "briefing:site.record",
  SITE_CLOSE: "briefing:site.close",
  SPONSOR_READ: "briefing:sponsor.read",
  SPONSOR_RECORD: "briefing:sponsor.record",
  /** The scheduled embedding fill's: its job's service principal holds it, and no user's token carries it. */
  EMBEDDING_FILL: "briefing:embedding.fill",
  /** The pack capability's own scope: a pack may hold a `restricted` card, so nothing unrestricted shares it (`JWT-15a`). */
  PACK_READ: "briefing:pack.read",
  /** The briefing capability's own scope: a briefing reaches whatever its playbooks reach, a `restricted` card among them (`JWT-15a`). */
  BRIEFING_WRITE: "briefing:briefing.write",
  DRAFT_STAGE: "briefing:draft.stage",
  /** Held by the user who confirms a draft in the app; `send_draft` is on no agent surface. */
  DRAFT_SEND: "briefing:draft.send",
  /** The hard delete's own scope: whoever erases a person holds it beside the person's erase scope (`DATA-20`). */
  DRAFT_ERASE: "briefing:draft.erase",
  /** `AUTHZ-13`. */
  VISIBILITY_BYPASS: visibilityBypassScope(APP),
} as const;

export type Scope = (typeof SCOPES)[keyof typeof SCOPES];
