// SECURITY: the audit envelope; a dropped field breaks the record, `contracts/security.md` "Security-sensitive paths".
/**
 * The audit envelope and its write port (`contracts/audit.md`); only the
 * pipeline emits (`CAP-09`). No `seq`, `prev_hash` or `hash`: the kernel assigns them (`AUD-13`).
 */

import { z } from "zod";
import type { DeniedReason } from "./errors.js";
import { DENIED_REASONS, Indeterminate, codeFor } from "./errors.js";
import type { PrincipalType } from "./context.js";
import type { Surface } from "./descriptor.js";
import type { AuditExtraValue } from "./invocation-context.js";
import { SURFACES } from "./invocation-context.js";
import { canonicalize, sha256Hex } from "./canonical.js";

/** `AUD-06`, `AUD-17`. `indeterminate` is an outcome nobody observed, not an error. */
export type AuditResult = "success" | "denied" | "error" | "indeterminate";

export interface AuditPrincipal {
  /** An `operator:` identity on a tokenless bootstrap (`AUD-06d`). */
  sub: string;
  type: PrincipalType;
  /** Never synthesized (`AUD-06a`); `null` only before authentication (`AUD-06d`). */
  jti: string | null;
}

/** Digests, never content (`AUD-16`). */
export interface AuditStateDigest {
  fields: Record<string, string>;
  /** `DATA-08`'s `updated_at`, or a counter. */
  version?: string;
}

export interface AuditStateDigestInput {
  record: object;
  fields: readonly string[];
  version?: string;
}

/**
 * `AUD-16`. A refusal names a field, never a value, since the message can reach
 * a log; reads are guarded because a getter or Proxy can throw the value.
 */
export async function auditStateDigest(input: AuditStateDigestInput): Promise<AuditStateDigest> {
  const candidate: unknown = input;
  if (candidate === null || typeof candidate !== "object") {
    throw new TypeError("auditStateDigest: input must be an object.");
  }
  let record: unknown;
  let fields: unknown;
  let version: unknown;
  try {
    record = input.record;
    fields = input.fields;
    version = input.version;
  } catch {
    throw new TypeError("auditStateDigest: input could not be read.");
  }

  if (record === null || typeof record !== "object" || Array.isArray(record)) {
    throw new TypeError("auditStateDigest: record must be a non-null, non-array object.");
  }
  if (!Array.isArray(fields)) {
    throw new TypeError("auditStateDigest: fields must be an array of field names.");
  }
  let fieldList: unknown[];
  try {
    fieldList = Array.from(fields as readonly unknown[]);
  } catch {
    throw new TypeError("auditStateDigest: fields could not be read.");
  }
  if (fieldList.length === 0) {
    throw new TypeError("auditStateDigest: fields must name at least one field.");
  }
  const named = new Set<string>();
  for (const field of fieldList) {
    if (typeof field !== "string") {
      throw new TypeError("auditStateDigest: every field name must be a string.");
    }
    if (field === "") {
      throw new TypeError("auditStateDigest: every field name must be non-empty.");
    }
    if (named.has(field)) {
      throw new TypeError(`auditStateDigest: field "${field}" is named more than once.`);
    }
    named.add(field);
  }
  if (version !== undefined && (typeof version !== "string" || version === "")) {
    throw new TypeError("auditStateDigest: version must be a non-empty string.");
  }

  // So a field named `__proto__` is an own key, not a setter.
  const digests: Record<string, string> = Object.create(null) as Record<string, string>;
  const source = record as Record<string, unknown>;
  for (const field of fieldList as string[]) {
    let owns: boolean;
    try {
      owns = Object.prototype.hasOwnProperty.call(source, field);
    } catch {
      throw new TypeError(
        `auditStateDigest: field "${field}" could not be read from the record.`,
      );
    }
    if (!owns) {
      throw new TypeError(
        `auditStateDigest: field "${field}" is not an own property of the record.`,
      );
    }
    let value: unknown;
    try {
      value = source[field];
    } catch {
      throw new TypeError(
        `auditStateDigest: field "${field}" has a value that cannot be digested.`,
      );
    }
    if (value === undefined) {
      throw new TypeError(`auditStateDigest: field "${field}" has no value to digest.`);
    }
    let canonical: string;
    try {
      canonical = canonicalize(value, { strict: true });
    } catch {
      throw new TypeError(
        `auditStateDigest: field "${field}" has a value that cannot be digested.`,
      );
    }
    digests[field] = await sha256Hex(canonical);
  }

  return version === undefined ? { fields: digests } : { fields: digests, version };
}

/** `AUD-08`. */
export interface AuditExternalRef {
  provider: string;
  /** A retry re-sends it (`ERR-12`). */
  idempotency_key: string;
}

export interface AuditEnvelope {
  id: string;
  /** RFC 3339 UTC. */
  ts: string;
  app: string;
  /** `<revision>.<lock>.<registry>` (`AUD-06c`). */
  build_stamp: string;
  /** The prefix is the domain, not `app` (`CAP-09`). */
  action: string;
  result: AuditResult;
  /** Set by the adapter, never a handler; separates an agent from its user (`AUD-06b`). */
  surface: Surface;
  /** ACTING. */
  principal: AuditPrincipal;
  /** EFFECTIVE. */
  acting_for: { sub: string; type: PrincipalType };
  resource: { type: string; id?: string };
  request: {
    id: string;
    correlation_id: string;
    ip?: string;
    user_agent?: string;
  };
  /** On `denied` (`AUD-08`). */
  denied_reason?: DeniedReason;
  /** On `error` or `indeterminate` (`AUD-08`). */
  error_code?: string;
  /** On `indeterminate` (`AUD-08`). */
  external?: AuditExternalRef;
  before?: AuditStateDigest;
  after?: AuditStateDigest;
  reason?: string;
  /** `<domain>.<key>` to a scalar, set by the handler through `ctx.auditExtra` (`AUD-06e`). */
  extra?: Record<string, unknown>;
}

/**
 * `AUD-06`'s bounds on the caller-copied request metadata, in UTF-16 code
 * units: the longest IP literal (an IPv6 address with an IPv4 tail) and a
 * user agent's useful length. The kernel refuses a longer value, so the
 * invocation record fits it before a row carries it (`boundAuditRequestMeta`).
 */
export const AUDIT_REQUEST_IP_MAX = 45;

/** An IP literal's characters, IPv4 or IPv6 with an IPv4 tail, within `AUDIT_REQUEST_IP_MAX`. */
const IP_LITERAL = new RegExp(`^[0-9A-Fa-f:.]{1,${AUDIT_REQUEST_IP_MAX}}$`);

/** `<domain>.<verb_noun>` (`CAP-09`): a capability's audit action, here and in the registry. */
export const AUDIT_ACTION_PATTERN = /^[a-z][a-z0-9-]*\.[a-z][a-z0-9_]*$/;
export const AUDIT_REQUEST_USER_AGENT_MAX = 256;

/**
 * `AUD-06`'s bound on `resource.id`, in UTF-16 code units. The id is read from
 * raw input before validation (`CAP-26`), so a denial row would otherwise copy
 * whatever length the caller sent.
 */
export const AUDIT_RESOURCE_ID_MAX = 256;

/**
 * The provenance marker on a `resource.id` recorded as a digest (`AUD-06`):
 * the id was over `AUDIT_RESOURCE_ID_MAX`, and what follows is the SHA-256 of
 * the whole id as the caller sent it, so two long ids never collapse into one
 * shared prefix and a holder of the id can match its row.
 */
export const AUDIT_RESOURCE_ID_DIGEST_PREFIX = "hashed:sha256:";

/** Cut to `max` UTF-16 units without leaving half a surrogate pair. */
function cutToUnits(value: string, max: number): string {
  if (value.length <= max) return value;
  const cut = value.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/**
 * `AUD-09`'s "obviously leaky content": the closed set of shapes no string in
 * an audit envelope may match. The kernel's write validator refuses an envelope
 * that carries one and the surface fits caller-copied values against the same
 * set (`fitAuditText`), so the two cannot disagree.
 *
 * - `jwt`: three base64url segments, the first two opening `eyJ`.
 * - `authorization_credential`: `Bearer` or `Basic` followed by a credential of
 *   20 or more characters holding a digit.
 * - `pem_private_key`: a PEM private-key header line.
 * - `url_password`: a URL whose authority carries `user:password@`.
 */
export const AUDIT_SECRET_SHAPES = {
  jwt: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/,
  authorization_credential:
    /\b(?:Bearer\s+(?=[A-Za-z0-9._~+/-]*\d)[A-Za-z0-9._~+/-]{20,}|Basic\s+(?=[A-Za-z0-9+/]*\d)[A-Za-z0-9+/]{20,})/i,
  pem_private_key: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/,
  url_password: /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^\s/?#@:]*:[^\s/?#@]+@/i,
} as const satisfies Readonly<Record<string, RegExp>>;

export type AuditSecretShape = keyof typeof AUDIT_SECRET_SHAPES;

/** The name of the first secret shape `text` matches, if any (`AUD-09`). */
export function secretShapeIn(text: string): AuditSecretShape | undefined {
  for (const name of Object.keys(AUDIT_SECRET_SHAPES) as AuditSecretShape[]) {
    if (AUDIT_SECRET_SHAPES[name].test(text)) return name;
  }
  return undefined;
}

/** What stands in for a code point PostgreSQL `jsonb` refuses however escaped. */
const UNREPRESENTABLE_REPLACEMENT = "�";

/**
 * `text` with each lone UTF-16 surrogate (`22P02`) and `U+0000` (`22P05`)
 * replaced, the two code points the kernel's `jsonb` log cannot store, so a
 * caller-copied value never costs the row (`AUD-10`).
 */
export function wellFormedAuditText(text: string): string {
  let out = "";
  // `for...of` yields whole code points, so a lone surrogate arrives alone.
  for (const point of text) {
    const code = point.charCodeAt(0);
    const unrepresentable = code === 0 || (point.length === 1 && code >= 0xd800 && code <= 0xdfff);
    out += unrepresentable ? UNREPRESENTABLE_REPLACEMENT : point;
  }
  return out;
}

/**
 * A caller-copied audit value, fitted so the log can hold it: one shaped like
 * a secret is recorded as `redacted:<shape>`, never as a hash, which a
 * low-entropy secret's would give away (`AUD-09`). Any other value is returned
 * as it came, apart from the code points `wellFormedAuditText` replaces. The
 * shape is judged on the text as it came, so a replacement cannot hide one.
 */
export function fitAuditText(text: string): string {
  const shape = secretShapeIn(text);
  return shape === undefined ? wellFormedAuditText(text) : `redacted:${shape}`;
}

/**
 * A caller-copied `resource.id`, fitted so the kernel never refuses the row
 * for it (`AUD-10`): a secret-shaped one is recorded as its shape, judged
 * whole (`AUD-09`), and one over `AUD-06`'s bound as
 * `hashed:sha256:<hex>` of the whole id, never cut.
 */
export function fitAuditResourceId(id: string): string {
  const fitted = fitAuditText(id);
  return fitted.length <= AUDIT_RESOURCE_ID_MAX ? fitted : `${AUDIT_RESOURCE_ID_DIGEST_PREFIX}${sha256HexSync(id)}`;
}

/**
 * SHA-256 of `text`'s UTF-8 bytes (FIPS 180-4), synchronous because the row
 * is built synchronously; `sha256Hex` is the Web Crypto one.
 */
function sha256HexSync(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const bitLength = bytes.length * 8;
  const padded = new Uint8Array(Math.ceil((bytes.length + 9) / 64) * 64);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bitLength / 0x1_0000_0000));
  view.setUint32(padded.length - 4, bitLength >>> 0);
  const h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n));
  for (let block = 0; block < padded.length; block += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(block + i * 4);
    for (let i = 16; i < 64; i += 1) {
      const a = w[i - 15] ?? 0;
      const b = w[i - 2] ?? 0;
      const s0 = rotr(a, 7) ^ rotr(a, 18) ^ (a >>> 3);
      const s1 = rotr(b, 17) ^ rotr(b, 19) ^ (b >>> 10);
      w[i] = ((w[i - 16] ?? 0) + s0 + (w[i - 7] ?? 0) + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h as [number, number, number, number, number, number, number, number];
    for (let i = 0; i < 64; i += 1) {
      const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + (SHA256_K[i] ?? 0) + (w[i] ?? 0)) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    const next = [a, b, c, d, e, f, g, hh];
    for (let i = 0; i < 8; i += 1) h[i] = ((h[i] ?? 0) + (next[i] ?? 0)) >>> 0;
  }
  return h.map((word) => word.toString(16).padStart(8, "0")).join("");
}

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
];

/**
 * Fits caller-copied request metadata so a header cannot stage an envelope
 * the kernel refuses for good (`AUD-10`): a secret-shaped user agent is
 * recorded as `redacted:<shape>` (`AUD-09`), judged whole so a cut cannot hide
 * one, and any other is cut at `AUD-06`'s bound; an address that is not an IP
 * literal's characters, or is longer than any IP literal, is not an address
 * and is left out rather than recorded, since a forwarded header is the
 * caller's text. Every other field is untouched.
 */
export function boundAuditRequestMeta<T extends { ip?: string; user_agent?: string }>(meta: T): T {
  const out = { ...meta };
  if (out.ip !== undefined && !IP_LITERAL.test(out.ip)) delete out.ip;
  if (out.user_agent !== undefined) {
    out.user_agent = cutToUnits(fitAuditText(out.user_agent), AUDIT_REQUEST_USER_AGENT_MAX);
  }
  return out;
}

/**
 * `AUD-06e`'s bounds on `extra`: how many keys one row carries, the length of
 * a key after its domain, and the length of a string value.
 */
export const AUDIT_EXTRA_MAX_KEYS = 16;
export const AUDIT_EXTRA_KEY_MAX = 64;
export const AUDIT_EXTRA_VALUE_MAX = 128;

/** The part of an `extra` key after `<domain>.`. */
const AUDIT_EXTRA_KEY_PATTERN = /^[a-z][a-z0-9_]*$/;

/**
 * The text `AUD-06e` lets a handler put on a row: an identifier or a code. No
 * whitespace, quote, `@` or control character, so it holds no sentence,
 * address or second field, and no serialized row matches a secret shape
 * across two values.
 */
const AUDIT_IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;

/** A handler never writes the form the pipeline records a secret-shaped value in (`AUD-09`). */
const REDACTED_PREFIX = "redacted:";

function isAuditIdentifier(text: string, max: number): boolean {
  return text.length <= max && AUDIT_IDENTIFIER_PATTERN.test(text) && !text.startsWith(REDACTED_PREFIX);
}

/**
 * The three `extra` keys the pipeline adds to a cloud agent's rows once it is
 * admitted (`AUD-06f`): bare, outside every handler's domain prefix.
 */
export const AGENT_AUDIT_EXTRA_KEYS: readonly string[] = ["authority_mode", "envelope_id", "authority_id"];

/** An `extra` key as `fitAuditExtra` writes it: `<domain>.<key>`, or one of `AUD-06f`'s three. */
function isIngestExtraKey(key: string): boolean {
  if (AGENT_AUDIT_EXTRA_KEYS.includes(key)) return true;
  const dot = key.indexOf(".");
  const own = key.slice(dot + 1);
  return dot > 0 && own.length <= AUDIT_EXTRA_KEY_MAX && AUDIT_EXTRA_KEY_PATTERN.test(own);
}

/**
 * An `extra` string as `fitAuditExtra` writes it: an identifier, or the
 * redacted form of a secret shape. A raw secret shape is refused here, since
 * the row builder never writes one (`AUD-09`).
 */
function isIngestExtraValue(value: string): boolean {
  if (value.startsWith(REDACTED_PREFIX)) return Object.hasOwn(AUDIT_SECRET_SHAPES, value.slice(REDACTED_PREFIX.length));
  return secretShapeIn(value) === undefined && isAuditIdentifier(value, AUDIT_EXTRA_VALUE_MAX);
}

export type AuditExtraRefusal =
  | "key_not_namespaced"
  | "value_not_scalar"
  | "value_too_long"
  | "value_not_identifier";

/**
 * One `extra` entry, fitted for the row or refused (`AUD-06e`). The key is
 * `<domain>.<key>` under the capability's own domain (`CAP-27`), so no domain
 * writes another's key or an unqualified one. The value is a finite number, a
 * boolean, `null`, or a string that is an identifier; one shaped like a
 * secret is recorded as `redacted:<shape>`, judged before anything else
 * (`AUD-09`).
 */
export function fitAuditExtra(
  domain: string,
  key: unknown,
  value: unknown,
): { value: AuditExtraValue } | { refused: AuditExtraRefusal } {
  const prefix = `${domain}.`;
  if (typeof key !== "string" || !key.startsWith(prefix)) return { refused: "key_not_namespaced" };
  const own = key.slice(prefix.length);
  if (own.length > AUDIT_EXTRA_KEY_MAX || !AUDIT_EXTRA_KEY_PATTERN.test(own)) {
    return { refused: "key_not_namespaced" };
  }
  if (value === null || typeof value === "boolean") return { value };
  if (typeof value === "number") {
    return Number.isFinite(value) ? { value } : { refused: "value_not_scalar" };
  }
  if (typeof value !== "string") return { refused: "value_not_scalar" };
  const shape = secretShapeIn(value);
  if (shape !== undefined) return { value: `${REDACTED_PREFIX}${shape}` };
  if (value.length > AUDIT_EXTRA_VALUE_MAX) return { refused: "value_too_long" };
  if (!isAuditIdentifier(value, AUDIT_EXTRA_VALUE_MAX)) return { refused: "value_not_identifier" };
  return { value };
}

/** The kernel's caps on `external` (`AUD-09`), in UTF-16 code units. */
export const AUDIT_EXTERNAL_PROVIDER_MAX = 128;
export const AUDIT_EXTERNAL_IDEMPOTENCY_KEY_MAX = 256;

/** A provider is a name the app gave an integration, never text it received. */
const AUDIT_PROVIDER_PATTERN = /^[a-z][a-z0-9_.-]*$/;

/** One part of `external`: a secret-shaped one as its shape, judged whole, then cut to the cap. */
function boundExternalPart(part: unknown, max: number): string {
  return cutToUnits(fitAuditText(typeof part === "string" ? part : String(part)), max);
}

/**
 * `AUD-08`'s `external` in the form the kernel accepts, whoever supplied it:
 * a thrown `Indeterminate` cannot be refused, so its parts are fitted and cut
 * here (`AUD-09`). One `fitAuditExternal` passed comes back unchanged.
 */
export function boundAuditExternal(external: AuditExternalRef): AuditExternalRef {
  return {
    provider: boundExternalPart(external.provider, AUDIT_EXTERNAL_PROVIDER_MAX),
    idempotency_key: boundExternalPart(external.idempotency_key, AUDIT_EXTERNAL_IDEMPOTENCY_KEY_MAX),
  };
}

/** `API-13`'s key grammar: 1 to 255 printable ASCII characters, no whitespace. */
export const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7e]{1,255}$/;

/**
 * `AUD-08`'s `external` from what a handler passed `ctx.markIndeterminate`, or
 * `undefined` for one the row cannot carry. The provider is a lower-case
 * name. The key is recorded as sent, since reconciliation matches on it: any
 * key `API-13` takes, the caller's own included (`DATA-14`), and never one
 * opening `redacted:`. A secret-shaped key is recorded as `redacted:<shape>`
 * (`AUD-09`). Reads are guarded: a getter can throw.
 */
export function fitAuditExternal(external: unknown): AuditExternalRef | undefined {
  if (external === null || typeof external !== "object") return undefined;
  let provider: unknown;
  let key: unknown;
  try {
    provider = (external as { provider?: unknown }).provider;
    key = (external as { idempotency_key?: unknown }).idempotency_key;
  } catch {
    return undefined;
  }
  if (typeof provider !== "string" || typeof key !== "string") return undefined;
  if (provider.length > AUDIT_EXTERNAL_PROVIDER_MAX || !AUDIT_PROVIDER_PATTERN.test(provider)) {
    return undefined;
  }
  const shape = secretShapeIn(key);
  if (shape !== undefined) return { provider, idempotency_key: `${REDACTED_PREFIX}${shape}` };
  if (!IDEMPOTENCY_KEY_PATTERN.test(key) || key.startsWith(REDACTED_PREFIX)) return undefined;
  return { provider, idempotency_key: key };
}

/**
 * A key that is harmless alone can complete a secret shape with text earlier
 * in the row (a URL in a user agent, then an `@` in the key), and a validator
 * that judges the serialized row refuses it for good (`AUD-10`). Such a key
 * is recorded as `redacted:<shape>` (`AUD-09`); a row that matches a shape
 * without its `external` is returned as it came.
 */
export function fitExternalInRow<T extends { external?: AuditExternalRef }>(row: T): T {
  if (row.external === undefined) return row;
  const shape = secretShapeIn(JSON.stringify(row));
  if (shape === undefined) return row;
  const { external, ...rest } = row;
  if (secretShapeIn(JSON.stringify(rest)) !== undefined) return row;
  return { ...row, external: { provider: external.provider, idempotency_key: `${REDACTED_PREFIX}${shape}` } };
}

/**
 * The mark an idempotency store kept (`API-13`), for the replay's row. It was
 * fitted when it was made, so it is read by shape alone: a key recorded as
 * `redacted:<shape>` is one the store rightly holds.
 */
export function storedAuditExternal(stored: unknown): AuditExternalRef | undefined {
  if (stored === null || typeof stored !== "object") return undefined;
  const { provider, idempotency_key: key } = stored as { provider?: unknown; idempotency_key?: unknown };
  if (typeof provider !== "string" || provider === "") return undefined;
  if (typeof key !== "string" || key === "") return undefined;
  return boundAuditExternal({ provider, idempotency_key: key });
}

/**
 * `AUD-01a`: an app takes `createKernelAuditEmitter` and wires it in its
 * composition root; it implements this nowhere else. Must reject on failure:
 * the drain and no-outbox path fail closed on it (`AUD-10`).
 */
export interface AuditEmitter {
  emit(envelope: AuditEnvelope): Promise<void>;
}

/** Here, where the stack trace names the caller (`AUD-13`). */
export function assertNoKernelFields(envelope: AuditEnvelope): void {
  for (const field of ["seq", "prev_hash", "hash"]) {
    if (field in envelope) {
      throw new Error(
        `Audit envelope carries "${field}", which only the kernel assigns ` +
          `(AUD-13).`,
      );
    }
  }
}

export interface IndeterminateOutcome {
  result: "indeterminate";
  error_code: "indeterminate";
  external: AuditExternalRef;
}

/**
 * `AUD-08`'s indeterminate row, the one shape for a call that threw
 * `Indeterminate` and for a handler that returned after `ctx.markIndeterminate`.
 */
export function indeterminateOutcome(external: AuditExternalRef): IndeterminateOutcome {
  return { result: "indeterminate", error_code: "indeterminate", external: boundAuditExternal(external) };
}

/** `AUD-17`. */
export function auditOutcomeFor(
  err: unknown,
): IndeterminateOutcome | { result: "error"; error_code: string; external?: undefined } {
  if (err instanceof Indeterminate) return indeterminateOutcome(err);
  return { result: "error", error_code: codeFor(err) };
}

/** `AUD-06c`: revision, then 12 hex of SHA-256 over the lockfile and the registry snapshot (`CAP-14`). */
export const BUILD_STAMP_PATTERN = /^[0-9a-f]{7,64}\.[0-9a-f]{12}\.[0-9a-f]{12}$/;

export interface BuildStampParts {
  revision: string;
  lock: string;
  registry: string;
}

export function parseBuildStamp(value: string): BuildStampParts | undefined {
  if (!BUILD_STAMP_PATTERN.test(value)) return undefined;
  const [revision, lock, registry] = value.split(".");
  if (revision === undefined || lock === undefined || registry === undefined) return undefined;
  return { revision, lock, registry };
}

/**
 * `AUD-06c`'s stamp, computed rather than written by hand: the commit, then
 * the first 12 hex of SHA-256 over the lockfile's text and over
 * `canonicalize(snapshot)`. `snapshot` is `registry.serialize()`, or the
 * committed capability snapshot parsed, which `CAP-14` holds equal to it; the
 * readiness probe's `registry_digest` is `sha256Hex(canonicalize(registry.serialize()))`,
 * so a stamp built from a stale snapshot fails readiness. Throws on a
 * revision that is not 7 to 64 lowercase hex, so no placeholder reaches an
 * audit row.
 */
export function buildStamp(args: { revision: string; lockfile: string; snapshot: unknown }): string {
  const revision = args.revision.trim();
  if (!/^[0-9a-f]{7,64}$/.test(revision)) {
    throw new Error(`buildStamp: the revision "${revision}" is not 7 to 64 lowercase hex characters of a commit (AUD-06c).`);
  }
  const stamp = `${revision}.${sha256HexSync(args.lockfile).slice(0, 12)}.${sha256HexSync(canonicalize(args.snapshot)).slice(0, 12)}`;
  if (!BUILD_STAMP_PATTERN.test(stamp)) throw new Error(`buildStamp: "${stamp}" is not a build stamp (AUD-06c).`);
  return stamp;
}

/** `AUD-06c` readiness: throws, so a probe stops traffic on a registry mismatch. */
export function assertRegistryDigestMatches(args: {
  build_stamp: string;
  registry_digest: string;
}): void {
  const parts = parseBuildStamp(args.build_stamp);
  if (parts === undefined) {
    throw new Error(
      `build_stamp "${args.build_stamp}" is not a build stamp ` +
        `(<revision>.<lock>.<registry>, AUD-06c).`,
    );
  }
  const running = args.registry_digest.slice(0, 12);
  if (running !== parts.registry) {
    throw new Error(
      `The build stamp names registry ${parts.registry} and this process ` +
        `serves ${running} (AUD-06c).`,
    );
  }
}

/**
 * The ingest bounds, in UTF-16 code units: `AUD-09`'s caps on the free-form
 * fields (`extra` serialized) and `AUD-06`'s on the identifiers, so the body
 * a caller sets is bounded everywhere (`SEC-23`). `subject` bounds every
 * principal, token and request id.
 */
export const AUDIT_INGEST_CAPS = {
  id: 128,
  // RFC 3339 UTC is at most 30 characters with nanoseconds.
  ts: 40,
  app: 64,
  // The longest stamp the pattern admits: a 64-character revision and two 12-character digests.
  build_stamp: 90,
  action: 128,
  subject: 128,
  correlation_id: 64,
  reason: 1024,
  error_code: 128,
  resource_type: 128,
  extra: 8192,
} as const;

const principalType = z.enum(["user", "service", "agent"]);
// Each string is bounded for `SEC-23`; a bound no row the pipeline builds can reach.
const stateDigest = z.strictObject({
  fields: z.record(z.string().max(AUDIT_INGEST_CAPS.reason), z.string().length(64).regex(/^[0-9a-f]{64}$/)),
  version: z.string().min(1).max(AUDIT_INGEST_CAPS.reason).optional(),
});

/**
 * The body of the kernel's audit ingest request (`AUD-01a`, `AUD-06`,
 * `AUD-08`): what `createKernelAuditEmitter`, and so the outbox drain, sends,
 * and what the kernel's ingest route parses. Both import this one schema, so
 * the two cannot drift apart. Strict: an unknown field, `seq`, `prev_hash` or
 * `hash` included (`AUD-13`), is refused.
 */
export const auditIngestRequestSchema = z
  .strictObject({
    id: z.string().min(1).max(AUDIT_INGEST_CAPS.id),
    ts: z.iso.datetime().max(AUDIT_INGEST_CAPS.ts),
    app: z.string().min(1).max(AUDIT_INGEST_CAPS.app),
    build_stamp: z.string().max(AUDIT_INGEST_CAPS.build_stamp).regex(BUILD_STAMP_PATTERN),
    action: z.string().max(AUDIT_INGEST_CAPS.action).regex(AUDIT_ACTION_PATTERN),
    result: z.enum(["success", "denied", "error", "indeterminate"]),
    surface: z.enum(SURFACES),
    principal: z.strictObject({
      sub: z.string().min(1).max(AUDIT_INGEST_CAPS.subject),
      type: principalType,
      jti: z.string().min(1).max(AUDIT_INGEST_CAPS.subject).nullable(),
    }),
    acting_for: z.strictObject({ sub: z.string().min(1).max(AUDIT_INGEST_CAPS.subject), type: principalType }),
    resource: z.strictObject({
      type: z.string().min(1).max(AUDIT_INGEST_CAPS.resource_type),
      id: z.string().max(AUDIT_RESOURCE_ID_MAX).optional(),
    }),
    request: z.strictObject({
      id: z.string().min(1).max(AUDIT_INGEST_CAPS.subject),
      correlation_id: z.string().min(1).max(AUDIT_INGEST_CAPS.correlation_id),
      ip: z.string().max(AUDIT_REQUEST_IP_MAX).optional(),
      user_agent: z.string().max(AUDIT_REQUEST_USER_AGENT_MAX).optional(),
    }),
    denied_reason: z.enum(DENIED_REASONS).nullish(),
    error_code: z.string().max(AUDIT_INGEST_CAPS.error_code).nullish(),
    external: z
      .strictObject({
        provider: z.string().min(1).max(AUDIT_EXTERNAL_PROVIDER_MAX),
        idempotency_key: z.string().min(1).max(AUDIT_EXTERNAL_IDEMPOTENCY_KEY_MAX),
      })
      .nullish(),
    before: stateDigest.nullish(),
    after: stateDigest.nullish(),
    reason: z.string().max(AUDIT_INGEST_CAPS.reason).nullish(),
    extra: z
      // `AUD-06e`: a `<domain>.<key>` key and an identifier value, the bounds the row builder holds them to.
      .record(
        z
          .string()
          .max(AUDIT_INGEST_CAPS.action + 1 + AUDIT_EXTRA_KEY_MAX)
          .refine(isIngestExtraKey),
        z.union([
          z.string().max(AUDIT_EXTRA_VALUE_MAX).refine(isIngestExtraValue),
          z.number(),
          z.boolean(),
          z.null(),
        ]),
      )
      .refine((extra) => Object.keys(extra).length <= AUDIT_EXTRA_MAX_KEYS)
      .refine((extra) => JSON.stringify(extra).length <= AUDIT_INGEST_CAPS.extra)
      .optional(),
  })
  .refine((row) => row.result !== "denied" || (row.denied_reason ?? null) !== null, { path: ["denied_reason"] })
  .refine((row) => !["error", "indeterminate"].includes(row.result) || (row.error_code ?? null) !== null, {
    path: ["error_code"],
  })
  .refine((row) => row.result !== "indeterminate" || (row.external ?? null) !== null, { path: ["external"] })
  // `CAP-27`: a row's `extra` keys sit under its own action's domain, as `fitAuditExtra` writes them.
  .refine(
    (row) => {
      const prefix = `${row.action.slice(0, row.action.indexOf("."))}.`;
      return Object.keys(row.extra ?? {}).every((key) => key.startsWith(prefix) || AGENT_AUDIT_EXTRA_KEYS.includes(key));
    },
    { path: ["extra"] },
  );

export type AuditIngestRequest = z.infer<typeof auditIngestRequestSchema>;
