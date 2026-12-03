/**
 * Prefixed canonical ULIDs: 48-bit millisecond time, then 80 CSPRNG bits.
 * `isUlid` rejects Crockford's excluded letters rather than folding them. No
 * monotonicity: it would hold per process and be false across replicas, and
 * nothing orders by id (the audit chain has its own sequence, `AUD-13`).
 */

import { randomBytes } from "node:crypto";

/** Crockford base32: no `I`, `L`, `O` or `U`, so `1`/`I`/`L` and `0`/`O` cannot be confused. */
const ENCODING = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

const TIME_CHARS = 10;
const RANDOM_CHARS = 16;

/** 2^48 − 1: the largest millisecond timestamp ten base32 characters carry. */
const MAX_TIME = 281_474_976_710_655;

/** The first character carries the top three bits of the 48-bit timestamp. */
const MAX_FIRST_CHAR = "7";

/**
 * `aud_` audit envelope (`AUD-06`), `dsp_` display, `tok_` token id/`jti` (`JWT-03`), `usr_` subject (`IDN-08`), `svc_` service principal,
 * `ibx_` inbox item and `cfc_` confirmation challenge (as-fsy.6), `agt_` cloud agent (its service principal shares the id),
 * `arq_` agent request record and `env_` authority envelope (as-fsy.4), `mdt_` mandate and `mch_` its signing challenge (as-8wp.3), `inv_` access invite.
 */
export const ID_PREFIXES = ["usr", "svc", "tok", "aud", "dsp", "ibx", "cfc", "agt", "arq", "env", "mdt", "mch", "inv"] as const;

export type IdPrefix = (typeof ID_PREFIXES)[number];

export class InvalidUlidError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidUlidError";
  }
}

/** `now` is injectable so tests can pin a timestamp. */
export function ulid(now: number = Date.now()): string {
  if (!Number.isInteger(now) || now < 0) {
    throw new InvalidUlidError(`timestamp must be a non-negative integer: ${now}`);
  }
  if (now > MAX_TIME) {
      // Reachable only from a wrong unit (seconds, microseconds).
    throw new InvalidUlidError(`timestamp out of the 48-bit millisecond range: ${now}`);
  }

  let remaining = BigInt(now);
  const chars: string[] = new Array<string>(TIME_CHARS);
  for (let i = TIME_CHARS - 1; i >= 0; i -= 1) {
    chars[i] = ENCODING[Number(remaining % 32n)]!;
    remaining /= 32n;
  }

  // Low five bits first, so this half is little-endian; nothing reads its byte order.
  let bits = BigInt(`0x${randomBytes(10).toString("hex")}`);
  for (let i = 0; i < RANDOM_CHARS; i += 1) {
    chars.push(ENCODING[Number(bits & 31n)]!);
    bits >>= 5n;
  }

  return chars.join("");
}

/** A prefixed id: `usr_01JD…`, `svc_01JD…`, `tok_01JD…`, `aud_01JD…`, `dsp_01JD…`. */
export function prefixedId(prefix: IdPrefix, now: number = Date.now()): string {
  if (!ID_PREFIXES.includes(prefix)) {
    throw new InvalidUlidError(`unknown id prefix: ${prefix}`);
  }
  return `${prefix}_${ulid(now)}`;
}

/**
 * True for a canonical ULID and nothing else: 26 characters, all Crockford
 * base32, first character at most `7`.
 */
export function isUlid(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== TIME_CHARS + RANDOM_CHARS) return false;
  if (value[0]! > MAX_FIRST_CHAR) return false;
  for (const char of value) {
    if (!ENCODING.includes(char)) return false;
  }
  return true;
}

/** True for `<prefix>_<canonical ulid>`. The check an id column is validated against. */
export function isPrefixedId(value: unknown, prefix: IdPrefix): value is string {
  if (typeof value !== "string") return false;
  const head = `${prefix}_`;
  if (!value.startsWith(head)) return false;
  return isUlid(value.slice(head.length));
}

/** The 48-bit millisecond timestamp an id carries. The only field it holds. */
export function ulidTime(value: string): number {
  if (!isUlid(value)) throw new InvalidUlidError(`not a ULID: ${value}`);
  let time = 0n;
  for (const char of value.slice(0, TIME_CHARS)) {
    time = time * 32n + BigInt(ENCODING.indexOf(char));
  }
  return Number(time);
}

/** A job run's own id (`run_<ULID>`), the `run_id` its log lines carry (`OBS-03`). */
export function newRunId(): string {
  return `run_${ulid()}`;
}
