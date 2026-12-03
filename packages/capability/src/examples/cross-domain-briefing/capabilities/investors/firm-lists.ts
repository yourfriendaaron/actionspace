/**
 * The investors domain's lists. `list_firms` filters on the three key kinds a
 * firm declares (`API-12`), and `list_firms_sharing_investor` is the domain's
 * link capability: the firms that share an investor with a given firm, read
 * from the backings `record_backing` writes. Each is answered inside the
 * investors schema (`DATA-01`); an archived firm is in neither.
 */
import { z } from "zod";
import { Conflict, KEY_KINDS, NotFound, givenRecord, keyFilter, listInput, listOutput, pageResult, pageWindow } from "../../../../index.js";
import type { RegisteredCapability, Registry } from "../../../../index.js";
import { firmStore } from "../../db/investors/firms.js";
import { SCOPES } from "../../scopes.js";
import { Firm, RESOURCE_TYPES, shown } from "./firm.js";

const FirmId = z.string().min(1).max(64);

const ListFirmsInput = listInput({
  sort: ["name"],
  filters: {
    country: keyFilter(KEY_KINDS.country),
    city: keyFilter(KEY_KINDS.city),
    email_domain: keyFilter(KEY_KINDS.email_domain),
  },
});
const SharingInvestorInput = listInput({ filters: { firm_id: givenRecord(RESOURCE_TYPES.firm) } });
const FirmsOutput = listOutput(Firm);

const RecordBackingInput = z.strictObject({ firm_id: FirmId, backer_firm_id: FirmId });
const RecordBackingOutput = z.object({ backing: z.object({ firm_id: z.string(), backer_firm_id: z.string() }) });

export interface FirmListCapabilities {
  listFirms: RegisteredCapability<typeof ListFirmsInput, typeof FirmsOutput>;
  listFirmsSharingInvestor: RegisteredCapability<typeof SharingInvestorInput, typeof FirmsOutput>;
  recordBacking: RegisteredCapability<typeof RecordBackingInput, typeof RecordBackingOutput>;
}

export function defineFirmListCapabilities(registry: Registry): FirmListCapabilities {
  const listFirms = registry.define({
    name: "list_firms",
    title: "List investor firms",
    summary: "List the investor firms on record, by country, city or email domain.",
    required_scope: SCOPES.FIRM_READ,
    side_effects: ["read"],
    data_class: "confidential",
    resource_type: RESOURCE_TYPES.firm,
    rest: { method: "GET", path: "/v1/firms" },
    input: ListFirmsInput,
    output: FirmsOutput,
    handler: async (input, ctx) => {
      const found = await firmStore(ctx.db).list(input, pageWindow(input));
      return pageResult(input, found.rows.map(shown), found.total);
    },
  });

  const listFirmsSharingInvestor = registry.define({
    name: "list_firms_sharing_investor",
    title: "List firms that share an investor with a firm",
    summary: "List the firms on record that share an investor with a given firm: a backer of the one also backs the other.",
    required_scope: SCOPES.FIRM_READ,
    side_effects: ["read"],
    data_class: "confidential",
    resource_type: RESOURCE_TYPES.firm,
    resource_id_path: "firm_id",
    rest: { method: "GET", path: "/v1/firms/{firm_id}/sharing-investor" },
    input: SharingInvestorInput,
    output: FirmsOutput,
    handler: async (input, ctx) => {
      const found = await firmStore(ctx.db).sharingInvestor(input.firm_id, pageWindow(input));
      return pageResult(input, found.rows.map(shown), found.total);
    },
  });

  const recordBacking = registry.define({
    name: "record_backing",
    title: "Record that a firm backs another",
    summary: "Record that one firm on record invests in another. Firms that share a backer share an investor.",
    required_scope: SCOPES.BACKING_RECORD,
    side_effects: ["write", "idempotent"],
    data_class: "confidential",
    resource_type: RESOURCE_TYPES.backing,
    resource_id_path: "firm_id",
    concurrency: { none: true, reason: "a backing is one row keyed by firm and backer; recording it twice leaves one" },
    rest: { method: "POST", path: "/v1/firms/{firm_id}/backers", success: 200 },
    failure_states: [
      { code: "not_found", status: 404, when: "either firm is not on record; the error names the one that is missing" },
      { code: "conflict", status: 409, when: "the firm is named as its own backer, or either firm is archived" },
    ],
    input: RecordBackingInput,
    output: RecordBackingOutput,
    handler: async ({ firm_id, backer_firm_id }, ctx) => {
      if (firm_id === backer_firm_id) throw new Conflict("backing_itself", "A firm is not its own backer.");
      const store = firmStore(ctx.db);
      const standing = await store.standing([firm_id, backer_firm_id]);
      for (const id of [firm_id, backer_firm_id]) {
        const firm = standing.find((row) => row.id === id);
        if (firm === undefined) throw new NotFound(RESOURCE_TYPES.firm, id);
        if (firm.archived) throw new Conflict("firm_archived", "An archived firm backs nothing and is backed by nothing new.");
      }
      await store.recordBacking(firm_id, backer_firm_id);
      return { backing: { firm_id, backer_firm_id } };
    },
  });

  return { listFirms, listFirmsSharingInvestor, recordBacking };
}
