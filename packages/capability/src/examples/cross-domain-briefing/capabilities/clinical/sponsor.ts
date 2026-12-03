/**
 * The clinical domain's sponsor: a firm as this domain records it, by its
 * name and its email domain. Its searchable resource type is `confidential`
 * where a site's is `restricted`: a sponsor's card names the firm and nothing
 * of a site, so it may reach a prompt and a draft may cite it, while the
 * sites it runs reach the user's pack and no model (`CAP-16`). A sponsor is
 * found through search, by its email domain or its name.
 */
import { z } from "zod";
import { Conflict, InternalError, KEY_KINDS, resourceTypes, searchResourceType } from "../../../../index.js";
import type { RegisteredCapability, Registry, SearchProjectionPort } from "../../../../index.js";
import type { SponsorRow } from "../../db/clinical/schema.js";
import { sponsorStore } from "../../db/clinical/sponsors.js";
import { isUniqueViolation } from "../../db/sql.js";
import { SCOPES } from "../../scopes.js";

export const RESOURCE_TYPES = resourceTypes("clinical", "sponsor");

/** `clinical.sponsor` as search holds it. A sponsor links by its email domain. */
export const sponsor = searchResourceType<SponsorRow>({
  resource_type: RESOURCE_TYPES.sponsor,
  read_scope: SCOPES.SPONSOR_READ,
  data_class: "confidential",
  row_id: (record) => record.id,
  updated_at: (record) => record.updated_at,
  card: (record) => ({ title: record.name, card_text: `${record.name}, a sponsor of clinical sites.` }),
  deep_link: (record) => `/clinical/sponsors/${record.id}`,
  shared_keys: [{ kind: KEY_KINDS.email_domain, value: (record) => record.email_domain }],
});

const RecordSponsorInput = z.strictObject({
  name: z.string().min(1).max(200),
  email_domain: z
    .string()
    .min(3)
    .max(253)
    .refine((value) => KEY_KINDS.email_domain.normalise(value) !== undefined, "Give the sponsor's email domain."),
});
const SponsorOutput = z.object({ sponsor: z.object({ id: z.string(), name: z.string(), email_domain: z.string(), updated_at: z.string() }) });

export interface SponsorCapabilities {
  recordSponsor: RegisteredCapability<typeof RecordSponsorInput, typeof SponsorOutput>;
}

export function defineSponsorCapabilities(registry: Registry, projection: SearchProjectionPort): SponsorCapabilities {
  const recordSponsor = registry.define({
    name: "record_sponsor",
    title: "Record a sponsor",
    summary: "Record a firm that sponsors clinical sites, with its name and its email domain.",
    required_scope: SCOPES.SPONSOR_RECORD,
    side_effects: ["write"],
    data_class: "confidential",
    resource_type: RESOURCE_TYPES.sponsor,
    resource_id: ({ output }) => output.sponsor.id,
    rest: { method: "POST", path: "/v1/sponsors" },
    idempotency: "key",
    failure_states: [{ code: "conflict", status: 409, when: "a sponsor with that email domain is already recorded" }],
    input: RecordSponsorInput,
    output: SponsorOutput,
    handler: async (input, ctx) => {
      const emailDomain = KEY_KINDS.email_domain.normalise(input.email_domain);
      if (emailDomain === undefined) throw new InternalError("The record_sponsor input admitted an email domain its key kind refuses.");
      let row: SponsorRow;
      try {
        row = await sponsorStore(ctx.db).insert({
          id: `spo_${globalThis.crypto.randomUUID().replaceAll("-", "")}`,
          name: input.name,
          email_domain: emailDomain,
        });
      } catch (error) {
        if (isUniqueViolation(error)) throw new Conflict("sponsor_exists", "A sponsor with that email domain is already recorded.");
        throw error;
      }
      await projection.project({ handle: ctx.db }, sponsor.entry(row));
      return { sponsor: { id: row.id, name: row.name, email_domain: row.email_domain, updated_at: row.updated_at.toISOString() } };
    },
  });
  return { recordSponsor };
}
