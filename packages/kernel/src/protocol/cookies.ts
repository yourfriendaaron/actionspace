/**
 * The names of the two kinds of cookie the protocol surface sets: the signed session
 * that names the signed-in person, and the signed flow state that carries a
 * sign-in through the provider leg. Both are live identifiers: a browser holds
 * them under the name it was given, so an adopter whose sessions exist passes
 * the names they already carry.
 */

export interface KernelCookieNames {
  /** The signed session cookie (`readKernelSession`). */
  session: string;
  /** The signed flow cookie of an in-progress sign-in: each is set as this name, a dot and the start of its state nonce. */
  flow: string;
}

/** The names a kernel with no live sessions sets. */
export const DEFAULT_COOKIE_NAMES: Readonly<KernelCookieNames> = Object.freeze({
  session: "session",
  flow: "sign_in_flow",
});

/** RFC 6265 token characters: a name outside them could not round-trip a `Cookie` header. */
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** The names to set, refused when one is not a cookie name or both are the same. */
export function cookieNames(names: Partial<KernelCookieNames> = {}): Readonly<KernelCookieNames> {
  const resolved = { ...DEFAULT_COOKIE_NAMES, ...names };
  for (const [field, name] of Object.entries(resolved)) {
    if (!COOKIE_NAME.test(name)) throw new Error(`the ${field} cookie name is not an RFC 6265 token`);
  }
  if (resolved.session === resolved.flow) throw new Error("the session and flow cookies must have different names");
  return Object.freeze(resolved);
}
