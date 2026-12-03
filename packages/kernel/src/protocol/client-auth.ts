/**
 * Client authentication at `/token`: `client_secret_post` (the form's
 * `client_id` and `client_secret`) or `client_secret_basic` (RFC 6749 §2.3.1,
 * the `Authorization: Basic` header), never both. Either way the result is the
 * same `(clientId, clientSecret)` pair, verified by the one check in
 * `protocol/client-secret.ts` (the failed-attempt limit, then scrypt) with
 * the same refusals, so the method changes where the secret travels and
 * nothing about how it is checked.
 *
 * §2.3.1: the client id and secret are each `application/x-www-form-urlencoded`
 * encoded, joined with `:`, then base64-encoded. Decoding reverses each step
 * and refuses anything that does not round-trip cleanly.
 *
 * SECURITY: the header carries the secret. It is never logged, and no refusal
 * here quotes it (`SEC-05`); every description is a fixed literal.
 */

import { OAuthError } from "./oauth.js";

export interface ClientCredentials {
  clientId: string | undefined;
  clientSecret: string | undefined;
}

const MALFORMED = "The Authorization header is not valid client authentication.";

/** Standard base64 with padding, which is what RFC 7617 sends. */
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** `application/x-www-form-urlencoded` decoding of one component, or `undefined`. */
function formDecode(component: string): string | undefined {
  try {
    return decodeURIComponent(component.replace(/\+/g, " "));
  // An expected answer: the caller refuses invalid_client, and the token surface logs that refusal
  } catch {
    return undefined;
  }
}

/** The `(id, secret)` a Basic header carries; throws `invalid_client` when malformed. */
export function parseBasicCredentials(header: string): { clientId: string; clientSecret: string } {
  const match = /^Basic ([^\s]+)$/i.exec(header);
  const encoded = match?.[1];
  if (encoded === undefined || !BASE64.test(encoded)) {
    throw new OAuthError("invalid_client", MALFORMED);
  }
  const decoded = Buffer.from(encoded, "base64");
  // Refuses bytes that are not UTF-8: the round trip would change them.
  const text = decoded.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(decoded)) {
    throw new OAuthError("invalid_client", MALFORMED);
  }
  const colon = text.indexOf(":");
  if (colon <= 0) throw new OAuthError("invalid_client", MALFORMED);
  const clientId = formDecode(text.slice(0, colon));
  const clientSecret = formDecode(text.slice(colon + 1));
  if (clientId === undefined || clientId === "" || clientSecret === undefined || clientSecret === "") {
    throw new OAuthError("invalid_client", MALFORMED);
  }
  return { clientId, clientSecret };
}

/**
 * One method per request (RFC 6749 §2.3): a header beside a body secret is
 * `invalid_request`; a body `client_id` naming another client than the header
 * is `invalid_client`. No header leaves the form's values untouched.
 */
export function tokenClientCredentials(
  authorization: string | undefined,
  form: ClientCredentials,
): ClientCredentials {
  if (authorization === undefined) return form;
  if (form.clientSecret !== undefined) {
    throw new OAuthError("invalid_request", "Client authentication must use one method only.");
  }
  const basic = parseBasicCredentials(authorization);
  if (form.clientId !== undefined && form.clientId !== basic.clientId) {
    throw new OAuthError("invalid_client", "Client authentication failed.");
  }
  return basic;
}
