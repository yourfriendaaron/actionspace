/**
 * The contacts domain's lists, each held to the books the caller is related
 * to (`CAP-19`, `AUTHZ-06`). `list_people` filters on a person's place, their
 * address and the email domain of it (`API-12`), and `list_linked_people` is
 * the domain's link capability: the people linked to a given person, by the
 * firm their addresses share or the book that holds both. Each is answered
 * inside the contacts schema (`DATA-01`).
 */
import { z } from "zod";
import { KEY_KINDS, givenRecord, keyFilter, listInput, listOutput, pageResult, pageWindow } from "../../../../index.js";
import type { RegisteredCapability, Registry } from "../../../../index.js";
import { BOOK } from "../../authz/visibility.js";
import { personStore } from "../../db/contacts/people.js";
import { SCOPES } from "../../scopes.js";
import { RESOURCE_TYPES } from "./book.js";
import { Person, shown } from "./person.js";

const ListPeopleInput = listInput({
  sort: ["full_name"],
  filters: {
    country: keyFilter(KEY_KINDS.country),
    city: keyFilter(KEY_KINDS.city),
    email_domain: keyFilter(KEY_KINDS.email_domain),
    email: keyFilter(KEY_KINDS.email),
  },
});
const PeopleOutput = listOutput(Person);
const LinkedPeopleInput = listInput({ filters: { person_id: givenRecord(RESOURCE_TYPES.person) } });
const LinkedPeopleOutput = listOutput(Person.extend({ relation: z.enum(["same_firm", "same_book"]) }));

export interface PersonListCapabilities {
  listPeople: RegisteredCapability<typeof ListPeopleInput, typeof PeopleOutput>;
  listLinkedPeople: RegisteredCapability<typeof LinkedPeopleInput, typeof LinkedPeopleOutput>;
}

export function definePersonListCapabilities(registry: Registry): PersonListCapabilities {
  const listPeople = registry.define({
    name: "list_people",
    title: "List people",
    summary: "List the people in the books of contacts you are related to, by country, city, email address or the email domain of their firm.",
    required_scope: SCOPES.PERSON_READ,
    visibility: { resource: BOOK, relation: ["owner", "member"], list: true },
    side_effects: ["read"],
    data_class: "confidential",
    resource_type: RESOURCE_TYPES.person,
    rest: { method: "GET", path: "/v1/people" },
    input: ListPeopleInput,
    output: PeopleOutput,
    handler: async (input, ctx) => {
      const found = await personStore(ctx.db).list(input, ctx.visible(BOOK), pageWindow(input));
      return pageResult(input, found.rows.map(shown), found.total);
    },
  });

  const listLinkedPeople = registry.define({
    name: "list_linked_people",
    title: "List the people linked to a person",
    summary:
      "List the people linked to a given person in the books of contacts you are related to: those at the same firm first, then those in the same book.",
    required_scope: SCOPES.PERSON_READ,
    visibility: { resource: BOOK, relation: ["owner", "member"], list: true },
    side_effects: ["read"],
    data_class: "confidential",
    resource_type: RESOURCE_TYPES.person,
    resource_id_path: "person_id",
    rest: { method: "GET", path: "/v1/people/{person_id}/linked" },
    input: LinkedPeopleInput,
    output: LinkedPeopleOutput,
    handler: async (input, ctx) => {
      const found = await personStore(ctx.db).linkedTo(input.person_id, ctx.visible(BOOK), pageWindow(input));
      return pageResult(
        input,
        found.rows.map((row) => ({ ...shown(row), relation: row.relation })),
        found.total,
      );
    },
  });

  return { listPeople, listLinkedPeople };
}
