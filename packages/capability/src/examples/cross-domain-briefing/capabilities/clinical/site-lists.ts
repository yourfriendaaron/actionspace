/**
 * The clinical domain's lists, each `restricted` under the site's read scope
 * (`JWT-15a`). `list_sites` filters on a site's place (`API-12`), and
 * `list_linked_sites` is the domain's link capability: the sites linked to a
 * given site by the sponsor they share. Each is answered inside the clinical
 * schema (`DATA-01`); a closed site is in neither.
 */
import { KEY_KINDS, givenRecord, keyFilter, listInput, listOutput, pageResult, pageWindow } from "../../../../index.js";
import type { RegisteredCapability, Registry } from "../../../../index.js";
import { siteStore } from "../../db/clinical/sites.js";
import { SCOPES } from "../../scopes.js";
import { RESOURCE_TYPES, Site, shown } from "./site.js";

const ListSitesInput = listInput({
  sort: ["name"],
  filters: { country: keyFilter(KEY_KINDS.country), city: keyFilter(KEY_KINDS.city) },
});
const LinkedSitesInput = listInput({ filters: { site_id: givenRecord(RESOURCE_TYPES.site) } });
const SitesOutput = listOutput(Site);

export interface SiteListCapabilities {
  listSites: RegisteredCapability<typeof ListSitesInput, typeof SitesOutput>;
  listLinkedSites: RegisteredCapability<typeof LinkedSitesInput, typeof SitesOutput>;
}

export function defineSiteListCapabilities(registry: Registry): SiteListCapabilities {
  const listSites = registry.define({
    name: "list_sites",
    title: "List clinical sites",
    summary: "List the open clinical sites, by country or city.",
    required_scope: SCOPES.SITE_READ,
    side_effects: ["read"],
    data_class: "restricted",
    resource_type: RESOURCE_TYPES.site,
    rest: { method: "GET", path: "/v1/sites" },
    input: ListSitesInput,
    output: SitesOutput,
    handler: async (input, ctx) => {
      const found = await siteStore(ctx.db).list(input, pageWindow(input));
      return pageResult(input, found.rows.map(shown), found.total);
    },
  });

  const listLinkedSites = registry.define({
    name: "list_linked_sites",
    title: "List the sites linked to a site",
    summary: "List the open clinical sites linked to a given site: those the same sponsor runs.",
    required_scope: SCOPES.SITE_READ,
    side_effects: ["read"],
    data_class: "restricted",
    resource_type: RESOURCE_TYPES.site,
    resource_id_path: "site_id",
    rest: { method: "GET", path: "/v1/sites/{site_id}/linked" },
    input: LinkedSitesInput,
    output: SitesOutput,
    handler: async (input, ctx) => {
      const found = await siteStore(ctx.db).linkedTo(input.site_id, pageWindow(input));
      return pageResult(input, found.rows.map(shown), found.total);
    },
  });

  return { listSites, listLinkedSites };
}
