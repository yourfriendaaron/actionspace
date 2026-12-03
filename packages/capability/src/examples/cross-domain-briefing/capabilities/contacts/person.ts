/**
 * The contacts domain's person: its searchable resource type, declared once
 * with the book that governs who sees it, and the two writes that keep its
 * search entry true. `erase_person` is the hard delete (`DATA-20`): it takes
 * the row, its search entries and its shared keys in one transaction, and it
 * is kept off `mcp` (`CAP-15`(b)).
 */
import { z } from "zod";
import { Conflict, Forbidden, InternalError, KEY_KINDS, NotFound, admittingScopes, packCards, searchResourceType } from "../../../../index.js";
import type { InvocableCapability, RegisteredCapability, Registry, SearchProjectionPort } from "../../../../index.js";
import { BOOK, BOOK_RELATIONSHIPS } from "../../authz/visibility.js";
import { personStore } from "../../db/contacts/people.js";
import type { PersonRow } from "../../db/contacts/schema.js";
import { isUniqueViolation } from "../../db/sql.js";
import { SCOPES } from "../../scopes.js";
import { RESOURCE_TYPES } from "./book.js";

/** What a person's declaration reads: the row, or a person as a capability returned them. */
export type PersonRecord = Omit<PersonRow, "created_at">;

/** `contacts.person` as search holds it. A person links by email address and by place. */
export const person = searchResourceType<PersonRecord>({
  resource_type: RESOURCE_TYPES.person,
  read_scope: SCOPES.PERSON_READ,
  data_class: "confidential",
  row_id: (record) => record.id,
  updated_at: (record) => record.updated_at,
  card: (record) => ({
    title: record.full_name,
    card_text: `${record.full_name}, ${record.role_title} at ${record.firm_name}, ${record.city_name}.`,
    render_data: { firm_name: record.firm_name, city_name: record.city_name, country: record.country },
  }),
  deep_link: (record) => `/contacts/people/${record.id}`,
  shared_keys: [
    { kind: KEY_KINDS.email, value: (record) => record.email },
    { kind: KEY_KINDS.country, value: (record) => record.country },
    { kind: KEY_KINDS.city, value: (record) => record.city },
  ],
  visibility: { resource: BOOK, id: (record) => record.book_id, relationships: BOOK_RELATIONSHIPS },
});

/** A person as every capability of the domain returns it. */
export const Person = z.object({
  id: z.string(),
  book_id: z.string(),
  full_name: z.string(),
  email: z.string(),
  role_title: z.string(),
  firm_name: z.string(),
  country: z.string(),
  city: z.string(),
  city_name: z.string(),
  updated_at: z.string(),
});

export function shown(row: PersonRow): z.infer<typeof Person> {
  return {
    id: row.id,
    book_id: row.book_id,
    full_name: row.full_name,
    email: row.email,
    role_title: row.role_title,
    firm_name: row.firm_name,
    country: row.country,
    city: row.city,
    city_name: row.city_name,
    updated_at: row.updated_at.toISOString(),
  };
}

/** A listed person's card in a pack: rendered by the declaration above from what the list returned. */
export const personCards = packCards(person, (item: z.infer<typeof Person>) => ({
  ...item,
  updated_at: new Date(item.updated_at),
}));

const RecordPersonInput = z.strictObject({
  book_id: z.string().min(1).max(64),
  full_name: z.string().min(1).max(200),
  email: z
    .string()
    .min(3)
    .max(320)
    .refine((value) => KEY_KINDS.email.normalise(value) !== undefined, "Give the person's email address."),
  role_title: z.string().min(1).max(200),
  firm_name: z.string().min(1).max(200),
  country: z.string().length(2).regex(/^[A-Z]{2}$/),
  city: z.string().length(5).regex(/^[A-Z]{2}[A-Z2-9]{3}$/),
  city_name: z.string().min(1).max(120),
});
const RecordPersonOutput = z.object({ person: Person });
const ErasePersonInput = z.strictObject({ book_id: z.string().min(1).max(64), person_id: z.string().min(1).max(64) });
const ErasePersonOutput = z.object({ erased: z.object({ person_id: z.string() }) });

export interface PersonCapabilities {
  recordPerson: RegisteredCapability<typeof RecordPersonInput, typeof RecordPersonOutput>;
  erasePerson: RegisteredCapability<typeof ErasePersonInput, typeof ErasePersonOutput>;
}

/** The briefings domain's hard delete, as `erase_person` invokes it: the erased person's citation key and address in, the count out. */
export type DraftErasure = InvocableCapability<z.ZodType<{ cite: string; address: string }>, z.ZodType<{ removed: number }>> & { readonly name: string };

export function definePersonCapabilities(registry: Registry, projection: SearchProjectionPort, eraseDrafts: DraftErasure): PersonCapabilities {
  const recordPerson = registry.define({
    name: "record_person",
    title: "Record a person",
    summary: "Record a person in a book of contacts, with their email address, their firm and their city.",
    required_scope: SCOPES.PERSON_RECORD,
    visibility: { resource: BOOK, relation: ["owner", "member"], id: "book_id" },
    side_effects: ["write"],
    data_class: "confidential",
    resource_type: RESOURCE_TYPES.person,
    resource_id: ({ output }) => output.person.id,
    rest: { method: "POST", path: "/v1/people" },
    idempotency: "key",
    failure_states: [
      { code: "not_found", status: 404, when: "the caller is related to no book with that id" },
      { code: "conflict", status: 409, when: "the book already holds a person with that email address" },
    ],
    input: RecordPersonInput,
    output: RecordPersonOutput,
    handler: async (input, ctx) => {
      const email = KEY_KINDS.email.normalise(input.email);
      if (email === undefined) throw new InternalError("The record_person input admitted an email address its key kind refuses.");
      let row: PersonRow;
      try {
        row = await personStore(ctx.db).insert({
          ...input,
          id: `per_${globalThis.crypto.randomUUID()}`,
          email,
        });
      } catch (error) {
        if (isUniqueViolation(error)) throw new Conflict("person_exists", "The book already holds a person with that email address.");
        throw error;
      }
      await projection.project({ handle: ctx.db }, person.entry(row));
      return { person: shown(row) };
    },
  });

  const erasePerson = registry.define({
    name: "erase_person",
    title: "Erase a person",
    summary:
      "Erase a person from a book of contacts. The record, its search entries, its shared keys and every staged draft that cites the person " +
      "or answers their address, whoever owns it, are removed for good.",
    required_scope: SCOPES.PERSON_ERASE,
    visibility: { resource: BOOK, relation: ["owner", "member"], id: "book_id" },
    side_effects: ["destructive"],
    data_class: "confidential",
    resource_type: RESOURCE_TYPES.person,
    // The book's id is what visibility reads, so the person's reaches the audit row from the input (`CAP-26a`).
    resource_id: ({ input }) => input.person_id,
    concurrency: { none: true, reason: "an erasure removes the record whatever version it holds" },
    reversal: { none: true, reason: "an erasure keeps nothing to restore from" },
    surfaces: ["rest", "ui", "cli"],
    rest: { method: "POST", path: "/v1/books/{book_id}/erase-person" },
    failure_states: [{ code: "not_found", status: 404, when: "the book holds no person with that id" }],
    input: ErasePersonInput,
    output: ErasePersonOutput,
    handler: async ({ book_id, person_id }, ctx) => {
      // Asked first: an erasure that cannot reach the drafts removes nothing.
      const erasure = registry.get(eraseDrafts.name);
      if (erasure === undefined || !admittingScopes(erasure).some((scope) => ctx.scopes.includes(scope))) throw new Forbidden("missing_scope");
      const row = await personStore(ctx.db).erase(book_id, person_id);
      if (row === undefined) throw new NotFound(RESOURCE_TYPES.person, person_id);
      // An erasure that leaves the person's text in search is no erasure: the unit rolls back.
      if ((await projection.remove({ handle: ctx.db }, person.record(row))) === 0) {
        throw new InternalError("The person's search entry could not be removed, so nothing was erased.");
      }
      // Last, on the drafts' own unit (`CAP-02`), which commits before this one. A failure there throws here, and this
      // unit rolls back with the person still on record. Should this unit's own commit then fail, the drafts are gone,
      // the person is not, the call answers with the failure and a second call completes it: the erasure never reports
      // success with a draft left.
      await ctx.invoke(eraseDrafts, { cite: `${RESOURCE_TYPES.person}:${row.id}`, address: row.email });
      return { erased: { person_id } };
    },
  });

  return { recordPerson, erasePerson };
}
