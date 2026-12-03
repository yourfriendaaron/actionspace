/**
 * The invite form's people directory (`people-directory-admin.ts`,
 * `search_people_directory`): the search route answers only an administrator
 * on the kernel's own page, needs two characters, caps what it answers,
 * degrades a failed or slow directory to an empty list without the query in
 * any log line, and the page offers the suggestions only with a directory
 * configured. The search runs through the kernel's real registry and
 * pipeline; the people reads the page makes are scripted.
 */

import { Registry, createInvoker } from "@yourfriendaaron/capability";
import type { AuthzContext, RegisteredCapability } from "@yourfriendaaron/capability";
import { buildAuthzContext, captureLogger, memoryRuntimePorts } from "@yourfriendaaron/capability/testing";
import type { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { declareKernelCapabilities } from "../src/capabilities/declare.js";
import type { SqlClient } from "../src/db-client.js";
import { authorizationApps } from "../src/domain/authorization.js";
import { searchPeopleDirectory } from "../src/domain/people-directory.js";
import type { PeopleDirectory, PeopleDirectoryEntry } from "../src/domain/people-directory.js";
import { kernelIdentity, resetKernelIdentity } from "../src/identity/policy.js";
import { ADMIN_PAGE_SCOPES } from "../src/identity/scopes.js";
import { KERNEL_LOG_EVENTS } from "../src/log-events.js";
import { createClientSecretMac } from "../src/protocol/client-secret-mac.js";
import { authorizationAdminApp } from "../src/surfaces/authorization-admin.js";
import { AUTHORIZATION_ACTIONS, AUTHORIZATION_PAGE_PATH, DIRECTORY_SCRIPT_PATH, DIRECTORY_SEARCH_PATH } from "../src/surfaces/authorization-page.js";
import type { AuthorizationView } from "../src/surfaces/authorization-page.js";
import { configureKernelSurfaces, resetKernelSurfaces } from "../src/surfaces/config.js";
import { fixtureSurfacesConfig } from "./client-metadata-fixture.js";
import { ISSUER, MANIFEST, NOTES_APP, configureFixtureIdentity } from "./identity-fixture.js";

const NOW = new Date("2026-11-08T12:00:00.000Z");
const ADMIN = "usr_01K5AAAAAAAAAAAAAAAAAAAAAA";
const QUERY = "nickq";

const NICK: PeopleDirectoryEntry = { name: "Nick Example", address: "nick@fixture.test" };

/** A directory over `people`, recording each query it was asked. */
function directory(people: readonly PeopleDirectoryEntry[], asked: string[] = []): PeopleDirectory {
  return {
    provider: "test-directory",
    search: async (text, { limit }) => {
      asked.push(text);
      return people.slice(0, limit);
    },
  };
}

/** The audit tables the pipeline stages into; any other statement is a test failure. */
const client: SqlClient = {
  query: async (text) => {
    if (text.includes("kernel.audit_chain_head")) return { rows: [{ head_seq: 0, head_hash: "0".repeat(64) }] };
    if (text.includes("kernel.audit_seq")) return { rows: [{ seq: 1 }] };
    if (text.includes("kernel.audit_log")) return { rows: [] };
    throw new Error(`no statement expected: ${text}`);
  },
};

function context(scopes: readonly string[]): AuthzContext {
  return buildAuthzContext({
    principal: { sub: ADMIN, type: "user" },
    acting_for: { sub: ADMIN, type: "user" },
    roles: scopes.length === 0 ? [] : ["kernel.admin"],
    scopes: [...scopes],
    claims: "fresh",
    token: { jti: "jti-admin", iss: ISSUER, aud: ISSUER, exp: 4102444800 },
  }) as unknown as AuthzContext;
}

function listing(): AuthorizationView {
  return { apps: authorizationApps(kernelIdentity().apps), people: [], invited: [], waiting: [], removed: [] };
}

interface Called {
  readonly name: string;
  readonly input: unknown;
}

interface HarnessOptions {
  /** The configured directory; absent, none is. */
  directory?: PeopleDirectory;
  /** The session's scopes; an administrator's when absent. */
  scopes?: readonly string[];
}

function harness(options: HarnessOptions = {}) {
  const calls: Called[] = [];
  const log = captureLogger({ events: KERNEL_LOG_EVENTS });
  const registry = new Registry();
  const configured = options.directory;
  declareKernelCapabilities(
    {
      freeze: { isFrozen: async () => false },
      clientSecretMac: createClientSecretMac({ current: Buffer.alloc(32) }),
      inviteEmailDomain: () => "fixture.test",
      peopleDirectory: () => configured,
      logger: log,
    },
    registry,
  );
  const runtime = memoryRuntimePorts({ app: "kernel", now: () => NOW });
  const invoke = createInvoker({
    ...runtime.ports,
    handles: {
      begin: async ({ domain, read_only }) => ({ domain, read_only, handle: client, commit: async () => undefined, rollback: async () => undefined }),
    },
  });
  const scripted = new Set(["list_authorization", "invite_user", "read_audit_feed"]);
  const app: Hono = authorizationAdminApp({
    registry: { get: (name: string) => (scripted.has(name) ? ({ name } as RegisteredCapability) : registry.get(name)) } as Registry,
    invoke: (async (capability: RegisteredCapability, input: unknown, ctx: AuthzContext, meta: unknown) => {
      calls.push({ name: capability.name, input });
      if (capability.name === "list_authorization") return listing();
      if (capability.name === "read_audit_feed") return { rows: [] };
      if (capability.name === "invite_user") return { outcome: "invited", invite_id: "inv_new" };
      return invoke(capability, input, ctx, meta as never);
    }) as never,
    authenticate: async () => context(options.scopes ?? ADMIN_PAGE_SCOPES),
    origin: ISSUER,
    today: () => "2026-11-08",
    typeBaseUri: "https://errors.fixture.test",
    newCorrelationId: () => "cor_directory",
    newRequestId: () => "req_directory",
    logger: log,
    inviteEmailDomain: () => "fixture.test",
    peopleDirectory: () => configured !== undefined,
  });
  return { app, calls, log, audit: runtime.memory.rows };
}

function search(app: Hono, q: string, headers: Record<string, string> = { "sec-fetch-site": "same-origin" }) {
  return app.request(new URL(`${DIRECTORY_SEARCH_PATH}?q=${encodeURIComponent(q)}`, ISSUER).toString(), { headers });
}

beforeEach(() => {
  configureFixtureIdentity({ apps: [NOTES_APP], manifest: () => ({ ...MANIFEST, environment: "local" }) });
  configureKernelSurfaces(fixtureSurfacesConfig(ISSUER));
});

afterEach(() => {
  resetKernelSurfaces();
  resetKernelIdentity();
});

describe("the people directory search", () => {
  it("answers an administrator each match as a name and an address, and audits the read without the query", async () => {
    const asked: string[] = [];
    const { app, audit } = harness({ directory: directory([NICK], asked) });
    const response = await search(app, ` ${QUERY} `);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toEqual({ people: [{ name: "Nick Example", address: "nick@fixture.test" }], degraded: false });
    expect(asked).toEqual([QUERY]);
    const rows = audit.filter((row) => row.action === "kernel.search_people_directory");
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(QUERY);
  });

  it("answers 404 to a session that may not invite, as with no directory, and never asks the directory", async () => {
    const asked: string[] = [];
    const refused = await search(harness({ directory: directory([NICK], asked), scopes: [] }).app, QUERY);
    expect(refused.status).toBe(404);
    expect(asked).toEqual([]);
    const none = await search(harness().app, QUERY);
    expect(none.status).toBe(404);
    expect(await refused.text()).not.toContain("Nick");
  });

  it("answers 404 to another site before the directory is asked", async () => {
    const asked: string[] = [];
    const { app } = harness({ directory: directory([NICK], asked) });
    expect((await search(app, QUERY, { "sec-fetch-site": "cross-site" })).status).toBe(404);
    expect((await search(app, QUERY, { origin: "https://elsewhere.test" })).status).toBe(404);
    expect(asked).toEqual([]);
  });

  it("refuses a query under two characters", async () => {
    const asked: string[] = [];
    const { app } = harness({ directory: directory([NICK], asked) });
    expect((await search(app, "n")).status).toBe(422);
    expect((await search(app, " n ")).status).toBe(422);
    expect(asked).toEqual([]);
  });

  it("answers at most ten people, only on the invite domain, each address lowercased once", async () => {
    const many = Array.from({ length: 15 }, (_, index) => ({ name: `Person ${index}`, address: `person${index}@fixture.test` }));
    const others = [{ name: "Elsewhere", address: "out@elsewhere.test" }, { name: "Nick Again", address: "NICK@fixture.test" }, NICK];
    const capped = (await (await search(harness({ directory: directory(many) }).app, QUERY)).json()) as { people: unknown[] };
    expect(capped.people).toHaveLength(10);
    const filtered = (await (await search(harness({ directory: directory(others) }).app, QUERY)).json()) as { people: unknown[] };
    expect(filtered.people).toEqual([{ name: "Nick Again", address: "nick@fixture.test" }]);
  });

  it("degrades a directory that throws to an empty answer, logging one line without the query", async () => {
    const failing: PeopleDirectory = {
      provider: "test-directory",
      search: async (text) => {
        throw new Error(`directory down while asked ${text}`);
      },
    };
    const { app, log } = harness({ directory: failing });
    const response = await search(app, QUERY);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ people: [], degraded: true });
    expect(log.events("connector_call_failed").map((line) => line.fields)).toEqual([
      expect.objectContaining({ provider: "test-directory", operation: "search", error_code: "threw", will_retry: false, correlation_id: "cor_directory" }),
    ]);
    expect(log.lines.filter((line) => line.uncatalogued)).toEqual([]);
    expect(JSON.stringify(log.lines)).not.toContain(QUERY);
  });

  it("degrades a directory that does not answer in time, and aborts its call", async () => {
    let aborted = false;
    const slow: PeopleDirectory = {
      provider: "test-directory",
      search: (_text, { signal }) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            aborted = true;
            resolve([NICK]);
          });
        }),
    };
    await expect(searchPeopleDirectory(slow, { text: QUERY, domain: "fixture.test", timeoutMs: 20 })).resolves.toEqual({
      people: [],
      degraded: true,
      reason: "timed_out",
    });
    expect(aborted).toBe(true);
  });

  it("serves its script only to a signed-in session, as JavaScript", async () => {
    const { app } = harness({ directory: directory([NICK]) });
    const response = await app.request(new URL(DIRECTORY_SCRIPT_PATH, ISSUER).toString());
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/javascript");
    expect(await response.text()).toContain("data-directory-src");
  });
});

describe("the invite form with a people directory", () => {
  it("suggests from the directory only when one is configured, under a policy that lets the page read it", async () => {
    const on = await harness({ directory: directory([NICK]) }).app.request(new URL(AUTHORIZATION_PAGE_PATH, ISSUER).toString());
    const html = await on.text();
    expect(html).toContain('list="invite-people"');
    expect(html).toContain(`data-directory-src="${DIRECTORY_SEARCH_PATH}"`);
    expect(html).toContain('<datalist id="invite-people">');
    expect(html).toContain(`<script src="${DIRECTORY_SCRIPT_PATH}" defer="">`);
    expect(on.headers.get("content-security-policy")).toContain("connect-src 'self'");

    const off = await harness().app.request(new URL(AUTHORIZATION_PAGE_PATH, ISSUER).toString());
    const plain = await off.text();
    expect(plain).toContain('type="email"');
    expect(plain).not.toContain("invite-people");
    expect(plain).not.toContain(DIRECTORY_SCRIPT_PATH);
    expect(off.headers.get("content-security-policy")).not.toContain("connect-src");
  });

  it("sends the picked name with the invite, and an address typed with no pick without one", async () => {
    const { app, calls } = harness({ directory: directory([NICK]) });
    const post = (fields: Record<string, string>) =>
      app.request(new URL(AUTHORIZATION_ACTIONS.invite, ISSUER).toString(), {
        method: "POST",
        headers: { origin: ISSUER, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(fields).toString(),
      });
    expect((await post({ email: "nick@fixture.test", role: "notes.user", display_name: "Nick Example" })).status).toBe(303);
    expect((await post({ email: "typed@fixture.test", role: "notes.user", display_name: "" })).status).toBe(303);
    expect(calls.filter((call) => call.name === "invite_user").map((call) => call.input)).toEqual([
      { email: "nick@fixture.test", app: "notes", role: "notes.user", display_name: "Nick Example" },
      { email: "typed@fixture.test", app: "notes", role: "notes.user" },
    ]);
  });
});
