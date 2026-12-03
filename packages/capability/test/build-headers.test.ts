/**
 * `API-20`, `ERR-14`. Every REST response names the running build (`AUD-06c`)
 * and the app's compatibility level (`CAP-14`), refusals included; a caller
 * below the level is refused `426 client_outdated` before authentication and
 * its handler never runs; a caller with no level is served.
 */
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { InvalidToken, Registry, createInvoker } from "../src/index.js";
import type { RestDeps } from "../src/surfaces/rest.js";
import { COMPAT_HEADER, BUILD_HEADER, CLIENT_COMPAT_HEADER, mountRest } from "../src/surfaces/rest.js";
import { checkBuildHeaders } from "../../conformance/src/build-headers.js";
import { descriptor, silentLogger, testContext, testPorts } from "./helpers.js";

/** A real `AUD-06c` shape: `<revision>.<lock>.<registry>`. */
const BUILD = { stamp: "9f2c8d1a4b7e.0c3f6a9d2b5e.8c1f4a7d0b3e", compat: 3 };

interface Spies {
  authenticated: number;
  handled: number;
}

function makeApp(args: {
  authenticate?: RestDeps["authenticate"];
  handler?: () => Promise<unknown>;
  build?: RestDeps["build"];
  level?: number;
  omitBuild?: boolean;
} = {}): { app: Hono; spies: Spies; registry: Registry } {
  const spies: Spies = { authenticated: 0, handled: 0 };
  const registry = new Registry();
  registry.setCompatLevel(args.level ?? BUILD.compat);
  registry.define(
    descriptor({
      handler: async () => {
        spies.handled += 1;
        return args.handler === undefined ? { firm: { id: "frm_01", name: "N" } } : args.handler();
      },
    }),
  );
  const { ports } = testPorts();
  const app = new Hono();
  mountRest(app, {
    logger: silentLogger,
    registry,
    invoke: createInvoker(ports),
    authenticate:
      args.authenticate ??
      (async () => {
        spies.authenticated += 1;
        return testContext();
      }),
    typeBaseUri: "https://acme.com/errors",
    newCorrelationId: () => "cor_minted",
    newRequestId: () => "req_01",
    ...(args.omitBuild === true ? ({} as { build: RestDeps["build"] }) : { build: args.build ?? BUILD }),
  });
  return { app, spies, registry };
}

const post = (app: Hono, headers: Record<string, string> = {}, body: unknown = { name: "N" }) =>
  app.request("/v1/firms", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

const expectBuildHeaders = (res: Response, build = BUILD): void => {
  expect(res.headers.get(BUILD_HEADER)).toBe(build.stamp);
  expect(res.headers.get(COMPAT_HEADER)).toBe(String(build.compat));
  const verdict = checkBuildHeaders({ answer: res, build });
  expect(verdict.ok, verdict.report).toBe(true);
};

describe("every REST response carries the build and the level (API-20)", () => {
  it.each<[string, Parameters<typeof makeApp>[0], (app: Hono) => Response | Promise<Response>, number]>([
    ["a success", {}, (app) => post(app), 201],
    ["a validation refusal", {}, (app) => post(app, {}, {}), 422],
    ["an authentication refusal", { authenticate: async () => Promise.reject(new InvalidToken()) }, (app) => post(app), 401],
    ["an unhandled throw", { authenticate: async () => Promise.reject(new Error("boom")) }, (app) => post(app), 500],
    ["a method not allowed", {}, (app) => app.request("/v1/firms"), 405],
    ["an unmatched route", {}, (app) => app.request("/v1/nowhere"), 404],
  ])("%s", async (_label, args, send, status) => {
    const { app } = makeApp(args);
    const res = await send(app);
    expect(res.status).toBe(status);
    expectBuildHeaders(res);
  });

  it("refuses an outdated method with 426, not 405", async () => {
    const { app } = makeApp();
    const res = await app.request("/v1/firms", { headers: { [CLIENT_COMPAT_HEADER]: "2" } });
    expect(res.status).toBe(426);
    expectBuildHeaders(res);
    expect(await res.json()).toMatchObject({ code: "client_outdated", status: 426 });
  });

  it("refuses an outdated unmatched path with 426, not 404", async () => {
    const { app } = makeApp();
    const res = await app.request("/v1/nowhere", { headers: { [CLIENT_COMPAT_HEADER]: "2" } });
    expect(res.status).toBe(426);
    expectBuildHeaders(res);
    expect(await res.json()).toMatchObject({ code: "client_outdated", status: 426 });
  });

  it("the 426 refusal itself", async () => {
    const { app } = makeApp();
    const res = await post(app, { [CLIENT_COMPAT_HEADER]: "2" });
    expect(res.status).toBe(426);
    expectBuildHeaders(res);
    const envelope = (await res.clone().json()) as unknown;
    const verdict = checkBuildHeaders({ answer: res, build: BUILD, clientCompat: "2", envelope });
    expect(verdict.ok, verdict.report).toBe(true);
  });
});

describe("an outdated client is refused before authentication (ERR-14)", () => {
  it("refuses 426 client_outdated, names the server's level and never runs the handler", async () => {
    const { app, spies } = makeApp();
    const res = await post(app, { [CLIENT_COMPAT_HEADER]: "2" });
    expect(res.status).toBe(426);
    const body = (await res.json()) as { code: string; detail: string; status: number };
    expect(body.code).toBe("client_outdated");
    expect(body.status).toBe(426);
    expect(body.detail).toContain("3");
    expect(spies.authenticated).toBe(0);
    expect(spies.handled).toBe(0);
  });

  it.each<[string, Record<string, string>]>([
    ["at the server's level", { [CLIENT_COMPAT_HEADER]: "3" }],
    ["above the server's level", { [CLIENT_COMPAT_HEADER]: "4" }],
    ["with no level (curl, MCP, CLI, another app)", {}],
    // A level that is not a decimal integer is served rather than guessed.
    ["with an empty level", { [CLIENT_COMPAT_HEADER]: "" }],
    ["with a level of 2x", { [CLIENT_COMPAT_HEADER]: "2x" }],
    ["with a level of two", { [CLIENT_COMPAT_HEADER]: "two" }],
    ["with a level of -1", { [CLIENT_COMPAT_HEADER]: "-1" }],
    // The client build stamp does not decide the level.
    ["with only an old client build stamp", { "Actionspace-Client-Build": "0.0.0" }],
  ])("serves a caller %s", async (_label, headers) => {
    const { app, spies } = makeApp();
    const res = await post(app, headers);
    expect(res.status).toBe(201);
    expect(spies.handled).toBe(1);
  });

  it("refuses a composition whose level is not a positive integer", () => {
    expect(() => makeApp({ build: { ...BUILD, compat: 0 } })).toThrow(/positive integer/);
  });

  it("refuses a build level that disagrees with the registry's compat_level", () => {
    expect(() => makeApp({ level: 4, build: { ...BUILD, compat: 3 } })).toThrow(/disagrees/);
  });

  it("takes the level from the registry when the build names only its stamp", async () => {
    const { app } = makeApp({ level: 5, build: { stamp: BUILD.stamp } });
    const res = await post(app);
    expect(res.status).toBe(201);
    expect(res.headers.get(BUILD_HEADER)).toBe(BUILD.stamp);
    expect(res.headers.get(COMPAT_HEADER)).toBe("5");
  });

  it("keeps the header and the 426 threshold at the level read at mount", async () => {
    const registry = new Registry();
    registry.define(descriptor());
    const { ports } = testPorts();
    const app = new Hono();
    mountRest(app, {
      logger: silentLogger,
      registry,
      invoke: createInvoker(ports),
      authenticate: async () => testContext(),
      typeBaseUri: "https://acme.com/errors",
      newCorrelationId: () => "cor_minted",
      newRequestId: () => "req_01",
      build: { stamp: BUILD.stamp },
    });
    // The level moves after the surface mounted; both answers still name level 1.
    registry.setCompatLevel(4);
    const served = await post(app, { [CLIENT_COMPAT_HEADER]: "3" });
    expect(served.status).toBe(201);
    expect(served.headers.get(COMPAT_HEADER)).toBe("1");

    const refused = await post(app, { [CLIENT_COMPAT_HEADER]: "0" });
    expect(refused.status).toBe(426);
    expect(refused.headers.get(COMPAT_HEADER)).toBe("1");
    expect(await refused.json()).toMatchObject({ code: "client_outdated", detail: expect.stringContaining("1") });
  });

  it("refuses a composition with no build rather than serving without the headers", () => {
    expect(() => makeApp({ omitBuild: true })).toThrow(/build is required/);
  });
});
