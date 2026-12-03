// SECURITY: a cursor carries a position across requests; a change here can let a caller forge or replay one, `contracts/security.md` "Security-sensitive paths".
/**
 * `API-10`'s continuation form: a list that can give neither a page number
 * nor an exact total pages by an opaque, server-issued cursor. Only for a
 * declared reason from the closed set: an append-only table, where offset
 * pages shift under concurrent appends, or a vendor that pages by its own
 * continuation token. `page-pagination` refuses a cursor on any other list.
 *
 * The cursor is base64url JSON of a version, its issued-at time, a
 * fingerprint of the query it continues (filter, sort, owner) and the
 * position, signed with HMAC-SHA256 under a key the app supplies. It is
 * verified in constant time before it is parsed, and a cursor that fails
 * verification, has expired or belongs to another query is a 400, never a
 * 500. A cursor never grants: authorization runs on every page, and the
 * position is where to read from, not what may be read.
 */

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { canonicalize } from "./canonical.js";
import { BadRequest } from "./errors.js";
import { DEFAULT_PAGE_SIZE, PAGE_SIZES } from "./pagination.js";
import type { PageSize } from "./pagination.js";

/** The closed set of reasons a list pages by cursor (`API-10`). */
export const CONTINUATION_REASONS = ["append_only", "vendor_cursor"] as const;
export type ContinuationReason = (typeof CONTINUATION_REASONS)[number];

/** The descriptor's `continuation` field (`API-10`). */
export interface Continuation {
  readonly reason: ContinuationReason;
}

/** The longest cursor issued or accepted, in characters. */
export const CURSOR_MAX_LENGTH = 2048;

/** How long a cursor is honoured after it was issued, where the app names no other. */
export const DEFAULT_CURSOR_MAX_AGE_SECONDS = 60 * 60;

/** The shortest key, in bytes: HMAC-SHA256's own output length. */
export const CURSOR_KEY_MIN_BYTES = 32;

const CURSOR_VERSION = 1;
/** Seconds a cursor's issued-at may sit ahead of this clock: another instance's skew. */
const ISSUED_AT_SKEW_SECONDS = 60;
/** Bound into the MAC, so a key the app also uses elsewhere signs nothing that reads as a cursor. */
const MAC_CONTEXT = "actionspace.cursor.v1.";
const CURSOR_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const REFUSED = "The cursor is not one this list issued for this query, or it has expired. Request the first page again.";

/** The fields `continuationInput` declares itself; a filter takes none of their names. */
const CONTINUATION_FIELDS: readonly string[] = ["cursor", "page_size"];

type Continued = {
  cursor: z.ZodOptional<z.ZodString>;
  page_size: z.ZodDefault<z.ZodLiteral<PageSize>>;
};

/** A continuation list's input: its filters, then `cursor` (absent on the first page) and `page_size`. */
export function continuationInput<const Filters extends z.ZodRawShape = Record<never, never>>(options: {
  readonly filters?: Filters;
} = {}): z.ZodObject<Filters & Continued, z.core.$strict> {
  const taken = Object.keys(options.filters ?? {}).filter((name) => CONTINUATION_FIELDS.includes(name));
  if (taken.length > 0) {
    throw new Error(
      `continuationInput: a filter is named ${taken.map((name) => `"${name}"`).join(", ")}, which the list's own paging takes (API-10).`,
    );
  }
  return z.strictObject({
    ...options.filters,
    cursor: z.string().min(1).max(CURSOR_MAX_LENGTH).optional(),
    page_size: z.literal(PAGE_SIZES).default(DEFAULT_PAGE_SIZE),
  }) as never;
}

/** A continuation list's output: `next` is the cursor for the following page, `null` on the last. */
export function continuationOutput<Item extends z.ZodType>(
  item: Item,
): z.ZodObject<
  { items: z.ZodArray<Item>; page_size: z.ZodLiteral<PageSize>; next: z.ZodNullable<z.ZodString> },
  z.core.$strip
> {
  return z.object({
    items: z.array(item),
    page_size: z.literal(PAGE_SIZES),
    next: z.string().min(1).max(CURSOR_MAX_LENGTH).nullable(),
  });
}

/** The app's cursor key: at least `CURSOR_KEY_MIN_BYTES`, from its secret store, never a literal. */
export type CursorKey = string | Uint8Array;

interface CursorOptions {
  readonly key: CursorKey;
  /** What the list was asked: its filters, sort and the owner it reads for. A cursor continues only the query it was issued for. */
  readonly query: unknown;
  /** Seconds since the epoch; the clock's own where absent. */
  readonly now?: number;
}

function keyBytes(key: CursorKey): Buffer {
  const bytes = typeof key === "string" ? Buffer.from(key, "utf8") : Buffer.from(key);
  if (bytes.length < CURSOR_KEY_MIN_BYTES) {
    throw new Error(`The cursor key is ${bytes.length} bytes; it is at least ${CURSOR_KEY_MIN_BYTES} (API-10).`);
  }
  return bytes;
}

function mac(key: Buffer, payload: string): Buffer {
  return createHmac("sha256", key).update(MAC_CONTEXT).update(payload).digest();
}

function fingerprint(query: unknown): string {
  return createHash("sha256").update(canonicalize(query)).digest("base64url");
}

function nowSeconds(now: number | undefined): number {
  return now ?? Math.floor(Date.now() / 1000);
}

/** The `next` cursor for `position`: where the following page starts, as JSON. */
export function encodeCursor(options: CursorOptions & { readonly position: unknown }): string {
  const key = keyBytes(options.key);
  const body = { v: CURSOR_VERSION, iat: nowSeconds(options.now), q: fingerprint(options.query), p: options.position };
  const payload = Buffer.from(JSON.stringify(body), "utf8").toString("base64url");
  const cursor = `${payload}.${mac(key, payload).toString("base64url")}`;
  if (cursor.length > CURSOR_MAX_LENGTH) {
    throw new Error(`The cursor is ${cursor.length} characters; a position fits in ${CURSOR_MAX_LENGTH} (API-10).`);
  }
  return cursor;
}

const CursorBody = z.strictObject({
  v: z.literal(CURSOR_VERSION),
  iat: z.number().int().nonnegative(),
  q: z.string(),
  p: z.unknown(),
});

/**
 * The position `cursor` carries, read by `position`. Throws `BadRequest` (400)
 * for a cursor this key did not sign, one past `maxAgeSeconds` or issued
 * ahead of the clock, one issued for another query, and one whose position
 * `position` refuses; each with the same detail, which names no reason.
 */
export function decodeCursor<Position extends z.ZodType>(
  cursor: string,
  options: CursorOptions & { readonly position: Position; readonly maxAgeSeconds?: number },
): z.infer<Position> {
  const key = keyBytes(options.key);
  if (cursor.length > CURSOR_MAX_LENGTH || !CURSOR_SHAPE.test(cursor)) throw new BadRequest(REFUSED);
  const [payload = "", signature = ""] = cursor.split(".");
  const given = Buffer.from(signature, "base64url");
  const expected = mac(key, payload);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new BadRequest(REFUSED);

  // Signed by this key, so the payload is one `encodeCursor` wrote; read defensively all the same.
  let parsed: unknown;
  try {
    // eslint-disable-next-line actionspace/no-unverified-jwt -- a cursor, not a token: its MAC was verified above, in constant time
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    throw new BadRequest(REFUSED);
  }
  const body = CursorBody.safeParse(parsed);
  if (!body.success) throw new BadRequest(REFUSED);
  const now = nowSeconds(options.now);
  const maxAge = options.maxAgeSeconds ?? DEFAULT_CURSOR_MAX_AGE_SECONDS;
  if (body.data.iat > now + ISSUED_AT_SKEW_SECONDS || now - body.data.iat > maxAge) throw new BadRequest(REFUSED);
  const asked = Buffer.from(fingerprint(options.query));
  const issued = Buffer.from(body.data.q);
  if (asked.length !== issued.length || !timingSafeEqual(asked, issued)) throw new BadRequest(REFUSED);
  const position = options.position.safeParse(body.data.p);
  if (!position.success) throw new BadRequest(REFUSED);
  return position.data;
}
