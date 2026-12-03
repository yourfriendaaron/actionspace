// SECURITY: baseline security headers and CORS for every response, `contracts/security.md` "Security-sensitive paths".
/**
 * The one module for security headers and CORS (`SEC-16`, `SEC-17`). Only the
 * CSP varies, by profile and the `app` profile's opt-ins. CORS denies by
 * emitting nothing and never reflects `Origin`. HSTS omits `preload`, a
 * months-long commitment left to the adopter.
 */

/** `json`: any API body; `consent`: the kernel's consent page; `app`: a bundled SPA on its own origin. */
export type CspProfile = "json" | "consent" | "app";

const HSTS_MAX_AGE_SECONDS = 63_072_000;

/** A fixed, reviewed list: a generated one would silently miss new features. */
const PERMISSIONS_POLICY = [
  "accelerometer=()",
  "autoplay=()",
  "camera=()",
  "display-capture=()",
  "encrypted-media=()",
  "fullscreen=()",
  "geolocation=()",
  "gyroscope=()",
  "magnetometer=()",
  "microphone=()",
  "midi=()",
  "payment=()",
  "publickey-credentials-get=()",
  "screen-wake-lock=()",
  "usb=()",
  "xr-spatial-tracking=()",
].join(", ");

/**
 * `json` names the directives that take no default. `app` needs no inline
 * style allowance: runtime styling writes through the CSSOM, which CSP does not
 * govern. `app`'s `img-src` admits `data:` for inlined icons; `consent`'s
 * admits same-origin images only, the kernel's favicon on its exact public
 * paths.
 */
const CONTENT_SECURITY_POLICY: Readonly<Record<CspProfile, string>> = {
  json: "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  consent:
    "default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  app: appPolicy({}),
};

/**
 * What the `app` profile may add, each opt-in. `objectStoreOrigin` is the one
 * origin the browser sends a presigned upload or download to (`SEC-29`),
 * added to `connect-src` alone. `frameBlob` adds `frame-src blob:` alone, for
 * a viewer that frames bytes it already read. Absent, the header is the
 * baseline.
 */
export interface AppCspOptions {
  /** One exact `https:` or `http:` origin: no wildcard, path or second source. */
  readonly objectStoreOrigin?: string;
  readonly frameBlob?: boolean;
}

function appPolicy(options: AppCspOptions): string {
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    options.objectStoreOrigin === undefined ? "connect-src 'self'" : `connect-src 'self' ${options.objectStoreOrigin}`,
    ...(options.frameBlob === true ? ["frame-src blob:"] : []),
    "form-action 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

/** An origin is admitted only as itself, so no input widens the header past one exact source. */
function assertObjectStoreOrigin(entry: string): void {
  const exact =
    !entry.includes("*") &&
    URL.canParse(entry) &&
    new URL(entry).origin === entry &&
    ["https:", "http:"].includes(new URL(entry).protocol);
  if (!exact) throw new Error(`SEC-17: objectStoreOrigin "${entry}" is not one exact http or https origin.`);
}

/** Lower-case names, as Node and Hono normalise them. `require-noindex` lints the page half of `SEC-16`. */
export function securityHeaders(profile: "app", options?: AppCspOptions): Readonly<Record<string, string>>;
export function securityHeaders(profile: CspProfile): Readonly<Record<string, string>>;
export function securityHeaders(profile: CspProfile, options?: AppCspOptions): Readonly<Record<string, string>> {
  if (options !== undefined && profile !== "app") {
    throw new Error(`SEC-17: the ${profile} profile takes no options; only app adds an object store origin or frame-src blob:.`);
  }
  if (options?.objectStoreOrigin !== undefined) assertObjectStoreOrigin(options.objectStoreOrigin);
  return {
    "content-security-policy": options === undefined ? CONTENT_SECURITY_POLICY[profile] : appPolicy(options),
    "strict-transport-security": `max-age=${String(HSTS_MAX_AGE_SECONDS)}; includeSubDomains`,
    "x-content-type-options": "nosniff",
    // A referrer only to the page's own origin, which already holds its URL:
    // WebKit before Safari 18 derives `Sec-Fetch-Site` from it, and under
    // `no-referrer` refuses the page's own forms as `none` (`SEC-17`).
    "referrer-policy": "same-origin",
    "x-frame-options": "DENY",
    "permissions-policy": PERMISSIONS_POLICY,
    "x-robots-tag": "noindex, nofollow",
  };
}

export interface CorsPolicy {
  /** Exact origins; no pattern, suffix or wildcard. */
  readonly allowedOrigins?: readonly string[];
  readonly allowedMethods?: readonly string[];
  readonly allowedHeaders?: readonly string[];
  /** Response headers a permitted origin's script may read; none by default. */
  readonly exposedHeaders?: readonly string[];
  /** Off by default (`SEC-17`). */
  readonly allowCredentials?: boolean;
}

const DEFAULT_METHODS = ["GET", "HEAD", "POST", "PATCH", "DELETE"] as const;
const DEFAULT_HEADERS = ["authorization", "content-type", "x-correlation-id"] as const;

/** `SEC-17`: no wildcard in any list. A policy is checked where it is built, so a bad one refuses the boot. */
export function assertCorsPolicy(policy: CorsPolicy): void {
  const lists = {
    allowedOrigins: policy.allowedOrigins,
    allowedMethods: policy.allowedMethods,
    allowedHeaders: policy.allowedHeaders,
    exposedHeaders: policy.exposedHeaders,
  };
  for (const [name, list] of Object.entries(lists)) {
    const bad = list?.find((entry) => entry.includes("*") || entry.trim() === "" || /[,\r\n]/.test(entry));
    if (bad !== undefined) throw new Error(`SEC-17: CorsPolicy.${name} entry "${bad}" is not one exact value.`);
  }
  const notOrigin = policy.allowedOrigins?.find(
    (entry) => !(URL.canParse(entry) && new URL(entry).origin === entry),
  );
  if (notOrigin !== undefined) {
    throw new Error(`SEC-17: CorsPolicy.allowedOrigins entry "${notOrigin}" is not an origin.`);
  }
}

/** `vary: origin` so a shared cache cannot replay one origin's permission to another. */
export function corsResponseHeaders(args: {
  origin: string | undefined;
  policy?: CorsPolicy;
}): Readonly<Record<string, string>> {
  if (args.policy !== undefined) assertCorsPolicy(args.policy);
  const allowed = args.policy?.allowedOrigins ?? [];
  if (args.origin === undefined || args.origin === "") return {};
  if (!allowed.includes(args.origin)) return {};

  const methods = args.policy?.allowedMethods ?? DEFAULT_METHODS;
  const headers = args.policy?.allowedHeaders ?? DEFAULT_HEADERS;
  return {
    "access-control-allow-origin": args.origin,
    "access-control-allow-methods": methods.join(", "),
    "access-control-allow-headers": headers.join(", "),
    vary: "origin",
    ...(args.policy?.exposedHeaders === undefined || args.policy.exposedHeaders.length === 0
      ? {}
      : { "access-control-expose-headers": args.policy.exposedHeaders.join(", ") }),
    ...(args.policy?.allowCredentials === true
      ? { "access-control-allow-credentials": "true" }
      : {}),
  };
}
