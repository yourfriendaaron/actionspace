/**
 * The one canonical serializer, shared by dedup (`API-13`, lenient: unsupported
 * values become `null`) and audit digests (`AUD-16`, strict: refused); both
 * agree on every value both support. A repeated reference is refused in both
 * modes. The walk does not catch, so a caller over an untrusted graph wraps it
 * to keep an accessor's message out of logs.
 */

import { InternalError } from "./errors.js";

/** Names no value. */
const UNSUPPORTED = "canonicalize: unsupported value";

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Keys sort by UTF-16 code unit; lenient mode drops `undefined` properties.
 * Strict refuses `undefined` (property values included), functions, symbols,
 * non-finite numbers and any object other than a `Date`, an array or a plain
 * object. Changing the lenient output changes every stored dedup hash.
 */
function walk(value: unknown, seen: WeakSet<object>, strict: boolean): string {
  if (value === null) return "null";
  if (value === undefined) {
    if (strict) throw new Error(UNSUPPORTED);
    return "null";
  }
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      if (strict) throw new Error(UNSUPPORTED);
      return "null";
    }
    return JSON.stringify(value);
  }
  if (typeof value === "bigint") return JSON.stringify(value.toString());
  if (typeof value !== "object") {
    if (strict) throw new Error(UNSUPPORTED);
    return "null";
  }
  if (seen.has(value)) {
    throw new InternalError(
      "The value being canonicalized (for a dedup hash or an audit digest) referred to a repeated or cyclic reference.",
    );
  }
  seen.add(value);
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) {
    return `[${value.map((item) => walk(item, seen, strict)).join(",")}]`;
  }
  if (strict && !isPlainObject(value)) throw new Error(UNSUPPORTED);
  const entries = Object.entries(value)
    .filter(([, v]) => v !== undefined || strict)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, v]) => `${JSON.stringify(key)}:${walk(v, seen, strict)}`);
  return `{${entries.join(",")}}`;
}

export function canonicalize(value: unknown, options?: { strict?: boolean }): string {
  return walk(value, new WeakSet(), options?.strict === true);
}

/** Web Crypto, so no Node runtime is assumed (`ARCH-21`). */
export async function sha256Hex(text: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (subtle === undefined) {
    throw new InternalError("This runtime exposes no Web Crypto digest.");
  }
  const digest = await subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
