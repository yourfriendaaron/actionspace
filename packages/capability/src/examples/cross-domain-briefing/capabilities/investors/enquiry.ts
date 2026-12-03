/**
 * The investors domain's enquiry: an email a sender outside the app wrote
 * in, recorded as ingested external text. Its searchable resource type
 * declares `external_text`, so every card of it leaves wrapped on every
 * surface (`SEC-08`, `MCP-10`): from search, and in a pack. The card is the
 * sender and the subject; the body is kept on the record and no card
 * carries it. `record_enquiry` and `list_enquiries` return ids and times
 * alone, which the app generated (`SEC-08b`): the list says which enquiries a
 * sender's address is on and when each arrived, and a card of one comes from
 * search.
 */
import { z } from "zod";
import { InternalError, KEY_KINDS, keyFilter, listInput, listOutput, packDates, pageResult, pageWindow, searchResourceType } from "../../../../index.js";
import type { RegisteredCapability, Registry, SearchProjectionPort } from "../../../../index.js";
import { enquiryStore } from "../../db/investors/enquiries.js";
import type { EnquiryRow } from "../../db/investors/schema.js";
import { SCOPES } from "../../scopes.js";

export const ENQUIRY = "investors.enquiry";

/** `investors.enquiry` as search holds it. An enquiry links by its sender's address and its domain. */
export const enquiry = searchResourceType<EnquiryRow>({
  resource_type: ENQUIRY,
  read_scope: SCOPES.ENQUIRY_READ,
  data_class: "confidential",
  external_text: "email_body",
  row_id: (record) => record.id,
  updated_at: (record) => record.updated_at,
  card: (record) => ({ title: record.subject, card_text: `From ${record.sender_email}: ${record.subject}` }),
  deep_link: (record) => `/investors/enquiries/${record.id}`,
  shared_keys: [
    { kind: KEY_KINDS.email, value: (record) => record.sender_email },
    { kind: KEY_KINDS.email_domain, value: (record) => record.sender_email },
  ],
});

const RecordEnquiryInput = z.strictObject({
  sender_email: z
    .string()
    .min(3)
    .max(320)
    .refine((value) => KEY_KINDS.email.normalise(value) !== undefined, "Give the sender's email address."),
  subject: z.string().min(1).max(300),
  body: z.string().min(1).max(20000),
});
const EnquiryRef = z.object({ id: z.string(), received_at: z.string() });
const RecordEnquiryOutput = z.object({ enquiry: EnquiryRef });
const ListEnquiriesInput = listInput({ filters: { email: keyFilter(KEY_KINDS.email) } });
const EnquiriesOutput = listOutput(EnquiryRef);

/** A listed enquiry in a pack: its arrival orders the card search returned for it. No card is rendered from the list. */
export const enquiryDates = packDates(enquiry, (item: z.infer<typeof EnquiryRef>) => ({
  row_id: item.id,
  updated_at: new Date(item.received_at),
}));

export interface EnquiryCapabilities {
  recordEnquiry: RegisteredCapability<typeof RecordEnquiryInput, typeof RecordEnquiryOutput>;
  listEnquiries: RegisteredCapability<typeof ListEnquiriesInput, typeof EnquiriesOutput>;
}

export function defineEnquiryCapabilities(registry: Registry, projection: SearchProjectionPort): EnquiryCapabilities {
  const recordEnquiry = registry.define({
    name: "record_enquiry",
    title: "Record an enquiry",
    summary: "Record an email a sender outside the app wrote in, with the sender's address, its subject and its body.",
    required_scope: SCOPES.ENQUIRY_RECORD,
    side_effects: ["write"],
    data_class: "confidential",
    resource_type: ENQUIRY,
    resource_id: ({ output }) => output.enquiry.id,
    rest: { method: "POST", path: "/v1/enquiries" },
    idempotency: "key",
    input: RecordEnquiryInput,
    output: RecordEnquiryOutput,
    handler: async (input, ctx) => {
      const senderEmail = KEY_KINDS.email.normalise(input.sender_email);
      if (senderEmail === undefined) throw new InternalError("The record_enquiry input admitted an email address its key kind refuses.");
      const row = await enquiryStore(ctx.db).insert({
        ...input,
        // Letters and digits alone: the id leaves outside the wrapper (`EXTERNAL_ROW_ID_PATTERN`).
        id: `enq_${globalThis.crypto.randomUUID().replaceAll("-", "")}`,
        sender_email: senderEmail,
      });
      await projection.project({ handle: ctx.db }, enquiry.entry(row));
      return { enquiry: { id: row.id, received_at: row.created_at.toISOString() } };
    },
  });
  const listEnquiries = registry.define({
    name: "list_enquiries",
    title: "List enquiries",
    summary: "List the enquiries on record by id and time of arrival, the newest first, by the sender's email address.",
    required_scope: SCOPES.ENQUIRY_READ,
    side_effects: ["read"],
    data_class: "confidential",
    resource_type: ENQUIRY,
    rest: { method: "GET", path: "/v1/enquiries" },
    input: ListEnquiriesInput,
    output: EnquiriesOutput,
    handler: async (input, ctx) => {
      const found = await enquiryStore(ctx.db).list(input, pageWindow(input));
      return pageResult(
        input,
        found.rows.map((row) => ({ id: row.id, received_at: row.created_at.toISOString() })),
        found.total,
      );
    },
  });

  return { recordEnquiry, listEnquiries };
}
