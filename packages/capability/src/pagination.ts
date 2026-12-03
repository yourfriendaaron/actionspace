/**
 * List paging (`API-10`) in the shape Carbon's `Pagination` consumes, and
 * search's, which pages by rank with no exact total; `page-pagination` lints
 * for these builders.
 */

import { z } from "zod";

/** Carbon's `Pagination` options; a conformance test pins them. */
export const PAGE_SIZES = [10, 20, 30, 40, 50] as const;
export type PageSize = (typeof PAGE_SIZES)[number];

/** The first option: Carbon falls back to `pageSizes[0]`. */
export const DEFAULT_PAGE_SIZE: PageSize = PAGE_SIZES[0];

/**
 * The last page a list or search takes: `(page - 1) * page_size` is still a
 * safe integer at the largest page size, so the window names a real offset.
 */
export const MAX_PAGE = Math.floor(Number.MAX_SAFE_INTEGER / Math.max(...PAGE_SIZES)) + 1;

export const SORT_ORDERS = ["asc", "desc"] as const;

/** The fields `listInput` declares itself; a filter takes none of their names. */
const LIST_FIELDS: readonly string[] = ["page", "page_size", "sort", "order"];

type Paging = {
  page: z.ZodDefault<z.ZodNumber>;
  page_size: z.ZodDefault<z.ZodLiteral<PageSize>>;
};
type Sorting<Sort extends readonly [string, ...string[]]> = {
  sort: z.ZodOptional<z.ZodEnum<{ [K in Sort[number]]: K }>>;
  order: z.ZodDefault<z.ZodEnum<{ asc: "asc"; desc: "desc" }>>;
};

/** `sort` is a closed set (`API-12`); the handler appends the primary key as the final tiebreaker. */
export function listInput<
  const Sort extends readonly [string, ...string[]],
  const Filters extends z.ZodRawShape = Record<never, never>,
>(options: {
  readonly filters?: Filters;
  readonly sort: Sort;
}): z.ZodObject<Filters & Paging & Sorting<Sort>, z.core.$strict>;
export function listInput<const Filters extends z.ZodRawShape = Record<never, never>>(options?: {
  readonly filters?: Filters;
}): z.ZodObject<Filters & Paging, z.core.$strict>;
export function listInput(
  options: { readonly filters?: z.ZodRawShape; readonly sort?: readonly [string, ...string[]] } = {},
): z.ZodObject<z.ZodRawShape, z.core.$strict> {
  const taken = Object.keys(options.filters ?? {}).filter((name) => LIST_FIELDS.includes(name));
  if (taken.length > 0) {
    throw new Error(
      `listInput: a filter is named ${taken.map((name) => `"${name}"`).join(", ")}, which the list's own paging and sorting take (API-10, API-12).`,
    );
  }
  return z.strictObject({
    ...options.filters,
    page: z.number().int().min(1).max(MAX_PAGE).default(1),
    page_size: z.literal(PAGE_SIZES).default(DEFAULT_PAGE_SIZE),
    ...(options.sort === undefined
      ? {}
      : { sort: z.enum(options.sort).optional(), order: z.enum(SORT_ORDERS).default("asc") }),
  });
}

/** `total_items` counts the caller's visible set, never the table (`AUTHZ-06`). */
export function listOutput<Item extends z.ZodType>(
  item: Item,
): z.ZodObject<
  {
    items: z.ZodArray<Item>;
    page: z.ZodNumber;
    page_size: z.ZodLiteral<PageSize>;
    total_items: z.ZodNumber;
  },
  z.core.$strip
> {
  return z.object({
    items: z.array(item),
    page: z.number().int().min(1),
    page_size: z.literal(PAGE_SIZES),
    total_items: z.number().int().min(0),
  });
}

export function pageWindow(input: { readonly page: number; readonly page_size: number }): {
  readonly limit: number;
  readonly offset: number;
} {
  return { limit: input.page_size, offset: (input.page - 1) * input.page_size };
}

/** A page past the end is `items: []` with the real `total_items`, so the screen can step back. */
export function pageResult<Item>(
  input: { readonly page: number; readonly page_size: PageSize },
  items: readonly Item[],
  total_items: number,
): { items: Item[]; page: number; page_size: PageSize; total_items: number } {
  return { items: [...items], page: input.page, page_size: input.page_size, total_items };
}

/** The match reason of a record carrying a shared key the call asked for. */
export const SHARED_KEY_MATCH = "shared_key";

/** Text the search table can hold: no U+0000, which the database refuses in any text. */
const noNul = (value: string): boolean => !value.includes("\u0000");
const NO_NUL_MESSAGE = "Must not contain the character U+0000.";

/** The longest text one search takes (`SEC-23`). */
export const SEARCH_TEXT_MAX = 500;

/** The most shared keys one search takes (`SEC-23`). */
export const SEARCH_SHARED_KEYS_MAX = 20;

/** The longest shared-key value one search takes: an email address fits (`SEC-23`). */
export const SHARED_KEY_VALUE_MAX = 320;

/**
 * A deep link's grammar: a path inside the app. One leading `/`, then URI
 * path, query and fragment characters; no scheme, no `//`, no `\` and no dot
 * segment, in at most 2048 characters.
 */
export const DEEP_LINK_PATTERN: RegExp =
  /^(?!.*\/\/)(?!.*\/\.{1,2}(?:[/?#]|$))\/[A-Za-z0-9\-._~/?#[\]@!$&'()*+,;=%:]{0,2047}$/;

/** `DEEP_LINK_PATTERN`, and no dot segment, `/` or `\` hidden behind a percent-encoding. */
export function isDeepLink(value: unknown): value is string {
  if (typeof value !== "string" || !DEEP_LINK_PATTERN.test(value)) return false;
  return !/%(?:2e|2f|5c)/i.test(value);
}

/**
 * The shortest fragment, in characters once trimmed, a typing-ahead call
 * matches by. A shorter one matches nothing by its text, so the answer is
 * the records of the shared keys asked for, or an empty page and no
 * statement where there are none: one letter is the start of too many words
 * to mean any record.
 */
export const TYPING_AHEAD_MIN_CHARS = 2;

/**
 * What a search with an embedder bound says of its vector leg. `ran`: the
 * text was embedded and the leg ranked by it. `no_text`: the call carried no
 * text to embed, so the leg had nothing to rank. `embedder_unavailable`: the
 * embedder threw or passed its wait, and the answer is the other legs' alone.
 * `typing_ahead`: the call asked for typing-ahead, which the keyword leg
 * answers alone, so the embedder was not called.
 */
export const VECTOR_LEG_STATES = ["ran", "no_text", "embedder_unavailable", "typing_ahead"] as const;

export type VectorLegState = (typeof VECTOR_LEG_STATES)[number];

type Names = readonly [string, ...string[]];
type EnumOf<N extends Names> = z.ZodEnum<{ [K in N[number]]: K }>;

type SearchText<Types extends Names> = {
  text: z.ZodString;
  typing_ahead: z.ZodOptional<z.ZodBoolean>;
  resource_types: z.ZodOptional<z.ZodArray<EnumOf<Types>>>;
};
type SearchSharedKeys<Kinds extends Names> = {
  shared_keys: z.ZodOptional<
    z.ZodArray<z.ZodObject<{ key_kind: EnumOf<Kinds>; value: z.ZodString }, z.core.$strict>>
  >;
};

/** Search's input over resource types and key kinds known only at run time, as `defineSearch` builds it. */
export type SearchInputSchema = z.ZodObject<SearchText<Names> & SearchSharedKeys<Names> & Paging, z.core.$strict>;

/** Search's output over resource types and match reasons known only at run time. */
export type SearchOutputSchema = ReturnType<typeof searchOutput<Names, Names>>;

/**
 * Search's input (`API-10`, `CAP-20`): the text, the resource types to narrow
 * to and the shared keys whose records come first, each from a closed set,
 * then `page` and `page_size`. A shared key's `value` is as the caller wrote
 * it; the key kind's normaliser reads it. With no key kind the input takes no
 * `shared_keys`.
 *
 * `typing_ahead: true` is the call a client sends while the text is still
 * being typed: the keyword leg answers alone, the last word of the text
 * matching as the start of a word, and a fragment under
 * `TYPING_AHEAD_MIN_CHARS` finds nothing by its text. Scopes, visibility,
 * cards and paging are those of any search. Neither the text nor a shared
 * key's value holds U+0000.
 */
export function searchInput<const Types extends Names, const Kinds extends Names>(options: {
  readonly resource_types: Types;
  readonly key_kinds: Kinds;
}): z.ZodObject<SearchText<Types> & SearchSharedKeys<Kinds> & Paging, z.core.$strict>;
export function searchInput<const Types extends Names>(options: {
  readonly resource_types: Types;
}): z.ZodObject<SearchText<Types> & Paging, z.core.$strict>;
export function searchInput(options: {
  readonly resource_types: Names;
  readonly key_kinds: readonly string[];
}): SearchInputSchema;
export function searchInput(options: {
  readonly resource_types: Names;
  readonly key_kinds?: readonly string[];
}): z.ZodObject<z.ZodRawShape, z.core.$strict> {
  const kinds = options.key_kinds ?? [];
  return z.strictObject({
    text: z.string().max(SEARCH_TEXT_MAX).refine(noNul, NO_NUL_MESSAGE),
    typing_ahead: z.boolean().optional(),
    resource_types: z.array(z.enum(options.resource_types)).max(options.resource_types.length).optional(),
    ...(kinds.length === 0
      ? {}
      : {
          shared_keys: z
            .array(z.strictObject({ key_kind: z.enum(kinds as Names), value: z.string().min(1).max(SHARED_KEY_VALUE_MAX).refine(noNul, NO_NUL_MESSAGE) }))
            .max(SEARCH_SHARED_KEYS_MAX)
            .optional(),
        }),
    page: z.number().int().min(1).max(MAX_PAGE).default(1),
    page_size: z.literal(PAGE_SIZES).default(DEFAULT_PAGE_SIZE),
  });
}

/**
 * Search's output (`API-10`): cards in rank order, and `more` in place of an
 * exact total. Each card names its resource type and row, carries the title,
 * card text and render data its domain rendered, its deep link (a path
 * inside the app, `isDeepLink`), and why it matched: `SHARED_KEY_MATCH` or a reason of a bound ranking leg.
 * A card of a record the app's own users wrote also carries the record's
 * shared keys, normalised, and every card the record's last change.
 * With `vector_leg`, which `defineSearch` sets where an embedder is bound,
 * every response also says whether the vector leg ran (`VECTOR_LEG_STATES`);
 * without it the output carries no such field.
 */
export function searchOutput<const Types extends Names, const Reasons extends Names>(options: {
  readonly resource_types: Types;
  readonly match_reasons: Reasons;
  readonly vector_leg?: boolean;
}): z.ZodObject<
  {
    items: z.ZodArray<
      z.ZodObject<
        {
          resource_type: EnumOf<Types>;
          row_id: z.ZodString;
          title: z.ZodString;
          card_text: z.ZodString;
          render_data: z.ZodRecord<z.ZodString, z.ZodJSONSchema>;
          deep_link: z.ZodString;
          match_reason: EnumOf<Reasons>;
          shared_keys: z.ZodOptional<z.ZodArray<z.ZodObject<{ key_kind: z.ZodString; value: z.ZodString }, z.core.$strip>>>;
          updated_at: z.ZodOptional<z.ZodISODateTime>;
        },
        z.core.$strip
      >
    >;
    page: z.ZodNumber;
    page_size: z.ZodLiteral<PageSize>;
    more: z.ZodBoolean;
    vector_leg: z.ZodOptional<z.ZodEnum<{ [K in VectorLegState]: K }>>;
  },
  z.core.$strip
> {
  return z.object({
    items: z.array(
      z.object({
        resource_type: z.enum(options.resource_types),
        row_id: z.string(),
        title: z.string(),
        card_text: z.string(),
        render_data: z.record(z.string(), z.json()),
        deep_link: z.string().refine(isDeepLink, "a deep link is a path inside the app: one leading /, no scheme, no //, no dot segment, none behind a percent-encoding, at most 2048 characters"),
        match_reason: z.enum(options.match_reasons),
        shared_keys: z.array(z.object({ key_kind: z.string(), value: z.string() })).optional(),
        updated_at: z.iso.datetime().optional(),
      }),
    ),
    page: z.number().int().min(1),
    page_size: z.literal(PAGE_SIZES),
    more: z.boolean(),
    // Required where it is declared at all; the static type reads it as optional for both shapes.
    ...(options.vector_leg === true ? { vector_leg: z.enum(VECTOR_LEG_STATES) } : {}),
  }) as never;
}

/**
 * Whether a list result is the whole set (`MCP-32`), and when it is not, the
 * input the next read adds: `{ page }` for a paged list or search, `{ cursor }`
 * for a continuation list. `undefined` for an output that is not a list.
 */
export type ListCompleteness =
  | { readonly complete: true }
  | { readonly complete: false; readonly next_cursor: { readonly page: number } | { readonly cursor: string } };

export function listCompleteness(output: unknown): ListCompleteness | undefined {
  if (output === null || typeof output !== "object" || Array.isArray(output)) return undefined;
  const list = output as Record<string, unknown>;
  if (!Array.isArray(list["items"])) return undefined;
  const items = list["items"].length;
  const { page, page_size } = list;
  // A continuation list (`continuationOutput`): `next` is the following page's cursor, `null` on the last.
  if ("next" in list) {
    const next = list["next"];
    if (next === null) return { complete: true };
    return typeof next === "string" ? { complete: false, next_cursor: { cursor: next } } : undefined;
  }
  if (typeof page !== "number" || !Number.isInteger(page)) return undefined;
  // A search (`searchOutput`): `more` says a later page holds more.
  if (typeof list["more"] === "boolean") return list["more"] ? { complete: false, next_cursor: { page: page + 1 } } : { complete: true };
  // A paged list (`listOutput`): the set ends where this page reaches `total_items`.
  const total = list["total_items"];
  if (typeof total !== "number" || typeof page_size !== "number") return undefined;
  return (page - 1) * page_size + items >= total ? { complete: true } : { complete: false, next_cursor: { page: page + 1 } };
}

/**
 * Whether an output schema is one of the list shapes `listCompleteness`
 * reads: `items` with a continuation's `next`, a search's `page` and `more`,
 * or a paged list's `page`, `page_size` and `total_items`.
 */
export function isListOutput(schema: z.ZodType): boolean {
  if (!(schema instanceof z.ZodObject)) return false;
  const shape = schema.shape as Record<string, z.ZodType>;
  if (!(shape["items"] instanceof z.ZodArray)) return false;
  if (shape["next"] !== undefined) return true;
  if (shape["page"] === undefined) return false;
  return shape["more"] !== undefined || (shape["page_size"] !== undefined && shape["total_items"] !== undefined);
}
