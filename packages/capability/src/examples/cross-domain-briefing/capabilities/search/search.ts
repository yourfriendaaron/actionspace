/**
 * The search domain: the app's one search (`CAP-20`), defined over the
 * resource types the three record-holding domains declare. It reads each
 * declaration and nothing else of a domain: a card comes back only to a
 * caller holding its type's read scope and, for a person, a live relationship
 * to the book that holds it. An enquiry's card is ingested external text and
 * comes back wrapped.
 *
 * With an embedder bound, search embeds the text of each call under its
 * spend cap and fuses the vector leg, and the app defines the embedding fill
 * the scheduled job invokes (`jobs/fill-embeddings.ts`). A clinical site is
 * `restricted` and its declaration records no decision to embed it, so the
 * fill never reads a site: it is found by keyword alone. The site's sponsor
 * is a type of its own, which carries nothing of a site.
 *
 * Typing-ahead is the same capability called with `typing_ahead`: the keyword
 * leg answers the start of a word under the same scopes and relationships,
 * and the embedder is never called. Those calls draw on a bucket of their
 * own at the default 600 a minute, and meet no spend cap (`CAP-17`).
 */
import { defineEmbeddingFill, defineSearch } from "../../../../index.js";
import type {
  Embedder,
  EmbeddingFillHandle,
  EmbeddingFillPort,
  Registry,
  SearchCapabilityHandle,
  SearchPort,
  SpendCap,
} from "../../../../index.js";
import { FILL_EMBEDDINGS } from "../../jobs/fill-embeddings.js";
import { SCOPES } from "../../scopes.js";
import { site } from "../clinical/site.js";
import { sponsor } from "../clinical/sponsor.js";
import { person } from "../contacts/person.js";
import { enquiry } from "../investors/enquiry.js";
import { firm } from "../investors/firm.js";

/** Every searchable resource type the app declares, in the order the registry records them. */
export const SEARCHABLE = [firm, person, site, enquiry, sponsor] as const;

/** What one person's searches may spend on embedding their text in a day, in cents (`CAP-18`). */
export const SEARCH_SPEND_CAP: SpendCap = { currency: "USD", per_principal_per_day: 200 };

/**
 * A person's searches once each embeds its text: the `write` class's rate,
 * above the `external` class's 30 a minute, which a person paging through
 * results and a playbook resolving names would reach. The spend cap is what
 * bounds the money (`CAP-17`).
 */
export const SEARCH_RATE_LIMIT = { per_principal: "120/minute" } as const;

/** What the fill may spend in a day, in cents (`CAP-18`). */
export const FILL_SPEND_CAP: SpendCap = { currency: "USD", per_principal_per_day: 2000 };

export function defineBriefingSearch(registry: Registry, search: SearchPort, embedder?: Embedder): SearchCapabilityHandle {
  return defineSearch({
    resource_types: SEARCHABLE,
    search,
    registry,
    ...(embedder === undefined ? {} : { embedder, spend_cap: SEARCH_SPEND_CAP, rate_limit: SEARCH_RATE_LIMIT }),
  });
}

export function defineBriefingEmbeddingFill(registry: Registry, fill: EmbeddingFillPort, embedder: Embedder): EmbeddingFillHandle {
  return defineEmbeddingFill({
    resource_types: SEARCHABLE,
    fill,
    embedder,
    spend_cap: FILL_SPEND_CAP,
    required_scope: SCOPES.EMBEDDING_FILL,
    batch: FILL_EMBEDDINGS.batch,
    embed_wait_ms: FILL_EMBEDDINGS.embed_wait_seconds * 1000,
    rate_limit: { per_principal: `${String(FILL_EMBEDDINGS.limit_per_minute)}/minute` },
    registry,
  });
}
