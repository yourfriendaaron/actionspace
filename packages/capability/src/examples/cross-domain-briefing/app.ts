/**
 * The app's registry: every capability of its five domains, its briefing
 * types and their playbooks, over the search ports its composition root
 * binds. `@yourfriendaaron/runtime-pg` gives the bindings
 * (`createPgSearchProjection`, `createPgSearch`, `createPgEmbeddingFill`);
 * this module names none, no embedder and no model, so the registry builds
 * under any binding.
 */
import { Registry } from "../../index.js";
import type {
  BriefingCapabilityHandle,
  Embedder,
  EmbeddingFillHandle,
  EmbeddingFillPort,
  PackCapabilityHandle,
  Playbooks,
  SearchCapabilityHandle,
  SearchPort,
  SearchProjectionPort,
} from "../../index.js";
import { defineSiteCapabilities } from "./capabilities/clinical/site.js";
import type { SiteCapabilities } from "./capabilities/clinical/site.js";
import { defineBriefingWriter, defineDraftCapabilities } from "./capabilities/briefings/briefing.js";
import { defineDraftErasure } from "./capabilities/briefings/draft-erasure.js";
import type { DraftErasureCapabilities } from "./capabilities/briefings/draft-erasure.js";
import type { BriefingWriter, DraftCapabilities } from "./capabilities/briefings/briefing.js";
import { defineSiteListCapabilities } from "./capabilities/clinical/site-lists.js";
import type { SiteListCapabilities } from "./capabilities/clinical/site-lists.js";
import { defineSponsorCapabilities } from "./capabilities/clinical/sponsor.js";
import type { SponsorCapabilities } from "./capabilities/clinical/sponsor.js";
import { defineBookCapabilities } from "./capabilities/contacts/book.js";
import type { BookCapabilities } from "./capabilities/contacts/book.js";
import { definePersonCapabilities } from "./capabilities/contacts/person.js";
import type { PersonCapabilities } from "./capabilities/contacts/person.js";
import { definePersonListCapabilities } from "./capabilities/contacts/person-lists.js";
import type { PersonListCapabilities } from "./capabilities/contacts/person-lists.js";
import { defineEnquiryCapabilities } from "./capabilities/investors/enquiry.js";
import type { EnquiryCapabilities } from "./capabilities/investors/enquiry.js";
import { defineFirmCapabilities } from "./capabilities/investors/firm.js";
import type { FirmCapabilities } from "./capabilities/investors/firm.js";
import { defineFirmListCapabilities } from "./capabilities/investors/firm-lists.js";
import type { FirmListCapabilities } from "./capabilities/investors/firm-lists.js";
import { defineBriefingPack, defineBriefingPlaybooks } from "./capabilities/search/pack.js";
import { defineBriefingEmbeddingFill, defineBriefingSearch } from "./capabilities/search/search.js";

export interface BriefingPorts {
  /** The write side of the search table: each domain's writes call it on their own unit. */
  projection: SearchProjectionPort;
  /** The read side, with its ranking legs bound. */
  search: SearchPort;
  /**
   * Bound together where the app searches by meaning: the embedder, whose
   * model the search port's vector leg reads, and the fill's side of the
   * search table. Unbound, search is a read and the app defines no fill.
   */
  embeddings?: { embedder: Embedder; fill: EmbeddingFillPort };
  /**
   * Bound where the app writes with its own model: the two model ports and
   * the budget ledger its pipeline records on. Unbound, the app defines no
   * `write_briefing` and no capability of it calls a model; a host still
   * takes a pack and stages a draft it wrote.
   */
  writer?: BriefingWriter;
}

export interface Briefing {
  registry: Registry;
  /** The briefing types and their playbooks, with the calls the registry derives for each. */
  playbooks: Playbooks;
  capabilities: FirmCapabilities &
    FirmListCapabilities &
    EnquiryCapabilities &
    BookCapabilities &
    PersonCapabilities &
    PersonListCapabilities &
    SiteCapabilities &
    SiteListCapabilities &
    SponsorCapabilities &
    DraftCapabilities &
    DraftErasureCapabilities & {
      searchRecords: SearchCapabilityHandle;
      assemblePack: PackCapabilityHandle;
      fillSearchEmbeddings?: EmbeddingFillHandle;
      writeBriefing?: BriefingCapabilityHandle;
    };
}

export function createBriefing(ports: BriefingPorts): Briefing {
  const registry = new Registry();
  const playbooks = defineBriefingPlaybooks(registry);
  // First: erasing a person invokes the drafts' hard delete.
  const erasure = defineDraftErasure(registry);
  const capabilities = {
    ...erasure,
    ...defineFirmCapabilities(registry, ports.projection),
    ...defineFirmListCapabilities(registry),
    ...defineEnquiryCapabilities(registry, ports.projection),
    ...defineBookCapabilities(registry),
    ...definePersonCapabilities(registry, ports.projection, erasure.eraseDrafts),
    ...definePersonListCapabilities(registry),
    ...defineSiteCapabilities(registry, ports.projection),
    ...defineSiteListCapabilities(registry),
    ...defineSponsorCapabilities(registry, ports.projection),
    searchRecords: defineBriefingSearch(registry, ports.search, ports.embeddings?.embedder),
    ...(ports.embeddings === undefined
      ? {}
      : { fillSearchEmbeddings: defineBriefingEmbeddingFill(registry, ports.embeddings.fill, ports.embeddings.embedder) }),
  };
  // After search and the domains' lists: the pack capability's descriptor reads what its playbooks reach.
  const assemblePack = defineBriefingPack(playbooks);
  const drafts = defineDraftCapabilities(playbooks);
  const writeBriefing = ports.writer === undefined ? {} : { writeBriefing: defineBriefingWriter(playbooks, drafts.stageDraft, ports.writer) };
  registry.assertReferencesResolve();
  return { registry, playbooks, capabilities: { ...capabilities, assemblePack, ...drafts, ...writeBriefing } };
}
