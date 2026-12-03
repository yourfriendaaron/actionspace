/**
 * `MCP-16c`: behind an ingress that terminates HTTPS, exactly one
 * `X-Forwarded-Proto: https` from a trusted hop meets `MCP-16`. Boot refuses a
 * server key beside an ingress declaration, an ingress with no trusted hop,
 * and a server with neither.
 */
import { describe, expect, it } from "vitest";
import { TlsConfigRefused, ingressTerminatedTls } from "../src/index.js";
import { ingressTerminatedTls as fromRest } from "../src/surfaces/rest.js";

const INGRESS = { terminates_tls: true, trusted_hops: 1 } as const;

describe("ingressTerminatedTls: the boot refusals", () => {
  it("refuses a server key beside an ingress declaration", () => {
    expect(() => ingressTerminatedTls({ server_key: "-----BEGIN PRIVATE KEY-----", ingress: INGRESS })).toThrow(TlsConfigRefused);
  });

  it("refuses an ingress with no trusted hop", () => {
    for (const trusted_hops of [0, -1, 1.5, Number.NaN]) {
      expect(() => ingressTerminatedTls({ ingress: { terminates_tls: true, trusted_hops } })).toThrow(/at least one trusted hop/);
    }
  });

  it("refuses a server that neither holds a key nor declares an ingress", () => {
    expect(() => ingressTerminatedTls({})).toThrow(/MCP-16/);
    expect(() => ingressTerminatedTls({ server_key: "" })).toThrow(TlsConfigRefused);
  });

  it("is the same helper beside clientIp on the rest subpath", () => {
    expect(fromRest).toBe(ingressTerminatedTls);
  });
});

describe("ingressTerminatedTls: the request's evidence", () => {
  const https = ingressTerminatedTls({ ingress: INGRESS });

  it("is met by exactly one X-Forwarded-Proto: https", () => {
    expect(https("https")).toBe(true);
    expect(https(["HTTPS"])).toBe(true);
    expect(https(" https ")).toBe(true);
  });

  it("is not met by http, no header, an empty one, or a caller's value the ingress appended to", () => {
    expect(https("http")).toBe(false);
    expect(https(undefined)).toBe(false);
    expect(https("")).toBe(false);
    expect(https("https, https")).toBe(false);
    expect(https("http, https")).toBe(false);
    expect(https(["https", "https"])).toBe(false);
  });

  it("answers yes to every request of a server that terminates TLS itself", () => {
    const own = ingressTerminatedTls({ server_key: Buffer.from("key") });
    expect(own(undefined)).toBe(true);
    expect(own("http")).toBe(true);
  });
});
