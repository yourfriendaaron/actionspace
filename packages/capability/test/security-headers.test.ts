/**
 * `SEC-17`'s snapshot over the baseline, and `SEC-16`'s header half. Literal
 * expectations, because the rule asks for a snapshot a posture change must
 * deliberately update; a property test passes a quietly widened CSP. CORS
 * cases are refusals (deny-by-default).
 */
import { describe, expect, it } from "vitest";
import { corsResponseHeaders, securityHeaders } from "../src/index.js";
import type { CspProfile } from "../src/index.js";

const PROFILES: readonly CspProfile[] = ["json", "consent", "app"];

describe("the baseline security headers (SEC-17)", () => {
  it("emits the committed baseline for a JSON response", () => {
    expect(securityHeaders("json")).toEqual({
      "content-security-policy":
        "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      "strict-transport-security": "max-age=63072000; includeSubDomains",
      "x-content-type-options": "nosniff",
      "referrer-policy": "same-origin",
      "x-frame-options": "DENY",
      "permissions-policy":
        "accelerometer=(), autoplay=(), camera=(), display-capture=(), encrypted-media=(), " +
        "fullscreen=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), midi=(), " +
        "payment=(), publickey-credentials-get=(), screen-wake-lock=(), usb=(), " +
        "xr-spatial-tracking=()",
      "x-robots-tag": "noindex, nofollow",
    });
  });

  it("serves the consent screen its own stylesheet, fonts and icon, and no inline style", () => {
    // Server-rendered Carbon with same-origin stylesheet, IBM Plex faces and the
    // kernel's favicon: only these three `'self'` allowances. `form-action 'self'`
    // is the approve/deny POST.
    expect(securityHeaders("consent")["content-security-policy"]).toBe(
      "default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    );
  });

  it("lets a bundled app load its own bundle and nothing else", () => {
    expect(securityHeaders("app")["content-security-policy"]).toBe(
      "default-src 'none'; script-src 'self'; style-src 'self'; " +
        "img-src 'self' data:; font-src 'self'; connect-src 'self'; form-action 'self'; " +
        "base-uri 'none'; frame-ancestors 'none'",
    );
  });

  it("lets a bundled app reach its one object store origin, in connect-src alone", () => {
    expect(securityHeaders("app", { objectStoreOrigin: "https://files.example-store.net" })["content-security-policy"]).toBe(
      "default-src 'none'; script-src 'self'; style-src 'self'; " +
        "img-src 'self' data:; font-src 'self'; connect-src 'self' https://files.example-store.net; form-action 'self'; " +
        "base-uri 'none'; frame-ancestors 'none'",
    );
    // A local store on a port, as the dev stack runs one.
    expect(securityHeaders("app", { objectStoreOrigin: "http://127.0.0.1:58333" })["content-security-policy"]).toContain(
      "; connect-src 'self' http://127.0.0.1:58333; ",
    );
  });

  it("lets a bundled app frame blob: bytes it already read, adding frame-src blob: alone", () => {
    expect(securityHeaders("app", { frameBlob: true })["content-security-policy"]).toBe(
      "default-src 'none'; script-src 'self'; style-src 'self'; " +
        "img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-src blob:; form-action 'self'; " +
        "base-uri 'none'; frame-ancestors 'none'",
    );
    expect(
      securityHeaders("app", { objectStoreOrigin: "https://files.example-store.net", frameBlob: true })["content-security-policy"],
    ).toBe(
      "default-src 'none'; script-src 'self'; style-src 'self'; " +
        "img-src 'self' data:; font-src 'self'; connect-src 'self' https://files.example-store.net; frame-src blob:; form-action 'self'; " +
        "base-uri 'none'; frame-ancestors 'none'",
    );
  });

  it("changes only the CSP for those options, and nothing with neither", () => {
    const baseline = securityHeaders("app");
    expect(securityHeaders("app", {})).toEqual(baseline);
    expect(securityHeaders("app", { frameBlob: false })).toEqual(baseline);
    const widened = securityHeaders("app", { objectStoreOrigin: "https://files.example-store.net", frameBlob: true });
    expect({ ...widened, "content-security-policy": baseline["content-security-policy"] }).toEqual(baseline);
  });

  it.each([
    ["a wildcard host", "https://*.example-store.net"],
    ["a bare wildcard", "*"],
    ["a scheme alone", "https:"],
    ["a host with no scheme", "files.example-store.net"],
    ["a trailing slash", "https://files.example-store.net/"],
    ["a path", "https://files.example-store.net/bucket"],
    ["a query", "https://files.example-store.net?x=1"],
    ["a second source smuggled in", "https://files.example-store.net https://evil.example"],
    ["a directive smuggled in", "https://files.example-store.net; script-src *"],
    ["a scheme other than http or https", "ftp://files.example-store.net"],
    ["a keyword", "'self'"],
    ["an empty value", ""],
  ] as const)("refuses %s as the object store origin, never widening the header", (_case, objectStoreOrigin) => {
    expect(() => securityHeaders("app", { objectStoreOrigin })).toThrow(/SEC-17/);
  });

  it("refuses the app options on any profile but app", () => {
    for (const profile of ["json", "consent"] as const) {
      expect(() => (securityHeaders as (p: CspProfile, o: object) => unknown)(profile, { frameBlob: true })).toThrow(/SEC-17/);
    }
  });

  it("never admits inline or evaluated script or style, on any profile", () => {
    for (const profile of PROFILES) {
      const csp = securityHeaders(profile)["content-security-policy"] ?? "";
      expect(csp).not.toContain("'unsafe-eval'");
      expect(csp).not.toContain("'unsafe-inline'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("base-uri 'none'");
    }
  });

  it("carries SEC-16's noindex on every profile, in every environment", () => {
    // No environment branch exists: a production-only header is SEC-16's named failure.
    for (const profile of PROFILES) {
      expect(securityHeaders(profile)["x-robots-tag"]).toBe("noindex, nofollow");
    }
  });

  it("does not commit the domain to the HSTS preload list", () => {
    // `preload` takes months to reverse and binds every subdomain: the adopter's call.
    const hsts = securityHeaders("json")["strict-transport-security"] ?? "";
    expect(hsts).not.toContain("preload");
    expect(hsts).toContain("includeSubDomains");
  });

  it("uses lower-case header names throughout", () => {
    // Writers lower-case names, so two spellings would set a header twice.
    for (const profile of PROFILES) {
      for (const name of Object.keys(securityHeaders(profile))) {
        expect(name).toBe(name.toLowerCase());
      }
    }
  });
});

describe("cross-origin resource sharing is deny by default (SEC-17)", () => {
  // SEC-17: reflecting an unlisted origin is a wildcard shaped like an allowlist.
  // A suffix match on `.example.com` would admit the last two. Same-origin fetch,
  // server-to-server and curl send no Origin.
  it.each([
    ["no policy names any origin", "https://evil.example", undefined],
    ["the origin is not on the allowlist", "https://evil.example", ["https://os.example.com"]],
    ["the request carries no origin", undefined, ["https://os.example.com"]],
    ["the origin only ends like a listed one", "https://evil-os.example.com", ["https://os.example.com"]],
    ["the origin only starts like a listed one", "https://os.example.com.evil.test", ["https://os.example.com"]],
  ] as const)("emits nothing when %s", (_case, origin, allowedOrigins) => {
    expect(corsResponseHeaders({ origin, ...(allowedOrigins === undefined ? {} : { policy: { allowedOrigins } }) })).toEqual({});
  });

  it("answers a named origin, and varies on origin so a cache cannot leak it", () => {
    expect(
      corsResponseHeaders({
        origin: "https://os.example.com",
        policy: { allowedOrigins: ["https://os.example.com"] },
      }),
    ).toEqual({
      "access-control-allow-origin": "https://os.example.com",
      "access-control-allow-methods": "GET, HEAD, POST, PATCH, DELETE",
      "access-control-allow-headers": "authorization, content-type, x-correlation-id",
      vary: "origin",
    });
  });

  it("withholds credentials unless the policy asks for them", () => {
    const withheld = corsResponseHeaders({
      origin: "https://os.example.com",
      policy: { allowedOrigins: ["https://os.example.com"] },
    });
    expect(withheld["access-control-allow-credentials"]).toBeUndefined();

    const granted = corsResponseHeaders({
      origin: "https://os.example.com",
      policy: { allowedOrigins: ["https://os.example.com"], allowCredentials: true },
    });
    expect(granted["access-control-allow-credentials"]).toBe("true");
  });

  it("refuses an allowlist entry that is not an origin", () => {
    for (const entry of ["https://os.example.com/", "os.example.com", "https://os.example.com/path", "https://os.example.com?q=1"]) {
      expect(
        () => corsResponseHeaders({ origin: entry, policy: { allowedOrigins: [entry] } }),
        entry,
      ).toThrow(/SEC-17/);
    }
  });
});
