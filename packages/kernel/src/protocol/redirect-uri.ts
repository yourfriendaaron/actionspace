/**
 * What a client may register as a redirect URI, registered or known by its
 * metadata document alike (`JWT-16`; MCP 2026-07-28 security considerations:
 * every redirect URI is HTTPS or loopback), and how `/authorize` matches one.
 * Matching is exact equality, with one exception for a client known by its
 * metadata document: an http loopback redirect matches with its port ignored
 * (`loopbackRedirectMatches`), since a native client listens on whatever port
 * it is given (RFC 8252 §7.3).
 */

/**
 * RFC 8252 §7.3's loopback hosts, matched on `url.hostname` exactly, never by
 * prefix (`localhost.evil.example`). `new URL` lower-cases and keeps IPv6
 * brackets.
 */
export const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The longest redirect URI a client may register. */
export const MAX_REDIRECT_URI_LENGTH = 512;

/** The most redirect URIs one client may register. */
export const MAX_REDIRECT_URIS = 10;

/**
 * Refined rather than `z.url()`, which trims and strips whitespace: the stored
 * string is what `/authorize` compares byte for byte (`JWT-16`).
 */
export function isRegistrableRedirect(value: string): boolean {
  if (value.length === 0 || value.length > MAX_REDIRECT_URI_LENGTH) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  // http is allowed on loopback for local sign-in, scoped by shape since there
  // is no environment enum. The cost: a code goes to whatever listens on that
  // port, so only the scheme widens and every other refusal still applies.
  const schemeOk =
    url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname));
  return (
    schemeOk &&
    // RFC 6749 §3.1.2: no fragment.
    !value.includes("#") &&
    // `new URL` accepts `*` in a hostname.
    !value.includes("*") &&
    url.username === "" &&
    url.password === ""
  );
}

/** True when the redirect URI's host is a loopback host: a code sent there reaches whatever listens on this machine. */
export function isLoopbackRedirect(value: string): boolean {
  try {
    return LOOPBACK_HOSTS.has(new URL(value).hostname);
  } catch {
    return false;
  }
}

/**
 * RFC 8252 §7.3: an http redirect on a loopback host matches a registered one
 * that differs only in its port, so a client that declares
 * `http://localhost/callback` may return to `http://localhost:53682/callback`.
 * The scheme, host, path and query match exactly; `localhost` never matches
 * `127.0.0.1`. The requested URI must itself be registrable.
 */
export function loopbackRedirectMatches(registered: string, requested: string): boolean {
  if (!isRegistrableRedirect(requested)) return false;
  let want: URL;
  let got: URL;
  try {
    want = new URL(registered);
    got = new URL(requested);
  } catch {
    return false;
  }
  if (want.protocol !== "http:" || got.protocol !== "http:" || !LOOPBACK_HOSTS.has(want.hostname)) return false;
  want.port = "";
  got.port = "";
  return want.href === got.href;
}
