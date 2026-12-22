/**
 * The one network read the authorization server makes on a caller's behalf:
 * a client metadata document, or the key set it names, fetched over HTTPS
 * from an allowlisted origin (`MCP-21`, `protocol/client-metadata.ts`).
 *
 * SECURITY (server-side request forgery): the caller chooses the URL, so the
 * transport is the boundary.
 *   * HTTPS only, parsed before anything resolves.
 *   * The host is resolved once. Every answer must be a public address: one
 *     answer in a special-use range (RFC 6890 and the IANA special-purpose
 *     registries: private, loopback, link-local, shared, documentation,
 *     multicast, IPv4-mapped and translation prefixes) refuses the fetch.
 *   * The connection is pinned to an address from that one resolution, so a
 *     second lookup cannot answer differently (DNS rebinding). TLS still
 *     verifies the certificate against the URL's host name.
 *   * No redirect is followed: any `3xx` refuses.
 *   * The body is read up to a byte cap, and the whole exchange runs under one
 *     deadline; a document that exceeds either is refused, never truncated.
 * A refusal carries a reason code and never the body, the address or a header.
 *
 * The request goes through `fetchWithDeadline` (`ARCH-21b`) with the pinned
 * connection as its client: the resolution and every attempt share the one
 * deadline, a connection that gives no answer, a `429` or a `5xx` is asked
 * again once while it allows, and each failed attempt logs
 * `outbound_call_failed` under the fixed target `client_metadata`.
 */

import { lookup } from "node:dns/promises";
// eslint-disable-next-line actionspace/no-framework-import-below-surfaces -- an outbound client, not a served transport: the pinned connection needs `https.request`'s `lookup`, which `fetch` does not expose
import { request } from "node:https";
import { BlockList, isIP } from "node:net";
import type { LookupFunction } from "node:net";
import { Readable } from "node:stream";
import { OutboundCallFailed, OutboundResponseTooLarge, fetchWithDeadline } from "@yourfriendaaron/capability";
import type { Logger } from "@yourfriendaaron/capability";

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

/** Every address the host name resolves to, from one resolution. */
export type HostResolver = (hostname: string) => Promise<ResolvedAddress[]>;

/** The system resolver, every answer in the order it gave them. */
export const systemResolver: HostResolver = async (hostname) => {
  const answers = await lookup(hostname, { all: true, verbatim: true });
  return answers.map((answer) => ({ address: answer.address, family: answer.family === 6 ? 6 : 4 }));
};

/** Why a fetch was refused: a fixed code, safe to audit and log. */
export type FetchRefusalReason =
  | "not_https"
  | "resolve_failed"
  | "special_use_address"
  | "connect_failed"
  | "redirect"
  | "http_status"
  | "content_type"
  | "oversize"
  | "timeout";

export class PinnedFetchRefused extends Error {
  readonly reason: FetchRefusalReason;

  constructor(reason: FetchRefusalReason) {
    super(`client metadata fetch refused: ${reason}`);
    this.name = "PinnedFetchRefused";
    this.reason = reason;
  }
}

export interface PinnedFetchOptions {
  maxBytes: number;
  /** The whole exchange's deadline, resolution to last byte, the one retry included. */
  timeoutMs: number;
  resolve: HostResolver;
  /** Writes `outbound_call_failed` per failed attempt (`ARCH-21b`). */
  logger: Logger;
  /** Trust anchors added to the system's for the certificate check. Tests pass their fixture's. */
  ca?: string | Buffer;
  /**
   * Tests only: where the pinned connection dials instead of the pinned
   * address, so a fixture on loopback can stand in for a public host. The
   * special-use check still runs on what `resolve` answered. A composition
   * never passes it.
   */
  testDial?: (pinned: ResolvedAddress) => ResolvedAddress;
}

export interface PinnedFetchResult {
  body: Buffer;
  /** The `Cache-Control` header, for the caller's freshness rule. */
  cacheControl: string | undefined;
}

const SPECIAL_USE_V4 = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.31.196.0/24",
  "192.52.193.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "192.175.48.0/24",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4",
] as const;

/** `::/96` covers the unspecified, loopback and IPv4-compatible forms; `::ffff:0:0/96` the IPv4-mapped. */
const SPECIAL_USE_V6 = [
  "::/96",
  "::ffff:0:0/96",
  "64:ff9b::/96",
  "64:ff9b:1::/48",
  "100::/64",
  "100:0:0:1::/64",
  "2001::/23",
  "2001:db8::/32",
  "2002::/16",
  "3fff::/20",
  "5f00::/16",
  "fc00::/7",
  "fe80::/10",
  "fec0::/10",
  "ff00::/8",
] as const;

/**
 * Two lists: a `BlockList` checks an IPv4 address against its IPv6 rules too
 * (as `::ffff:a.b.c.d`), so one list holding `::ffff:0:0/96` would refuse
 * every IPv4 address.
 */
function blockList(ranges: readonly string[], family: "ipv4" | "ipv6"): BlockList {
  const list = new BlockList();
  for (const range of ranges) {
    const [network = "", prefix = ""] = range.split("/");
    list.addSubnet(network, Number(prefix), family);
  }
  return list;
}

const specialUseV4 = blockList(SPECIAL_USE_V4, "ipv4");
const specialUseV6 = blockList(SPECIAL_USE_V6, "ipv6");

/** True for an address no metadata fetch may reach; anything that is not an IP address is refused too. */
export function isSpecialUseAddress(address: string): boolean {
  const zone = address.indexOf("%");
  const bare = zone === -1 ? address : address.slice(0, zone);
  const family = isIP(bare);
  if (family === 4) return specialUseV4.check(bare, "ipv4");
  if (family === 6) return specialUseV6.check(bare, "ipv6");
  return true;
}

/** An IPv4 answer first when there is one: a host without outbound IPv6 can still connect. */
function pinnedAddress(answers: readonly ResolvedAddress[]): ResolvedAddress {
  return answers.find((answer) => answer.family === 4) ?? answers[0]!;
}

/** Resolve once; refuse unless every answer is public. */
async function resolvePinned(hostname: string, resolve: HostResolver): Promise<ResolvedAddress> {
  const literal = hostname.startsWith("[") ? hostname.slice(1, -1) : hostname;
  const family = isIP(literal);
  let answers: ResolvedAddress[];
  if (family !== 0) {
    answers = [{ address: literal, family: family === 6 ? 6 : 4 }];
  } else {
    try {
      answers = await resolve(hostname);
    } catch {
      throw new PinnedFetchRefused("resolve_failed");
    }
  }
  if (answers.length === 0) throw new PinnedFetchRefused("resolve_failed");
  if (answers.some((answer) => isSpecialUseAddress(answer.address))) {
    throw new PinnedFetchRefused("special_use_address");
  }
  return pinnedAddress(answers);
}

/**
 * Answers both callback shapes `net.connect` asks for: the `all` form (an
 * array) under the default address-family autoselection, and the single form.
 */
function pinnedLookup(target: ResolvedAddress): LookupFunction {
  return ((_hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
    if (options.all === true) callback(null, [{ address: target.address, family: target.family }]);
    else callback(null, target.address, target.family);
  }) as LookupFunction;
}

/** `application/json` or any `application/*+json`, parameters ignored. */
function isJsonMediaType(value: string | undefined): boolean {
  if (value === undefined) return false;
  const type = value.split(";")[0]?.trim().toLowerCase() ?? "";
  return type === "application/json" || /^application\/[a-z0-9.!#$&^_-]+\+json$/.test(type);
}

/** `work`'s answer, or a `timeout` refusal after `ms`; the timer is always cleared. */
function beforeDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new PinnedFetchRefused("timeout")), ms);
  });
  const answer = work.catch((error: unknown) => {
    throw error instanceof Error ? error : new PinnedFetchRefused("resolve_failed");
  });
  return Promise.race([answer, deadline]).finally(() => clearTimeout(timer));
}

/** `IncomingMessage` headers as a `Headers`, every value of a repeated one kept. */
function headersOf(raw: Record<string, string | string[] | undefined>): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    for (const one of Array.isArray(value) ? value : [value]) headers.append(name, one);
  }
  return headers;
}

/**
 * A `fetch` over one fresh HTTPS connection to the pinned address: the
 * client `fetchWithDeadline` drives. It follows no redirect (a `3xx` comes
 * back as itself), and its signal destroys the connection.
 */
function pinnedClient(
  url: URL,
  dial: ResolvedAddress,
  ca: string | Buffer | undefined,
): typeof globalThis.fetch {
  const servername = isIP(url.hostname.replace(/^\[|\]$/g, "")) === 0 ? url.hostname : undefined;
  return ((_input: unknown, init?: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      const signal = init?.signal ?? undefined;
      if (signal?.aborted === true) {
        reject(signal.reason);
        return;
      }
      const req = request({
        protocol: "https:",
        host: url.hostname.replace(/^\[|\]$/g, ""),
        port: url.port === "" ? 443 : Number(url.port),
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers: { accept: "application/json", host: url.host },
        lookup: pinnedLookup(dial),
        ...(servername === undefined ? {} : { servername }),
        ...(ca === undefined ? {} : { ca }),
        // A fresh connection each time: a pooled socket would skip the pin.
        agent: false,
      });
      const onAbort = (): void => {
        req.destroy();
        reject(signal?.reason);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      req.on("close", () => signal?.removeEventListener("abort", onAbort));
      req.on("error", reject);
      req.on("response", (res) => {
        const status = res.statusCode ?? 0;
        const empty = status === 204 || status === 205 || status === 304;
        if (empty) res.resume();
        resolve(
          new Response(empty ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>), {
            status,
            headers: headersOf(res.headers),
          }),
        );
      });
      req.end();
    })) as typeof globalThis.fetch;
}

/** One GET of `url` under every rule above. */
export async function pinnedGet(url: URL, options: PinnedFetchOptions): Promise<PinnedFetchResult> {
  if (url.protocol !== "https:") throw new PinnedFetchRefused("not_https");
  const startedMs = Date.now();
  const pinned = await beforeDeadline(resolvePinned(url.hostname, options.resolve), options.timeoutMs);
  const dial = options.testDial === undefined ? pinned : options.testDial(pinned);
  const remainingMs = options.timeoutMs - (Date.now() - startedMs);
  if (remainingMs <= 0) throw new PinnedFetchRefused("timeout");

  let response: Response;
  try {
    response = await fetchWithDeadline(url, {
      method: "GET",
      // The rest of the one deadline is both an attempt's bound and the whole budget.
      deadlineMs: remainingMs,
      budget: remainingMs,
      maxBytes: options.maxBytes,
      logger: options.logger,
      target: "client_metadata",
      fetch: pinnedClient(url, dial, options.ca),
    });
  } catch (error) {
    if (error instanceof OutboundResponseTooLarge) throw new PinnedFetchRefused("oversize");
    if (error instanceof OutboundCallFailed) {
      throw new PinnedFetchRefused(error.reason === "network" ? "connect_failed" : "timeout");
    }
    throw error;
  }
  const status = response.status;
  if (status >= 300 && status < 400) throw new PinnedFetchRefused("redirect");
  if (status !== 200) throw new PinnedFetchRefused("http_status");
  if (!isJsonMediaType(response.headers.get("content-type") ?? undefined)) throw new PinnedFetchRefused("content_type");
  const body = Buffer.from(await response.arrayBuffer());
  return { body, cacheControl: response.headers.get("cache-control") ?? undefined };
}
