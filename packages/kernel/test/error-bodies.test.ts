/**
 * Every refusal the kernel app gives is a problem document (`ERR-06`,
 * `API-08`) under the response's own correlation id (`API-09`), except the
 * routes `NON_PROBLEM_ROUTES` names, each of which still answers with a body
 * of its kind. The case walks the router of a kernel declaring every area,
 * so a route mounted later is held without naming it here, and an entry no
 * refusal uses fails as stale.
 */

import { Registry, canonicalize, sha256Hex } from "@yourfriendaaron/capability";
import { afterEach, describe, expect, it } from "vitest";
import { createStaticCredential } from "../src/adapters/static-credential/credential.js";
import { declareKernelCapabilities } from "../src/capabilities/declare.js";
import { configureKernelComposition, resetKernelComposition } from "../src/composition.js";
import type { KernelDatabase } from "../src/db-client.js";
import { resetKernelIdentity } from "../src/identity/policy.js";
import { createClientSecretMac } from "../src/protocol/client-secret-mac.js";
import { createKernelRuntime } from "../src/runtime.js";
import { configureKernelSurfaces, resetKernelSurfaces } from "../src/surfaces/config.js";
import { LIVE_SCRIPT_PATH } from "../src/surfaces/feed.js";
import { NON_PROBLEM_ROUTES, createKernelApp } from "../src/surfaces/server.js";
import { countingLimiter, fixtureSurfacesConfig } from "./client-metadata-fixture.js";
import { ISSUER, configureFixtureIdentity } from "./identity-fixture.js";

const KEY = Buffer.alloc(32, 7);

/** An empty database: every read finds no row, as for an unknown client or a signed-out person. */
const NO_DATABASE = { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as KernelDatabase;

/** Every area declared and no sign-in leg, so a signed-out page answers with its own refusal. */
async function kernelApp() {
  configureFixtureIdentity();
  configureKernelSurfaces(fixtureSurfacesConfig(ISSUER));
  const stores = { freeze: { isFrozen: async () => false }, clientSecretMac: createClientSecretMac({ current: KEY }) };
  const scratch = new Registry();
  declareKernelCapabilities(stores, scratch);
  const digest = (await sha256Hex(canonicalize(scratch.serialize()))).slice(0, 12);
  configureKernelComposition({
    buildStamp: () => `a1b2c3d4.0f1e2d3c4b5a.${digest}`,
    signingKeyEncryptionKey: () => KEY,
    protocolStateSecret: () => KEY,
    clientSecretMacKeys: () => ({ current: KEY, previous: undefined }),
    trustedProxyHops: 0,
    database: () => ({ url: "postgresql://fixture:fixture@127.0.0.1:9/kernel", credential: createStaticCredential() }),
    capabilities: { registry: new Registry(), declare: (s, registry) => declareKernelCapabilities(s, registry) },
  });
  const runtime = await createKernelRuntime({ db: NO_DATABASE, logger: { internal: () => undefined } as never });
  // The authorization endpoint's rate window lives in PostgreSQL; this one admits every request.
  return createKernelApp({ ...runtime, protocol: { ...runtime.protocol, authorizeLimit: { limiter: countingLimiter(), trustedProxyHops: 0 } } });
}

afterEach(() => {
  resetKernelComposition();
  resetKernelSurfaces();
  resetKernelIdentity();
});

/** Refusals that are no route's ordinary answer, and a path no route matches. */
const EXTRA = [
  { method: "GET", path: "/no-such-route" },
  { method: "GET", path: "/fonts/not-a-font.woff2" },
  { method: "GET", path: LIVE_SCRIPT_PATH },
];

describe("the kernel's error answers (ERR-06, API-08, API-09)", () => {
  it("answers every refusal as a problem document unless NON_PROBLEM_ROUTES names its route", async () => {
    const app = await kernelApp();
    const exempt = new Map(NON_PROBLEM_ROUTES.map((route) => [`${route.method} ${route.path}`, route]));
    const requests = new Map<string, { method: string; path: string; route: string }>();
    for (const route of app.routes) {
      const method = route.method === "ALL" ? "GET" : route.method;
      const path = route.path.replace(/:[A-Za-z0-9_]+(\{[^}]*\})?\??/g, "x").replace(/\*/g, "x");
      requests.set(`${method} ${path}`, { method, path, route: route.path });
    }
    for (const extra of EXTRA) requests.set(`${extra.method} ${extra.path}`, { ...extra, route: extra.path });
    // A floor, so an empty router cannot pass.
    expect(requests.size).toBeGreaterThan(20);

    const breaches: string[] = [];
    const used = new Set<string>();
    let refusals = 0;
    for (const [label, request] of requests) {
      const response = await app.request(`${ISSUER}${request.path}`, { method: request.method });
      if (response.status < 400) continue;
      refusals += 1;
      const type = response.headers.get("content-type") ?? "";
      const text = await response.text();
      const key = `${request.method} ${request.route}`;
      const exemption = exempt.get(key);
      if (exemption !== undefined) {
        used.add(key);
        const expected = exemption.kind === "page" ? "text/html" : "application/json";
        if (text === "") breaches.push(`${label}: ${String(response.status)} exempt (${exemption.reason}) but bodyless`);
        if (!type.startsWith(expected)) breaches.push(`${label}: exempt as ${exemption.kind} but answered "${type}"`);
        else if (exemption.kind === "oauth" && typeof (JSON.parse(text) as { error?: unknown }).error !== "string") {
          breaches.push(`${label}: exempt as oauth but carries no error member`);
        }
        continue;
      }
      if (!type.startsWith("application/problem+json")) {
        breaches.push(`${label}: ${String(response.status)} content-type "${type}" body ${JSON.stringify(text.slice(0, 80))}`);
        continue;
      }
      const correlation = response.headers.get("x-correlation-id");
      if (correlation === null || correlation === "") breaches.push(`${label}: no x-correlation-id`);
      if (request.method === "HEAD") continue;
      const body = JSON.parse(text) as { status?: unknown; correlation_id?: unknown };
      if (body.status !== response.status) breaches.push(`${label}: body status ${String(body.status)} on a ${String(response.status)}`);
      if (body.correlation_id !== correlation) breaches.push(`${label}: body correlation_id differs from the header`);
    }
    expect(breaches).toEqual([]);
    // An entry no refusal used is stale.
    expect([...exempt.keys()].filter((key) => !used.has(key))).toEqual([]);
    expect(refusals).toBeGreaterThan(EXTRA.length);
  });

  it("is frozen, so an adopter's read cannot widen it", () => {
    expect(Object.isFrozen(NON_PROBLEM_ROUTES)).toBe(true);
    expect(NON_PROBLEM_ROUTES.every((route) => Object.isFrozen(route))).toBe(true);
  });
});
