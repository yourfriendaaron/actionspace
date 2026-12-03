/**
 * The app's briefing types, their playbooks and the pack capability. Each
 * playbook names what it starts from and which domains are in scope; its
 * calls are read from the registry, so a list capability a domain adds with
 * a filter on one of these key kinds joins it with no edit here.
 *
 * `assemble_pack` runs a playbook as its caller and returns the pack alone,
 * for a host that writes with its own model. It sits in the search domain:
 * it reads no table, and every card it returns came back from search or from
 * a domain's own list or link capability under that capability's checks.
 */
import { KEY_KINDS, definePack, definePlaybooks } from "../../../../index.js";
import type { PackCapabilityHandle, Playbooks, Registry, SpendCap } from "../../../../index.js";
import { SCOPES } from "../../scopes.js";
import { siteCards } from "../clinical/site.js";
import { RESOURCE_TYPES as CONTACTS } from "../contacts/book.js";
import { personCards } from "../contacts/person.js";
import { enquiryDates } from "../investors/enquiry.js";
import { firmCards } from "../investors/firm.js";

/** The app's closed list of request kinds. */
export const BRIEFING_TYPES = ["investor_enquiry", "first_contact"] as const;

export type BriefingType = (typeof BRIEFING_TYPES)[number];

export function defineBriefingPlaybooks(registry: Registry): Playbooks {
  return definePlaybooks({
    registry,
    briefing_types: BRIEFING_TYPES,
    // A place is shared by many records: a match on one is a shared attribute, never a hop.
    attribute_kinds: [KEY_KINDS.country, KEY_KINDS.city],
    cards: [firmCards, personCards, siteCards, enquiryDates],
    // A sender whose address is a person on record needs no reading: a recorded investor's contact writes.
    recorded_senders: [{ resource_type: CONTACTS.person, briefing_type: "investor_enquiry" }],
    // A request whose reading was refused is answered from its sender's domain alone, as a first contact is.
    refused_extraction: "first_contact",
    playbooks: [
      {
        // A recorded investor writes: the firm, its people, and what the app holds where the firm is.
        briefing_type: "investor_enquiry",
        starts_from: [KEY_KINDS.email, KEY_KINDS.email_domain, KEY_KINDS.country, KEY_KINDS.city],
        sections: { investors: 2000, contacts: 2400, clinical: 1600 },
        // An enquiry is ingested text under its sender's declared address: it spends this, never a section.
        ingested_budget: 1200,
      },
      {
        // A firm the app does not hold writes: who is known in its city.
        briefing_type: "first_contact",
        starts_from: [KEY_KINDS.email_domain, KEY_KINDS.country, KEY_KINDS.city],
        sections: { investors: 3000, contacts: 3000 },
        ingested_budget: 600,
      },
    ],
  });
}

/**
 * What one person's packs may spend in a day, in cents, where the app binds
 * an embedder: a run resolves names through search, which then embeds each
 * (`CAP-08`, `CAP-18`).
 */
export const PACK_SPEND_CAP: SpendCap = { currency: "USD", per_principal_per_day: 200 };

export function defineBriefingPack(playbooks: Playbooks): PackCapabilityHandle {
  return definePack({
    playbooks,
    required_scope: SCOPES.PACK_READ,
    resource_type: "search.pack",
    // Owed exactly where the app's search is external, which the playbooks read off the registry.
    ...(playbooks.external() ? { spend_cap: PACK_SPEND_CAP } : {}),
  });
}
