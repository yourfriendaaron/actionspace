/**
 * The contacts domain's book: the governing resource of the people it holds
 * (`AUTHZ-10`). Its owner is the principal who opened it and its members are
 * the principals the owner shares it with. A relationship row changes in the
 * transaction of the capability that changes it (`AUTHZ-11`), and search
 * reads those rows live, so no search entry is rewritten when one changes.
 */
import { z } from "zod";
import { resourceTypes } from "../../../../index.js";
import type { RegisteredCapability, Registry } from "../../../../index.js";
import { BOOK } from "../../authz/visibility.js";
import { bookStore } from "../../db/contacts/books.js";
import { SCOPES } from "../../scopes.js";

export const RESOURCE_TYPES = resourceTypes("contacts", "book", "person");

const BookId = z.string().min(1).max(64);
const Sub = z.string().min(1).max(200);
const Membership = z.object({ book_id: z.string(), user_sub: z.string(), member: z.boolean() });

const OpenBookInput = z.strictObject({ name: z.string().min(1).max(200) });
const OpenBookOutput = z.object({ book: z.object({ id: z.string(), name: z.string(), owner_sub: z.string() }) });
const MemberInput = z.strictObject({ book_id: BookId, user_sub: Sub });
const MemberOutput = z.object({ membership: Membership });

export interface BookCapabilities {
  openBook: RegisteredCapability<typeof OpenBookInput, typeof OpenBookOutput>;
  addBookMember: RegisteredCapability<typeof MemberInput, typeof MemberOutput>;
  removeBookMember: RegisteredCapability<typeof MemberInput, typeof MemberOutput>;
}

export function defineBookCapabilities(registry: Registry): BookCapabilities {
  const openBook = registry.define({
    name: "open_book",
    title: "Open a book of contacts",
    summary: "Open a book of contacts. Whoever opens it owns it and decides who else sees the people in it.",
    required_scope: SCOPES.BOOK_OPEN,
    visibility: {
      none: true,
      reason: "a new book has no relationship yet: the caller becomes its owner in the same transaction",
      reattest_by: "2027-10-01",
    },
    side_effects: ["write"],
    data_class: "internal",
    resource_type: RESOURCE_TYPES.book,
    resource_id: ({ output }) => output.book.id,
    rest: { method: "POST", path: "/v1/books" },
    idempotency: "key",
    input: OpenBookInput,
    output: OpenBookOutput,
    handler: async (input, ctx) => {
      const row = await bookStore(ctx.db).insert({
        id: `bok_${globalThis.crypto.randomUUID()}`,
        name: input.name,
        owner_sub: ctx.acting_for.sub,
      });
      return { book: { id: row.id, name: row.name, owner_sub: row.owner_sub } };
    },
  });

  const addBookMember = registry.define({
    name: "add_book_member",
    title: "Share a book of contacts",
    summary: "Add a member to a book of contacts you own. The member sees every person in the book from the next request.",
    required_scope: SCOPES.BOOK_SHARE,
    visibility: { resource: BOOK, relation: ["owner"], id: "book_id" },
    side_effects: ["write", "idempotent"],
    data_class: "internal",
    resource_type: RESOURCE_TYPES.book,
    resource_id_path: "book_id",
    concurrency: { none: true, reason: "a membership is one row keyed by book and member; adding it twice leaves one" },
    rest: { method: "POST", path: "/v1/books/{book_id}/members", success: 200 },
    failure_states: [{ code: "not_found", status: 404, when: "the caller owns no book with that id" }],
    input: MemberInput,
    output: MemberOutput,
    handler: async ({ book_id, user_sub }, ctx) => {
      await bookStore(ctx.db).addMember(book_id, user_sub);
      return { membership: { book_id, user_sub, member: true } };
    },
  });

  const removeBookMember = registry.define({
    name: "remove_book_member",
    title: "Stop sharing a book of contacts",
    summary:
      "Remove a member from a book of contacts you own. The member stops seeing the people in the book from the next request.",
    required_scope: SCOPES.BOOK_SHARE,
    visibility: { resource: BOOK, relation: ["owner"], id: "book_id" },
    side_effects: ["write", "idempotent"],
    data_class: "internal",
    resource_type: RESOURCE_TYPES.book,
    resource_id_path: "book_id",
    concurrency: { none: true, reason: "a membership is one row keyed by book and member; removing it twice leaves none" },
    rest: { method: "POST", path: "/v1/books/{book_id}/remove-member" },
    failure_states: [{ code: "not_found", status: 404, when: "the caller owns no book with that id" }],
    input: MemberInput,
    output: MemberOutput,
    handler: async ({ book_id, user_sub }, ctx) => {
      await bookStore(ctx.db).removeMember(book_id, user_sub);
      return { membership: { book_id, user_sub, member: false } };
    },
  });

  return { openBook, addBookMember, removeBookMember };
}
