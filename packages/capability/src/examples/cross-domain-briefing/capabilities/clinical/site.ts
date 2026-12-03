/**
 * The clinical domain's site: its searchable resource type, declared once,
 * and the two writes that keep its search entry true. A site is `restricted`,
 * so its read scope and each write's scope is held by nothing unrestricted
 * (`JWT-15a`).
 */
import { z } from "zod";
import { Conflict, InternalError, KEY_KINDS, NotFound, packCards, resourceTypes, searchResourceType } from "../../../../index.js";
import type { RegisteredCapability, Registry, SearchProjectionPort } from "../../../../index.js";
import type { SiteRow } from "../../db/clinical/schema.js";
import { siteStore } from "../../db/clinical/sites.js";
import { isUniqueViolation } from "../../db/sql.js";
import { SCOPES } from "../../scopes.js";

export const RESOURCE_TYPES = resourceTypes("clinical", "site");

/** What a site's declaration reads: the row, or a site as a capability returned it. */
export type SiteRecord = Omit<SiteRow, "created_at">;

/** `clinical.site` as search holds it. A site links by its place; its sponsor is text on the card. */
export const site = searchResourceType<SiteRecord>({
  resource_type: RESOURCE_TYPES.site,
  read_scope: SCOPES.SITE_READ,
  data_class: "restricted",
  row_id: (record) => record.id,
  updated_at: (record) => record.updated_at,
  card: (record) => ({
    title: record.name,
    card_text: `${record.name}, a clinical site in ${record.city_name}. Sponsored by ${record.sponsor_name}.`,
    render_data: { city_name: record.city_name, country: record.country, sponsor_name: record.sponsor_name },
  }),
  deep_link: (record) => `/clinical/sites/${record.id}`,
  shared_keys: [
    { kind: KEY_KINDS.country, value: (record) => record.country },
    { kind: KEY_KINDS.city, value: (record) => record.city },
  ],
});

/** A site as every capability of the domain returns it. */
export const Site = z.object({
  id: z.string(),
  name: z.string(),
  sponsor_name: z.string(),
  country: z.string(),
  city: z.string(),
  city_name: z.string(),
  closed_at: z.string().nullable(),
  updated_at: z.string(),
});

export function shown(row: SiteRow): z.infer<typeof Site> {
  return {
    id: row.id,
    name: row.name,
    sponsor_name: row.sponsor_name,
    country: row.country,
    city: row.city,
    city_name: row.city_name,
    closed_at: row.closed_at === null ? null : row.closed_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

/** A listed site's card in a pack: rendered by the declaration above from what the list returned. */
export const siteCards = packCards(site, (item: z.infer<typeof Site>) => ({
  ...item,
  closed_at: item.closed_at === null ? null : new Date(item.closed_at),
  updated_at: new Date(item.updated_at),
}));

const RecordSiteInput = z.strictObject({
  name: z.string().min(1).max(200),
  sponsor_name: z.string().min(1).max(200),
  country: z.string().length(2).regex(/^[A-Z]{2}$/),
  city: z.string().length(5).regex(/^[A-Z]{2}[A-Z2-9]{3}$/),
  city_name: z.string().min(1).max(120),
});
const CloseSiteInput = z.strictObject({ site_id: z.string().min(1).max(64) });
const SiteOutput = z.object({ site: Site });

export interface SiteCapabilities {
  recordSite: RegisteredCapability<typeof RecordSiteInput, typeof SiteOutput>;
  closeSite: RegisteredCapability<typeof CloseSiteInput, typeof SiteOutput>;
}

export function defineSiteCapabilities(registry: Registry, projection: SearchProjectionPort): SiteCapabilities {
  const recordSite = registry.define({
    name: "record_site",
    title: "Record a clinical site",
    summary: "Record a clinical site with its sponsor and the city it runs in.",
    required_scope: SCOPES.SITE_RECORD,
    side_effects: ["write"],
    data_class: "restricted",
    resource_type: RESOURCE_TYPES.site,
    resource_id: ({ output }) => output.site.id,
    rest: { method: "POST", path: "/v1/sites" },
    idempotency: "key",
    failure_states: [{ code: "conflict", status: 409, when: "a site of that name is already recorded in that city" }],
    input: RecordSiteInput,
    output: SiteOutput,
    handler: async (input, ctx) => {
      let row: SiteRow;
      try {
        row = await siteStore(ctx.db).insert({ ...input, id: `sit_${globalThis.crypto.randomUUID()}` });
      } catch (error) {
        if (isUniqueViolation(error)) throw new Conflict("site_exists", "A site of that name is already recorded in that city.");
        throw error;
      }
      await projection.project({ handle: ctx.db }, site.entry(row));
      return { site: shown(row) };
    },
  });

  const closeSite = registry.define({
    name: "close_site",
    title: "Close a clinical site",
    summary: "Close a clinical site. It stays on record and leaves search.",
    required_scope: SCOPES.SITE_CLOSE,
    side_effects: ["write", "idempotent"],
    data_class: "restricted",
    resource_type: RESOURCE_TYPES.site,
    resource_id_path: "site_id",
    concurrency: { none: true, reason: "closing stamps one timestamp once, so a second close changes nothing" },
    rest: { method: "POST", path: "/v1/sites/{site_id}/close" },
    failure_states: [{ code: "not_found", status: 404, when: "no site carries that id" }],
    input: CloseSiteInput,
    output: SiteOutput,
    handler: async ({ site_id }, ctx) => {
      const row = await siteStore(ctx.db).close(site_id);
      if (row === undefined) throw new NotFound(RESOURCE_TYPES.site, site_id);
      // A closed site that search still returns is not closed: the unit rolls back.
      if ((await projection.markDeleted({ handle: ctx.db }, site.record(row))) === 0) {
        throw new InternalError("The site's search entry could not be marked deleted, so nothing was closed.");
      }
      return { site: shown(row) };
    },
  });

  return { recordSite, closeSite };
}
