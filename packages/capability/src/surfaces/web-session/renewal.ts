/**
 * The scope-renewal mark (`IDN-09` 9b): what one person's browser has already
 * asked the kernel for, when, and how the asking ended. It decides whether a
 * page load may send the browser to ask again.
 *
 * It is a cookie of its own rather than a session field, so a refresh, a new
 * session id or a host copy resealing an older session envelope leaves it as
 * it is.
 *
 * SECURITY: sealed under the session key, with the person's subject and each
 * scope as a digest. It grants nothing: the kernel decides every scope.
 */

import { createHash } from "node:crypto";
import { openEnvelope, sealEnvelope } from "./envelope.js";

/**
 * How the newest try ended. `u1` and `u2`: the first and second try in a row
 * that has not come back. `r`: it came back. `d`: the person declined.
 */
export type RenewalOutcome = "u1" | "u2" | "r" | "d";

export interface RenewalMark {
  readonly subject: string;
  /** Digests of every scope tried, oldest first. */
  readonly tried: readonly string[];
  readonly atMs: number;
  readonly outcome: RenewalOutcome;
  /** Past half its life, so a page load reseals it before the browser drops it. */
  readonly aging: boolean;
}

/** The most a browser keeps a cookie. */
export const MARK_TTL_SECONDS = 400 * 24 * 60 * 60;
/** The most scopes an app that renews may declare. */
export const MAX_RENEWED_SCOPES = 100;
/** Twice the most one build declares, so two builds in a rolling deploy both fit; sealed, under 4 KB. */
const MAX_TRIED = 2 * MAX_RENEWED_SCOPES;
const DIGEST_CHARS = 8;
const FIELDS = ["sub", "tried", "at", "out"] as const;
const OUTCOMES: ReadonlySet<string> = new Set(["u1", "u2", "r", "d"]);

function digest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("base64url");
}

export function subjectDigest(sub: string): string {
  return digest(sub).slice(0, 22);
}

function scopeDigest(scope: string): string {
  return digest(scope).slice(0, DIGEST_CHARS);
}

/**
 * The declared scopes among `scopes`, as digests: what a session holds, sealed
 * into the flow so the callback knows what is new, and what the kernel says
 * the person could be granted, sealed into the session.
 */
export function declaredDigests(declared: readonly string[], scopes: readonly string[]): string {
  return declared.filter((scope) => scopes.includes(scope)).map(scopeDigest).join(".");
}

/** Whether a renewal's token holds a declared scope the session it renews did not. */
export function gainsScope(declared: readonly string[], had: string, held: readonly string[]): boolean {
  const before = had.split(".");
  return declared.some((scope) => held.includes(scope) && !before.includes(scopeDigest(scope)));
}

export function openMark(key: Buffer, value: string | undefined, nowMs: number): RenewalMark | undefined {
  const opened = openEnvelope(key, "scopes", value, nowMs, FIELDS);
  if (opened === undefined || !OUTCOMES.has(opened.out) || !/^\d{1,16}$/.test(opened.at)) return undefined;
  return {
    subject: opened.sub,
    tried: opened.tried.match(new RegExp(`.{${String(DIGEST_CHARS)}}`, "g")) ?? [],
    atMs: Number(opened.at),
    outcome: opened.out as RenewalOutcome,
    aging: openEnvelope(key, "scopes", value, nowMs + (MARK_TTL_SECONDS * 1000) / 2, FIELDS) === undefined,
  };
}

export function sealMark(key: Buffer, mark: Omit<RenewalMark, "aging">, nowMs: number): string {
  const fields = { sub: mark.subject, tried: mark.tried.join(""), at: String(mark.atMs), out: mark.outcome };
  return sealEnvelope(key, "scopes", fields, nowMs, MARK_TTL_SECONDS);
}

/** The mark after a try or its answer: the person's earlier tries are kept, another person's are not. */
export function nextMark(
  previous: RenewalMark | undefined,
  subject: string,
  declared: readonly string[],
  outcome: RenewalOutcome,
  atMs: number,
): Omit<RenewalMark, "aging"> {
  const fresh = declared.map(scopeDigest);
  const kept = previous?.subject === subject ? previous.tried.filter((entry) => !fresh.includes(entry)) : [];
  return { subject, tried: [...kept, ...fresh].slice(-MAX_TRIED), atMs, outcome };
}

/**
 * The outcome to record for a try starting now, or `undefined` when none may
 * start. A declared scope never tried starts one at once. Otherwise only the
 * interval allows another: never after a decline or a second unreturned try,
 * never for a person holding none of the app's scopes, whose empty grant
 * the kernel always answers with its consent page, and, when the session
 * holds the kernel's newest word on what the person could be granted
 * (`grantable`, `declaredDigests`), never for a scope it leaves out.
 */
export function renewalDue(input: {
  readonly mark: RenewalMark | undefined;
  readonly subject: string;
  readonly declared: readonly string[];
  readonly held: readonly string[];
  readonly grantable?: string | undefined;
  readonly nowMs: number;
  readonly retryAfterMs: number;
}): "u1" | "u2" | undefined {
  const missing = input.declared.filter((scope) => !input.held.includes(scope));
  if (missing.length === 0) return undefined;
  const mark = input.mark?.subject === input.subject ? input.mark : undefined;
  if (mark === undefined || missing.some((scope) => !mark.tried.includes(scopeDigest(scope)))) return "u1";
  if (missing.length === input.declared.length) return undefined;
  const grantable = input.grantable?.split(".");
  if (grantable !== undefined && !missing.some((scope) => grantable.includes(scopeDigest(scope)))) return undefined;
  if (input.nowMs - mark.atMs < input.retryAfterMs) return undefined;
  if (mark.outcome === "r") return "u1";
  return mark.outcome === "u1" ? "u2" : undefined;
}
