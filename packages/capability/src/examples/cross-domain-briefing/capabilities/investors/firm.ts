/**
 * The investors domain's firm: its searchable resource type, declared once,
 * and the two writes that keep its search entry true. Each write calls
 * `project` or `markDeleted` on its own unit, so the entry and its shared keys
 * commit or roll back with the record (`DATA-01`, `DATA-14`). The pipeline
 * reads that call on the unit before it commits and refuses a write that made
 * none (`CAP-20`).
 */
import { z } from "zod";
import { Conflict, InternalError, KEY_KINDS, NotFound, packCards, resourceTypes, searchResourceType } from "../../../../index.js";
import type { RegisteredCapability, Registry, SearchProjectionPort } from "../../../../index.js";
import { firmStore } from "../../db/investors/firms.js";
import type { FirmRow } from "../../db/investors/schema.js";
import { isUniqueViolation } from "../../db/sql.js";
import { SCOPES } from "../../scopes.js";

export const RESOURCE_TYPES = resourceTypes("investors", "firm", "backing");

/** What a firm's declaration reads: the row, or a firm as a capability returned it. */
export type FirmRecord = Omit<FirmRow, "created_at">;

/** `investors.firm` as search holds it. A firm links by its email domain and its place. */
export const firm = searchResourceType<FirmRecord>({
  resource_type: RESOURCE_TYPES.firm,
  read_scope: SCOPES.FIRM_READ,
  data_class: "confidential",
  row_id: (record) => record.id,
  updated_at: (record) => record.updated_at,
  card: (record) => ({
    title: record.name,
    card_text: `${record.name}, an investor in ${record.city_name}. ${record.focus}`,
    render_data: { city_name: record.city_name, country: record.country },
  }),
  deep_link: (record) => `/investors/firms/${record.id}`,
  shared_keys: [
    { kind: KEY_KINDS.email_domain, value: (record) => record.email_domain },
    { kind: KEY_KINDS.country, value: (record) => record.country },
    { kind: KEY_KINDS.city, value: (record) => record.city },
  ],
});

const Country = z.string().length(2).regex(/^[A-Z]{2}$/);
const City = z.string().length(5).regex(/^[A-Z]{2}[A-Z2-9]{3}$/);

/** A firm as every capability of the domain returns it. */
export const Firm = z.object({
  id: z.string(),
  name: z.string(),
  email_domain: z.string(),
  country: z.string(),
  city: z.string(),
  city_name: z.string(),
  focus: z.string(),
  archived_at: z.string().nullable(),
  updated_at: z.string(),
});

export function shown(row: FirmRow): z.infer<typeof Firm> {
  return {
    id: row.id,
    name: row.name,
    email_domain: row.email_domain,
    country: row.country,
    city: row.city,
    city_name: row.city_name,
    focus: row.focus,
    archived_at: row.archived_at === null ? null : row.archived_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

/** A listed firm's card in a pack: rendered by the declaration above from what the list returned. */
export const firmCards = packCards(firm, (item: z.infer<typeof Firm>) => ({
  ...item,
  archived_at: item.archived_at === null ? null : new Date(item.archived_at),
  updated_at: new Date(item.updated_at),
}));

const RecordFirmInput = z.strictObject({
  name: z.string().min(1).max(200),
  email_domain: z
    .string()
    .min(3)
    .max(253)
    .refine((value) => KEY_KINDS.email_domain.normalise(value) !== undefined, "Give the firm's email domain."),
  country: Country,
  city: City,
  city_name: z.string().min(1).max(120),
  focus: z.string().min(1).max(500),
});
const ArchiveFirmInput = z.strictObject({ firm_id: z.string().min(1).max(64) });
const FirmOutput = z.object({ firm: Firm });

export interface FirmCapabilities {
  recordFirm: RegisteredCapability<typeof RecordFirmInput, typeof FirmOutput>;
  archiveFirm: RegisteredCapability<typeof ArchiveFirmInput, typeof FirmOutput>;
}

export function defineFirmCapabilities(registry: Registry, projection: SearchProjectionPort): FirmCapabilities {
  const recordFirm = registry.define({
    name: "record_firm",
    title: "Record an investor firm",
    summary: "Record an investor firm with its email domain and the city it invests from.",
    required_scope: SCOPES.FIRM_RECORD,
    side_effects: ["write"],
    data_class: "confidential",
    resource_type: RESOURCE_TYPES.firm,
    resource_id: ({ output }) => output.firm.id,
    rest: { method: "POST", path: "/v1/firms" },
    idempotency: "key",
    failure_states: [{ code: "conflict", status: 409, when: "a firm with that email domain is already recorded" }],
    input: RecordFirmInput,
    output: FirmOutput,
    handler: async (input, ctx) => {
      const domain = KEY_KINDS.email_domain.normalise(input.email_domain);
      if (domain === undefined) throw new InternalError("The record_firm input admitted an email domain its key kind refuses.");
      let row: FirmRow;
      try {
        row = await firmStore(ctx.db).insert({ ...input, id: `frm_${globalThis.crypto.randomUUID()}`, email_domain: domain });
      } catch (error) {
        if (isUniqueViolation(error)) throw new Conflict("firm_exists", "A firm with that email domain is already recorded.");
        throw error;
      }
      await projection.project({ handle: ctx.db }, firm.entry(row));
      return { firm: shown(row) };
    },
  });

  const archiveFirm = registry.define({
    name: "archive_firm",
    title: "Archive an investor firm",
    summary: "Archive an investor firm. It stays on record and leaves search.",
    required_scope: SCOPES.FIRM_ARCHIVE,
    side_effects: ["write", "idempotent"],
    data_class: "confidential",
    resource_type: RESOURCE_TYPES.firm,
    resource_id_path: "firm_id",
    concurrency: { none: true, reason: "archiving stamps one timestamp once, so a second archive changes nothing" },
    rest: { method: "POST", path: "/v1/firms/{firm_id}/archive" },
    failure_states: [{ code: "not_found", status: 404, when: "no firm carries that id" }],
    input: ArchiveFirmInput,
    output: FirmOutput,
    handler: async ({ firm_id }, ctx) => {
      const row = await firmStore(ctx.db).archive(firm_id);
      if (row === undefined) throw new NotFound(RESOURCE_TYPES.firm, firm_id);
      // An archived firm that search still returns is not archived: the unit rolls back.
      if ((await projection.markDeleted({ handle: ctx.db }, firm.record(row))) === 0) {
        throw new InternalError("The firm's search entry could not be marked deleted, so nothing was archived.");
      }
      return { firm: shown(row) };
    },
  });

  return { recordFirm, archiveFirm };
}
