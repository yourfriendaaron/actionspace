/**
 * The metadata fetch's network rules against a local HTTPS host: one
 * resolution, special-use answers refused before any connection, the
 * connection pinned, no redirect followed, and size and time caps, through
 * `fetchWithDeadline` (`ARCH-21b`): one retry on a 5xx, and each failed
 * attempt logged under a fixed target, never the address.
 */

import { captureLogger } from "@yourfriendaaron/capability/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isSpecialUseAddress, pinnedGet, PinnedFetchRefused } from "../src/protocol/client-metadata-fetch.js";
import type { PinnedFetchOptions, ResolvedAddress } from "../src/protocol/client-metadata-fetch.js";
import { LOOPBACK, PUBLIC_ADDRESS, json, startClientHost } from "./client-metadata-fixture.js";
import type { ClientHost } from "./client-metadata-fixture.js";

let host: ClientHost;

beforeAll(async () => {
  host = await startClientHost();
  host.routes.set("/doc.json", json({ ok: true }, { "cache-control": "max-age=60" }));
  host.routes.set("/vendor.json", (_req, res) => {
    res.writeHead(200, { "content-type": "application/vnd.example+json; charset=utf-8" }).end("{}");
  });
  host.routes.set("/redirect", (_req, res) => {
    res.writeHead(302, { location: "https://elsewhere.fixture.test/doc.json" }).end();
  });
  host.routes.set("/declared-big", (_req, res) => {
    res.writeHead(200, { "content-type": "application/json", "content-length": "9000" }).end("x".repeat(9000));
  });
  host.routes.set("/streamed-big", (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.write("[");
    for (let i = 0; i < 100; i += 1) res.write(`"${"x".repeat(100)}",`);
    res.end("0]");
  });
  host.routes.set("/slow", (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.write("{");
    setTimeout(() => res.end("}"), 2_000).unref();
  });
  host.routes.set("/text", (_req, res) => {
    res.writeHead(200, { "content-type": "text/html" }).end("<p>no</p>");
  });
  host.routes.set("/missing-type", (_req, res) => {
    res.writeHead(200).end("{}");
  });
  host.routes.set("/gone", (_req, res) => {
    res.writeHead(404, { "content-type": "application/json" }).end("{}");
  });
  let flakyCalls = 0;
  host.routes.set("/flaky", (_req, res) => {
    flakyCalls += 1;
    if (flakyCalls === 1) res.writeHead(503, { "content-type": "application/json" }).end("{}");
    else res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
  });
  host.routes.set("/down", (_req, res) => {
    res.writeHead(503, { "content-type": "application/json" }).end("{}");
  });
});

afterAll(async () => {
  await host.close();
});

function options(overrides: Partial<PinnedFetchOptions> = {}): PinnedFetchOptions {
  return {
    maxBytes: 5 * 1024,
    timeoutMs: 1_000,
    resolve: async () => [PUBLIC_ADDRESS],
    logger: captureLogger(),
    ca: host.ca,
    testDial: () => LOOPBACK,
    ...overrides,
  };
}

async function refusal(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    if (error instanceof PinnedFetchRefused) return error.reason;
    throw error;
  }
  throw new Error("expected a refusal");
}

describe("special-use addresses", () => {
  it("refuses private, loopback, link-local, shared, documentation, multicast and translation ranges", () => {
    for (const address of [
      "10.1.2.3",
      "172.16.0.1",
      "192.168.1.1",
      "127.0.0.1",
      "127.255.255.254",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "192.0.2.10",
      "198.51.100.1",
      "203.0.113.5",
      "198.18.0.1",
      "224.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "::ffff:127.0.0.1",
      "::ffff:10.0.0.1",
      "::127.0.0.1",
      "fe80::1",
      "fe80::1%eth0",
      "fc00::1",
      "fd12:3456::1",
      "fec0::1",
      "ff02::1",
      "2001:db8::1",
      "2002:7f00:1::",
      "64:ff9b::7f00:1",
      "64:ff9b:1::1",
      "100::1",
      "100:0:0:1::1",
      "3fff::1",
      "5f00::1",
      "2001::1",
      "not-an-address",
    ]) {
      expect(isSpecialUseAddress(address), address).toBe(true);
    }
  });

  it("accepts public addresses", () => {
    for (const address of ["93.184.215.14", "8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "2a00:1450:4001::1"]) {
      expect(isSpecialUseAddress(address), address).toBe(false);
    }
  });
});

describe("pinnedGet", () => {
  it("fetches a JSON document over the pinned connection and returns its cache header", async () => {
    const result = await pinnedGet(new URL(host.url("/doc.json")), options());
    expect(JSON.parse(result.body.toString("utf8"))).toEqual({ ok: true });
    expect(result.cacheControl).toBe("max-age=60");
  });

  it("accepts an application/*+json media type", async () => {
    const result = await pinnedGet(new URL(host.url("/vendor.json")), options());
    expect(result.body.toString("utf8")).toBe("{}");
  });

  it("refuses a URL that is not HTTPS before resolving it", async () => {
    let resolved = false;
    const reason = await refusal(
      pinnedGet(new URL("http://client.fixture.test/doc.json"), options({ resolve: async () => ((resolved = true), [PUBLIC_ADDRESS]) })),
    );
    expect(reason).toBe("not_https");
    expect(resolved).toBe(false);
  });

  it("refuses a host with any special-use answer, before any connection", async () => {
    const answers: ResolvedAddress[][] = [
      [{ address: "10.0.0.7", family: 4 }],
      [{ address: "127.0.0.1", family: 4 }],
      [{ address: "169.254.169.254", family: 4 }],
      [{ address: "::1", family: 6 }],
      [{ address: "fe80::1", family: 6 }],
      // One private answer among public ones is enough.
      [PUBLIC_ADDRESS, { address: "192.168.0.10", family: 4 }],
    ];
    for (const answer of answers) {
      const before = host.hits.length;
      const reason = await refusal(pinnedGet(new URL(host.url("/doc.json")), options({ resolve: async () => answer })));
      expect(reason, JSON.stringify(answer)).toBe("special_use_address");
      expect(host.hits.length).toBe(before);
    }
  });

  it("refuses an IP-literal host in a special-use range without resolving", async () => {
    let resolved = false;
    const resolve = async () => ((resolved = true), [PUBLIC_ADDRESS]);
    expect(await refusal(pinnedGet(new URL("https://127.0.0.1/doc.json"), options({ resolve })))).toBe("special_use_address");
    expect(await refusal(pinnedGet(new URL("https://[::1]/doc.json"), options({ resolve })))).toBe("special_use_address");
    expect(resolved).toBe(false);
  });

  it("resolves once and dials the address it approved", async () => {
    let resolutions = 0;
    const dialled: ResolvedAddress[] = [];
    await pinnedGet(
      new URL(host.url("/doc.json")),
      options({
        resolve: async () => {
          resolutions += 1;
          return [{ address: "2606:4700:4700::1111", family: 6 }, PUBLIC_ADDRESS];
        },
        testDial: (pinned) => {
          dialled.push(pinned);
          return LOOPBACK;
        },
      }),
    );
    expect(resolutions).toBe(1);
    // An IPv4 answer is preferred when there is one.
    expect(dialled).toEqual([PUBLIC_ADDRESS]);
  });

  it("refuses a resolution failure or an empty answer", async () => {
    const failing = async () => {
      throw new Error("ENOTFOUND");
    };
    expect(await refusal(pinnedGet(new URL(host.url("/doc.json")), options({ resolve: failing })))).toBe("resolve_failed");
    expect(await refusal(pinnedGet(new URL(host.url("/doc.json")), options({ resolve: async () => [] })))).toBe("resolve_failed");
  });

  it("refuses a certificate the trust anchors do not cover", async () => {
    const { ca: _fixtureCa, ...systemTrustOnly } = options();
    const reason = await refusal(pinnedGet(new URL(host.url("/doc.json")), systemTrustOnly));
    expect(reason).toBe("connect_failed");
  });

  it("never follows a redirect", async () => {
    expect(await refusal(pinnedGet(new URL(host.url("/redirect")), options()))).toBe("redirect");
  });

  it("refuses an oversize document, declared or streamed", async () => {
    expect(await refusal(pinnedGet(new URL(host.url("/declared-big")), options()))).toBe("oversize");
    expect(await refusal(pinnedGet(new URL(host.url("/streamed-big")), options()))).toBe("oversize");
  });

  it("refuses a document slower than the deadline", async () => {
    // real time: a real server stalls the document, and the case bounds the deadline's refusal well below the stall.
    const started = Date.now();
    expect(await refusal(pinnedGet(new URL(host.url("/slow")), options({ timeoutMs: 200 })))).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  it("refuses a resolution slower than the deadline", async () => {
    const hanging = () => new Promise<ResolvedAddress[]>((resolve) => setTimeout(() => resolve([PUBLIC_ADDRESS]), 1_000).unref());
    expect(await refusal(pinnedGet(new URL(host.url("/doc.json")), options({ timeoutMs: 100, resolve: hanging })))).toBe("timeout");
  });

  it("asks again once after a 5xx, logging the failed attempt under its fixed target", async () => {
    const logger = captureLogger();
    const result = await pinnedGet(new URL(host.url("/flaky")), options({ logger }));
    expect(JSON.parse(result.body.toString("utf8"))).toEqual({ ok: true });
    logger.expectEvent("outbound_call_failed", { method: "GET", target: "client_metadata", status: 503, will_retry: true });
    expect(JSON.stringify(logger.lines)).not.toContain(host.origin);
  });

  it("refuses a target that answers 5xx twice", async () => {
    const logger = captureLogger();
    expect(await refusal(pinnedGet(new URL(host.url("/down")), options({ logger })))).toBe("http_status");
    expect(logger.events("outbound_call_failed")).toHaveLength(2);
  });

  it("refuses a body that is not JSON, and a status other than 200", async () => {
    expect(await refusal(pinnedGet(new URL(host.url("/text")), options()))).toBe("content_type");
    expect(await refusal(pinnedGet(new URL(host.url("/missing-type")), options()))).toBe("content_type");
    expect(await refusal(pinnedGet(new URL(host.url("/gone")), options()))).toBe("http_status");
  });
});
