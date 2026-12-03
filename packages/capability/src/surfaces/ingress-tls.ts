// SECURITY: whether a request arrived over HTTPS behind an ingress, `contracts/security.md` "Security-sensitive paths".
/**
 * `MCP-16c`: behind an ingress that terminates HTTPS, the server never sees
 * TLS, so the evidence a request arrived over HTTPS is exactly one
 * `X-Forwarded-Proto: https`, written by a trusted hop. The config is checked
 * at boot: a server key beside an ingress declaration is refused (one of the
 * two terminates TLS, never both), an ingress with no trusted hop is refused
 * (any caller can write the header), and a server with neither is refused
 * (`MCP-16`: HTTPS only). The answer is the per-request check.
 *
 * `trusted_hops` is the boot declaration of how many proxies stand in front
 * of the server; it is checked there and read nowhere else. The per-request
 * rule does not count hops: the request carries exactly one
 * `X-Forwarded-Proto` value, `https`, whatever the declared count.
 */

/** A declared ingress that terminates HTTPS in front of the server. */
export interface TlsIngress {
  readonly terminates_tls: true;
  /**
   * The proxies in front of the server, ingress included, that write
   * forwarding headers; at least one. Checked at boot only: each request
   * must carry exactly one `X-Forwarded-Proto` value, however many hops.
   */
  readonly trusted_hops: number;
}

export interface TlsTermination {
  /** The server's own TLS key material, when it terminates HTTPS itself: any value counts as present. */
  readonly server_key?: unknown;
  readonly ingress?: TlsIngress;
}

/** Thrown at boot for a TLS configuration `MCP-16c` refuses. */
export class TlsConfigRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TlsConfigRefused";
  }
}

/**
 * Checks the TLS configuration at boot and answers whether one request
 * arrived over HTTPS, from its `X-Forwarded-Proto` values (every header line,
 * as the platform hands them). A server holding its key answers yes to every
 * request: it terminated TLS itself. Behind an ingress the header must carry
 * exactly one value, `https`: a caller's own header that the ingress appended
 * to, a second header line, or `http` answers no.
 */
export function ingressTerminatedTls(config: TlsTermination): (forwardedProto: string | readonly string[] | undefined) => boolean {
  const hasKey = config.server_key !== undefined && config.server_key !== null && config.server_key !== "";
  if (hasKey && config.ingress !== undefined) {
    throw new TlsConfigRefused("MCP-16c: the server holds a TLS key and declares an ingress that terminates HTTPS; exactly one of them terminates it.");
  }
  if (config.ingress !== undefined) {
    const hops = config.ingress.trusted_hops;
    if (!Number.isInteger(hops) || hops < 1) {
      throw new TlsConfigRefused(`MCP-16c: an ingress that terminates HTTPS needs at least one trusted hop; got ${String(hops)}, so any caller could write X-Forwarded-Proto.`);
    }
    return (forwardedProto) => {
      if (forwardedProto === undefined) return false;
      const lines = typeof forwardedProto === "string" ? [forwardedProto] : forwardedProto;
      const values = lines.flatMap((line) => line.split(",")).map((value) => value.trim());
      return values.length === 1 && values[0]?.toLowerCase() === "https";
    };
  }
  if (!hasKey) throw new TlsConfigRefused("MCP-16: the server neither holds a TLS key nor declares an ingress that terminates HTTPS.");
  return () => true;
}
