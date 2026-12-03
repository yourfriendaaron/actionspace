/**
 * Authorization's routes (`authorization-admin.ts`): every app a column of
 * one matrix, a change per cell that refuses a stale form (`409`), a
 * cross-site form (`403`) and a kernel administrator (`403`), a removal that
 * asks first, a person's page, and the refusal on every route for a session
 * without the admin scope.
 *
 * The people reads and changes are scripted, so each test states the listing
 * the page renders and the call it makes. The Screens section runs through the
 * kernel's real registry and pipeline over an in-memory SQL client, so the
 * grant row each display capability writes and its audit row are proved here.
 */

import { Forbidden, InternalError, NotFound, Registry, createInvoker, securityHeaders } from "@yourfriendaaron/capability";
import type { AuthzContext, RegisteredCapability } from "@yourfriendaaron/capability";
import { buildAuthzContext, captureLogger, memoryRuntimePorts } from "@yourfriendaaron/capability/testing";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { declareKernelCapabilities } from "../src/capabilities/declare.js";
import type { SqlClient } from "../src/db-client.js";
import { authorizationApps } from "../src/domain/authorization.js";
import { kernelIdentity, resetKernelIdentity } from "../src/identity/policy.js";
import { ADMIN_PAGE_SCOPES } from "../src/identity/scopes.js";
import type { KernelAppDefinition } from "../src/identity/app-definition.js";
import { KERNEL_LOG_EVENTS } from "../src/log-events.js";
import { createClientSecretMac } from "../src/protocol/client-secret-mac.js";
import { configureKernelSurfaces, resetKernelSurfaces } from "../src/surfaces/config.js";
import { authorizationAdminApp } from "../src/surfaces/authorization-admin.js";
import {
  AUTHORIZATION_ACTIONS,
  AUTHORIZATION_PAGE_PATH,
  cellRevision,
  cellRevisionField,
  cellRoleField,
  heldRole,
  personPath,
  screenRevision,
} from "../src/surfaces/authorization-page.js";
import type { AuthorizationView, PersonAuthorizationView } from "../src/surfaces/authorization-page.js";
import { fixtureSurfacesConfig } from "./client-metadata-fixture.js";
import { ISSUER, MANIFEST, NOTES_APP, configureFixtureIdentity } from "./identity-fixture.js";

const NOW = new Date("2026-10-21T12:00:00.000Z");
const TODAY = "2026-10-21";
const ADMIN = "usr_01K5AAAAAAAAAAAAAAAAAAAAAA";
const ALICE = "usr_01K5ALICEAAAAAAAAAAAAAAAAA";
const BOB = "usr_01K5BOBAAAAAAAAAAAAAAAAAAA";
const CAROL = "usr_01K5CAROLAAAAAAAAAAAAAAAAA";
const ERIN = "usr_01K5ERINAAAAAAAAAAAAAAAAAA";
const OFFICE = "dsp_01K5AAAAAAAAAAAAAAAAAAAAAA";
const LOBBY = "dsp_01K5BBBBBBBBBBBBBBBBBBBBBB";
const WALL = "dsp_01K5CCCCCCCCCCCCCCCCCCCCCC";
const APP_AUDIENCE = "https://app.fixture.test";

/** A second app, so the matrix has two columns and a role reads from its description. */
const CALENDAR_APP: KernelAppDefinition = {
  name: "calendar",
  label: "Calendar",
  scopes: ["calendar:read"],
  ordinaryCeiling: ["calendar:read"],
  roles: [{ name: "calendar.viewer", label: "calendar viewer", description: "Reads every team calendar." }],
};

type Row = Record<string, unknown>;

interface FakeKernelDatabase {
  readonly client: SqlClient;
  readonly grants: Map<string, Row>;
}

/** The display and role tables the display grant path reads, and the audit tables the pipeline stages into. */
function fakeKernelDatabase(seeded: boolean): FakeKernelDatabase {
  const display = (id: string, name: string, app: string, audience: string): Row => ({
    id,
    name,
    app_id: `app_${app}`,
    app_name: app,
    audience,
    created_by: ADMIN,
    created_at: NOW,
    suspended_at: null,
    revoked_at: null,
  });
  const displays: Row[] = [
    display(OFFICE, "Office wall", "notes", APP_AUDIENCE),
    display(LOBBY, "Lobby", "notes", APP_AUDIENCE),
    display(WALL, "Calendar wall", "calendar", "https://calendar.fixture.test"),
  ];
  const roles: Row[] = [
    { id: "role_notes_user", app_id: "app_notes", name: "notes.user", default_scopes: ["notes:read"] },
    { id: "role_calendar_viewer", app_id: "app_calendar", name: "calendar.viewer", default_scopes: ["calendar:read"] },
  ];
  const grants = new Map<string, Row>();
  const key = (displayId: string, appId: string, roleId: string): string => `${displayId}:${appId}:${roleId}`;
  if (seeded) grants.set(key(LOBBY, "app_notes", "role_notes_user"), { granted_at: NOW });

  const result = (rows: Row[], rowCount?: number): { rows: Row[] } =>
    rowCount === undefined ? { rows } : Object.assign({ rows }, { rowCount });

  const client: SqlClient = {
    query: async (text, values = []) => {
      const sql = text.replace(/\s+/g, " ").trim();
      const value = (index: number): string => String(values[index]);

      if (sql.includes("kernel.audit_chain_head")) return { rows: [{ head_seq: 0, head_hash: "0".repeat(64) }] };
      if (sql.includes("kernel.audit_seq")) return { rows: [{ seq: 1 }] };
      if (sql.includes("kernel.audit_log")) return { rows: [] };

      if (sql.includes("kernel.display_app_role")) {
        if (sql.startsWith("INSERT")) {
          const grantKey = key(value(0), value(1), value(2));
          if (grants.has(grantKey)) return result([], 0);
          grants.set(grantKey, { granted_by: value(3), granted_at: value(4) });
          return result([], 1);
        }
        if (sql.startsWith("DELETE")) {
          return result([], grants.delete(key(value(0), value(1), value(2))) ? 1 : 0);
        }
        if (sql.startsWith("SELECT 1")) {
          return { rows: grants.has(key(value(0), value(1), value(2))) ? [{ ok: 1 }] : [] };
        }
        return {
          rows: [...grants.entries()]
            .filter(([grantKey]) => grantKey.startsWith(`${value(0)}:`))
            .map(([grantKey, grant]) => {
              const [display_id, app_id, role_id] = grantKey.split(":");
              const role = roles.find((candidate) => candidate["id"] === role_id);
              return {
                display_id,
                app_id,
                role_id,
                role_name: role?.["name"],
                default_scopes: role?.["default_scopes"],
                granted_by: grant["granted_by"],
                granted_at: grant["granted_at"],
              };
            }),
        };
      }

      if (sql.includes("kernel.display")) {
        return { rows: sql.includes("WHERE d.id = $1") ? displays.filter((row) => row["id"] === value(0)) : displays };
      }

      if (sql.includes("kernel.role")) {
        return { rows: roles.filter((row) => row["name"] === value(1)) };
      }

      throw new Error(`fake kernel database: no answer for ${sql}`);
    },
  };
  return { client, grants };
}

function adminContext(): AuthzContext {
  return buildAuthzContext({
    principal: { sub: ADMIN, type: "user" },
    acting_for: { sub: ADMIN, type: "user" },
    roles: ["kernel.admin"],
    scopes: [...ADMIN_PAGE_SCOPES],
    claims: "fresh",
    token: { jti: "jti-admin", iss: ISSUER, aud: ISSUER, exp: 4102444800 },
  }) as unknown as AuthzContext;
}

/** The listing the scripted `list_authorization` answers: an admin, a person per list, and a name that is markup. */
function listing(): AuthorizationView {
  const person = (subject: string, email: string, extra: Partial<AuthorizationView["people"][number]> = {}) => ({
    subject,
    email,
    first_sign_in_at: "2026-10-01T09:00:00.000Z",
    last_sign_in_at: "2026-10-20T09:00:00.000Z",
    kernel_admin: false,
    kernel_roles: [],
    roles: [],
    access_version: `ver_${subject.slice(-6)}`,
    ...extra,
  });
  return {
    apps: authorizationApps(kernelIdentity().apps),
    people: [
      person(ADMIN, "admin@fixture.test", { display_name: "Ada Admin", kernel_admin: true }),
      person(ALICE, "alice@fixture.test", {
        display_name: "<b>Alice</b>",
        kernel_roles: ["kernel.agent_sponsor"],
        roles: [
          { app: "notes", role: "notes.user", grant_id: "grt_alice_notes", granted_by: ADMIN, granted_by_label: "Ada Admin", granted_at: "2026-10-02T09:00:00.000Z" },
        ],
      }),
      person(BOB, "bob@fixture.test"),
      person(CAROL, "carol@fixture.test"),
      // Holds a role an automatic grant (`AUTHZ-14`) gave at sign-in.
      person(ERIN, "erin@fixture.test", {
        roles: [
          { app: "notes", role: "notes.user", grant_id: "grt_erin_notes", granted_by: "automatic:notes.user", granted_at: "2026-10-03T09:00:00.000Z" },
        ],
      }),
    ],
    invited: [
      { invite_id: "inv_dave", email: "dave@fixture.test", app: "calendar", role: "calendar.viewer", invited_by: ADMIN, invited_at: "2026-10-19T09:00:00.000Z" },
      // An invite held for someone the kernel already holds, as a first sign-in by identity assertion could leave one.
      ERIN_INVITE,
      // And one to an app Erin already holds a role in.
      { ...ERIN_INVITE, invite_id: "inv_erin_notes", app: "notes", role: "notes.user" },
      // And one for a kernel administrator, whose cells are read-only.
      { ...ERIN_INVITE, invite_id: "inv_admin", email: "admin@fixture.test" },
    ],
    waiting: [{ subject: BOB, email: "bob@fixture.test", app: "calendar", signed_in_at: "2026-10-20T10:00:00.000Z" }],
    removed: [
      { subject: CAROL, email: "carol@fixture.test", app: "notes", removed_by: ADMIN, removed_by_label: "Ada Admin", removed_at: "2026-10-18T09:00:00.000Z" },
    ],
  };
}

/** Erin's pending invite to calendar, though the kernel holds Erin. */
const ERIN_INVITE = {
  invite_id: "inv_erin",
  email: "erin@fixture.test",
  app: "calendar",
  role: "calendar.viewer",
  invited_by: ADMIN,
  invited_at: "2026-10-19T10:00:00.000Z",
};

/** Alice's page, as `read_person_authorization` answers it. */
function alicePage(): PersonAuthorizationView {
  const all = listing();
  return {
    apps: all.apps,
    person: all.people.find((row) => row.subject === ALICE)!,
    invited: [],
    waiting: [],
    removed: [],
    sign_ins: [{ app: "notes", at: "2026-10-20T09:00:00.000Z" }],
  };
}

/** The people capabilities the test scripts; every other call runs through the real pipeline. */
const SCRIPTED = new Set([
  "list_authorization",
  "read_person_authorization",
  "read_audit_feed",
  "invite_user",
  "cancel_invite",
  "dismiss_access_request",
  "set_app_role",
  "remove_all_access",
  "end_person_sessions",
]);

interface Called {
  readonly name: string;
  readonly input: unknown;
}

interface Harness {
  readonly app: Hono;
  readonly db: FakeKernelDatabase;
  readonly rows: ReturnType<typeof memoryRuntimePorts>["memory"]["rows"];
  readonly calls: Called[];
  readonly log: ReturnType<typeof captureLogger>;
}

interface HarnessOptions {
  seeded?: boolean;
  /** What `list_displays` throws, when it fails. */
  screensFailure?: unknown;
  /** What every capability throws: the pipeline refusing the session. */
  everything?: unknown;
  /** What `set_app_role` answers. */
  setOutcome?: "granted" | "changed" | "removed" | "unchanged";
  /** The invite domain; `null` leaves it unset. */
  domain?: string | null;
  /** Whether the identity provider proves a fresh login after a cut-off (`IDN-10a`). */
  freshLogin?: boolean;
}

function harness(options: HarnessOptions = {}): Harness {
  const db = fakeKernelDatabase(options.seeded ?? false);
  const calls: Called[] = [];
  const log = captureLogger({ events: KERNEL_LOG_EVENTS });
  const registry = new Registry();
  declareKernelCapabilities(
    { freeze: { isFrozen: async () => false }, clientSecretMac: createClientSecretMac({ current: Buffer.alloc(32) }) },
    registry,
  );
  const runtime = memoryRuntimePorts({ app: "kernel", now: () => NOW });
  const invoke = createInvoker({
    ...runtime.ports,
    handles: {
      begin: async ({ domain, read_only }) => ({
        domain,
        read_only,
        handle: db.client,
        commit: async () => undefined,
        rollback: async () => undefined,
      }),
    },
  });
  const app = authorizationAdminApp({
    registry: {
      get: (name: string) => (SCRIPTED.has(name) ? ({ name } as RegisteredCapability) : registry.get(name)),
    } as Registry,
    invoke: (async (capability: RegisteredCapability, input: unknown, ctx: AuthzContext, meta: unknown) => {
      calls.push({ name: capability.name, input });
      if (options.everything !== undefined) throw options.everything;
      switch (capability.name) {
        case "list_authorization":
          return listing();
        case "read_person_authorization":
          if ((input as { subject: string }).subject === ADMIN) {
            const page = alicePage();
            return { ...page, person: { ...page.person, subject: ADMIN, display_name: "Ada Admin", kernel_admin: true } };
          }
          if ((input as { subject: string }).subject === ERIN) {
            return { ...alicePage(), person: listing().people.find((row) => row.subject === ERIN)!, invited: [ERIN_INVITE] };
          }
          if ((input as { subject: string }).subject !== ALICE) throw new NotFound("kernel.user", "unknown");
          return alicePage();
        case "read_audit_feed":
          return { rows: [] };
        case "set_app_role":
          return { outcome: options.setOutcome ?? "changed", revoked_grant_ids: [] };
        case "invite_user":
          return { outcome: "granted", invite_id: "inv_new", grant_id: "grt_new" };
        case "cancel_invite":
          return { outcome: "cancelled", invite_id: "inv_dave" };
        case "dismiss_access_request":
          return { outcome: "dismissed" };
        case "remove_all_access":
          return { apps: ["notes"], revoked_grant_ids: ["grt_alice_notes"], cancelled_invite_ids: [], families_ended: 1 };
        case "end_person_sessions":
          return { sessions_ended_at: "2026-03-02T09:00:00.000Z", families_ended: 2 };
      }
      if (capability.name === "list_displays" && options.screensFailure !== undefined) throw options.screensFailure;
      return invoke(capability, input, ctx, meta as never);
    }) as never,
    authenticate: async () => adminContext(),
    origin: ISSUER,
    today: () => TODAY,
    typeBaseUri: "https://errors.fixture.test",
    newCorrelationId: () => "cor_authorization",
    newRequestId: () => "req_authorization",
    trustedProxyHops: 1,
    logger: log,
    inviteEmailDomain: () => (options.domain === null ? undefined : (options.domain ?? "fixture.test")),
    freshLogin: () => options.freshLogin === true,
  });
  return { app, db, rows: runtime.memory.rows, calls, log };
}

function post(app: Hono, path: string, fields: Record<string, string>, origin: string = ISSUER) {
  return app.request(new URL(path, ISSUER).toString(), {
    method: "POST",
    headers: { origin, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
}

function get(app: Hono, path: string) {
  return app.request(new URL(path, ISSUER).toString());
}

function called(calls: Called[], name: string): Called[] {
  return calls.filter((call) => call.name === name);
}

/** A person's row form as the page posts it: every cell's role as loaded, then the cells the admin changed. */
function row(subject: string, changed: Record<string, string> = {}, extra: Record<string, string> = {}): Record<string, string> {
  const person = listing().people.find((candidate) => candidate.subject === subject)!;
  const fields: Record<string, string> = { subject, return: "page" };
  for (const app of ["notes", "calendar"]) {
    fields[cellRoleField(app)] = changed[app] ?? heldRole(person, app);
    fields[cellRevisionField(app)] = cellRevision(listing(), subject, app);
  }
  return { ...fields, ...extra };
}

/** Alice's row with the given cells changed. */
function aliceRow(changed: Record<string, string> = {}, extra: Record<string, string> = {}): Record<string, string> {
  return row(ALICE, changed, extra);
}

/** The one Screens row for a display, so an assertion cannot be satisfied by another row. */
function screenRow(html: string, displayId: string): string {
  const start = html.indexOf(`data-display-id="${displayId}"`);
  expect(start, `no row for ${displayId}`).toBeGreaterThanOrEqual(0);
  return html.slice(start, html.indexOf("</tr>", start));
}

/** That row's role cell, which is the grant's visible state. */
function roleCell(row: string, displayId: string): string {
  const start = row.indexOf(`data-screen-role="${displayId}"`);
  expect(start, `no role cell for ${displayId}`).toBeGreaterThanOrEqual(0);
  return row.slice(start, row.indexOf("</td>", start));
}

beforeEach(() => {
  configureFixtureIdentity({ apps: [NOTES_APP, CALENDAR_APP], manifest: () => ({ ...MANIFEST, environment: "local" }) });
  configureKernelSurfaces(fixtureSurfacesConfig(ISSUER));
});

afterEach(() => {
  resetKernelSurfaces();
  resetKernelIdentity();
});

describe("the Authorization page", () => {
  it("shows every app as a column, each list, the roles in words, and escapes what people named themselves", async () => {
    const { app } = harness();
    const response = await get(app, AUTHORIZATION_PAGE_PATH);
    const html = await response.text();
    expect(response.status).toBe(200);
    // One column per app, from the definitions alone.
    expect(html).toMatch(/<th[^>]*>.*Notes.*<\/th>/s);
    expect(html).toMatch(/<th[^>]*>.*Calendar.*<\/th>/s);
    // The invite select offers every app's roles as "App · role".
    expect(html).toContain("Notes · notes access");
    expect(html).toContain("Calendar · calendar viewer");
    // A role's description, or its scopes as words.
    expect(html).toContain("Reads every team calendar.");
    expect(html).toContain("Can read, write, owner.");
    // Each list.
    expect(html).toContain("Signed in without access");
    expect(html).toContain("dave@fixture.test");
    expect(html).toContain("Grant again");
    // The waiting count sits on Authorization's tab, the current one, heard as "1 waiting".
    expect(html).toMatch(
      /<a href="\/admin\/authorization" aria-current="page"[^>]*>(?:(?!<\/a>).)*Authorization<span class="cds--tag[^>]*><span[^>]*>1<\/span>(?:(?!<\/a>).)*<span class="cds--visually-hidden"> waiting<\/span>/,
    );
    // A name is text, never markup.
    expect(html).toContain("&lt;b&gt;Alice&lt;/b&gt;");
    expect(html).not.toContain("<b>Alice</b>");
    // Only the cell an automatic grant gave is tagged Automatic (`AUTHZ-14`).
    expect(html.match(/>Automatic</g)).toHaveLength(1);
    // A kernel administrator is tagged and offered no change.
    expect(html).toContain("Kernel admin");
    expect(html).not.toContain(`name="subject" value="${ADMIN}"`);
    expect(html).toContain("Local environment");
  });

  it("shows each cell as one select, No access first, then the roles by their declared labels, and a locked cell with its reason", async () => {
    // A label with capitals, shown as its definition declares it.
    const hrAdmin = { name: "calendar.hr_admin", label: "HR admin", scopes: ["calendar:read"] };
    configureFixtureIdentity({
      apps: [NOTES_APP, { ...CALENDAR_APP, roles: [...CALENDAR_APP.roles, hrAdmin] }],
      manifest: () => ({ ...MANIFEST, environment: "local" }),
    });
    const html = await (await get(harness().app, AUTHORIZATION_PAGE_PATH)).text();
    const cell = (subject: string, app: string): string => {
      const at = html.indexOf(`id="cell-page-${subject}-${app}"`);
      expect(at, `no cell for ${subject} in ${app}`).toBeGreaterThanOrEqual(0);
      return html.slice(html.lastIndexOf("<td", at), html.indexOf("</td>", at));
    };
    const options = (text: string): string[] => [...text.matchAll(/<option[^>]*>([^<]*)<\/option>/g)].map((match) => match[1]!);
    // A held role: the one select, that role chosen, nothing else in the cell.
    const notes = cell(ALICE, "notes");
    expect(notes.match(/<select/g)).toHaveLength(1);
    expect(notes).toMatch(/<option[^>]*value="notes.user"[^>]*selected/);
    expect(options(notes)).toEqual(["No access", "notes access"]);
    // No role: the same select, No access chosen; the labels as their definitions declare them.
    const calendar = cell(ALICE, "calendar");
    expect(calendar.match(/<select/g)).toHaveLength(1);
    expect(calendar).toMatch(/<option[^>]*value=""[^>]*selected[^>]*>No access/);
    expect(options(calendar)).toEqual(["No access", "calendar viewer", "HR admin"]);
    // Each select belongs to its row's one form.
    expect(notes).toContain(`form="row-page-${ALICE}"`);
    expect(notes).toContain(`name="${cellRoleField("notes")}"`);
    // A kernel administrator's cell is text, read with its reason, and focusable to reach it.
    const locked = cell(ADMIN, "notes");
    expect(locked).not.toContain("<select");
    expect(locked).toContain(`tabindex="0" aria-describedby="cell-page-${ADMIN}-notes-why"`);
    expect(locked).toMatch(/id="cell-page-[^"]*-notes-why" role="tooltip"[^>]*>You can&#x27;t change your own access here/);
  });

  it("names an invite held for a listed person in their cell, never bare No access, on the matrix and their page", async () => {
    const options = (text: string): string[] => [...text.matchAll(/<option[^>]*>([^<]*)<\/option>/g)].map((match) => match[1]!);
    const cellOf = (html: string, id: string): string => {
      const at = html.indexOf(`id="${id}"`);
      expect(at, `no cell ${id}`).toBeGreaterThanOrEqual(0);
      return html.slice(html.lastIndexOf("<td", at), html.indexOf("</td>", at));
    };
    const { app, calls } = harness({ setOutcome: "granted" });
    const matrix = await (await get(app, AUTHORIZATION_PAGE_PATH)).text();
    const cell = cellOf(matrix, `cell-page-${ERIN}-calendar`);
    expect(cell).toMatch(/<option[^>]*value=""[^>]*selected[^>]*>Invited as calendar viewer/);
    expect(options(cell)).toEqual(["Invited as calendar viewer", "calendar viewer"]);
    // Erin is one row, the person's: no second row for the address as someone not signed in yet.
    expect(matrix.split(">Not signed in yet<")).toHaveLength(2);
    // A cell with no invite still reads No access, and so does one whose role is held: choosing it removes that role.
    expect(options(cellOf(matrix, `cell-page-${ALICE}-calendar`))[0]).toBe("No access");
    expect(options(cellOf(matrix, `cell-page-${ERIN}-notes`))[0]).toBe("No access");
    // A kernel administrator's read-only cell names the invite the same way, and one with no invite reads No access.
    expect(cellOf(matrix, `cell-page-${ADMIN}-calendar`)).toMatch(/tabindex="0"[^>]*>Invited as calendar viewer</);
    expect(cellOf(matrix, `cell-page-${ADMIN}-notes`)).toMatch(/tabindex="0"[^>]*>No access</);

    const page = await (await get(app, personPath(ERIN))).text();
    expect(options(cellOf(page, `cell-person-${ERIN}-calendar`))[0]).toBe("Invited as calendar viewer");

    // Saving the invited role is the set_app_role that consumes the invite (`settleAccessChange`).
    const saved = await post(app, AUTHORIZATION_ACTIONS.set, row(ERIN, { calendar: "calendar.viewer" }));
    expect(saved.status).toBe(303);
    expect(called(calls, "set_app_role").map((call) => call.input)).toEqual([{ user_subject: ERIN, app: "calendar", role: "calendar.viewer" }]);
  });

  it("applies nothing on a choice: one Save and Cancel per row, whose Cancel resets the row", async () => {
    const html = await (await get(harness().app, AUTHORIZATION_PAGE_PATH)).text();
    // Nothing listens to a select: a choice waits for the row's Save (the journey proves it sends nothing).
    expect(html).not.toMatch(/\son(change|input)=/);
    const form = html.slice(html.indexOf(`<form id="row-page-${ALICE}"`), html.indexOf("</form>", html.indexOf(`<form id="row-page-${ALICE}"`)));
    expect(form).toContain(`action="${AUTHORIZATION_ACTIONS.set}"`);
    expect(form).toMatch(/<button[^>]*type="submit"[^>]*>Save/);
    expect(form).toMatch(/<button[^>]*type="reset"[^>]*>Cancel/);
    // A kernel administrator's row holds no form.
    expect(html).not.toContain(`id="row-page-${ADMIN}"`);
  });

  it("passes the search to the listing", async () => {
    const { app, calls } = harness();
    expect((await get(app, `${AUTHORIZATION_PAGE_PATH}?q=alice`)).status).toBe(200);
    expect(called(calls, "list_authorization")[0]?.input).toEqual({ q: "alice" });
  });

  it("offers no invite when the kernel has no invite domain", async () => {
    const html = await (await get(harness({ domain: null }).app, AUTHORIZATION_PAGE_PATH)).text();
    expect(html).not.toContain(`action="${AUTHORIZATION_ACTIONS.invite}"`);
    expect(html).toContain("People and apps");
  });

  it("sets a person's role in a cell through set_app_role and returns to the page", async () => {
    const { app, calls } = harness({ setOutcome: "granted" });
    const response = await post(app, AUTHORIZATION_ACTIONS.set, aliceRow({ calendar: "calendar.viewer" }));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`${AUTHORIZATION_PAGE_PATH}?done=granted`);
    expect(Object.fromEntries(response.headers)).toEqual({
      ...Object.fromEntries(Object.entries(securityHeaders("consent")).map(([name, value]) => [name.toLowerCase(), value])),
      "cache-control": "private, no-store",
      "x-correlation-id": "cor_authorization",
      location: `${AUTHORIZATION_PAGE_PATH}?done=granted`,
    });
    expect(called(calls, "set_app_role").map((call) => call.input)).toEqual([
      { user_subject: ALICE, app: "calendar", role: "calendar.viewer" },
    ]);
  });

  it("saves a row's changed cells together, each its own set_app_role, and a row saved unchanged applies nothing", async () => {
    const { app, calls } = harness();
    const saved = await post(app, AUTHORIZATION_ACTIONS.set, row(BOB, { notes: "notes.user", calendar: "calendar.viewer" }));
    expect(saved.status).toBe(303);
    expect(saved.headers.get("location")).toBe(`${AUTHORIZATION_PAGE_PATH}?done=saved`);
    expect(called(calls, "set_app_role").map((call) => call.input)).toEqual([
      { user_subject: BOB, app: "notes", role: "notes.user" },
      { user_subject: BOB, app: "calendar", role: "calendar.viewer" },
    ]);
    expect(await (await get(app, `${AUTHORIZATION_PAGE_PATH}?done=saved`)).text()).toContain("Saved. Each change applies at their next sign-in");

    const unchanged = await post(app, AUTHORIZATION_ACTIONS.set, aliceRow());
    expect(unchanged.status).toBe(303);
    expect(unchanged.headers.get("location")).toBe(AUTHORIZATION_PAGE_PATH);
    expect(called(calls, "set_app_role")).toHaveLength(2);
  });

  it("returns to Home or the person's page when the form came from there", async () => {
    const home = await post(harness().app, AUTHORIZATION_ACTIONS.set, aliceRow({ calendar: "calendar.viewer" }, { return: "home" }));
    expect(home.headers.get("location")).toBe("/");
    const person = await post(harness().app, AUTHORIZATION_ACTIONS.set, aliceRow({ calendar: "calendar.viewer" }, { return: "person" }));
    expect(person.headers.get("location")).toBe(`${personPath(ALICE)}?done=changed`);
  });

  it("asks before a row's save removes a role, then applies the row once confirmed", async () => {
    const { app, calls } = harness({ setOutcome: "removed" });
    const asked = await post(app, AUTHORIZATION_ACTIONS.set, aliceRow({ notes: "", calendar: "calendar.viewer" }));
    expect(asked.status).toBe(303);
    const confirm = `confirm=${encodeURIComponent(`${ALICE}:+`)}&change=${encodeURIComponent("notes:")}&change=${encodeURIComponent("calendar:calendar.viewer")}`;
    expect(asked.headers.get("location")).toBe(`${AUTHORIZATION_PAGE_PATH}?${confirm}`);
    expect(called(calls, "set_app_role")).toHaveLength(0);

    const page = await (await get(app, `${AUTHORIZATION_PAGE_PATH}?${confirm}`)).text();
    expect(page).toContain("Notes access? They lose Notes within 15 minutes");
    expect(page).toContain("Saving also sets");
    expect(page).toContain('name="confirmed" value="1"');

    const removed = await post(app, AUTHORIZATION_ACTIONS.set, aliceRow({ notes: "", calendar: "calendar.viewer" }, { confirmed: "1" }));
    expect(removed.status).toBe(303);
    expect(removed.headers.get("location")).toBe(`${AUTHORIZATION_PAGE_PATH}?done=saved`);
    expect(called(calls, "set_app_role").map((call) => call.input)).toEqual([
      { user_subject: ALICE, app: "notes", role: null },
      { user_subject: ALICE, app: "calendar", role: "calendar.viewer" },
    ]);
  });

  it("refuses a stale form 409 before any change, and a change that changed nothing", async () => {
    const stale = harness();
    const moved = await post(stale.app, AUTHORIZATION_ACTIONS.set, aliceRow({ calendar: "calendar.viewer" }, { [cellRevisionField("notes")]: "r=;w=;x=" }));
    expect(moved.status).toBe(409);
    expect(await moved.text()).toContain("Authorization changed since this page loaded");
    expect(called(stale.calls, "set_app_role")).toHaveLength(0);

    const unchanged = await post(harness({ setOutcome: "unchanged" }).app, AUTHORIZATION_ACTIONS.set, aliceRow({ calendar: "calendar.viewer" }));
    expect(unchanged.status).toBe(409);
  });

  it("refuses a change to a kernel administrator 403", async () => {
    const { app, calls } = harness();
    const response = await post(app, AUTHORIZATION_ACTIONS.set, row(ADMIN, { notes: "notes.user" }));
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("roles are not changed on this page");
    expect(called(calls, "set_app_role")).toHaveLength(0);
  });

  it("refuses a cross-site form 403 before any capability", async () => {
    const { app, calls } = harness();
    for (const path of Object.values(AUTHORIZATION_ACTIONS)) {
      const response = await post(app, path, aliceRow({ notes: "" }), "https://evil.example");
      expect(response.status, path).toBe(403);
    }
    expect(calls).toEqual([]);
  });

  it("answers the refusal on every route to a session without the admin scope", async () => {
    const { app } = harness({ everything: new Forbidden("missing_scope") });
    const page = await get(app, AUTHORIZATION_PAGE_PATH);
    expect(page.status).toBe(403);
    expect(await page.text()).toContain("Authorization is managed by kernel administrators");
    expect((await get(app, personPath(ALICE))).status).toBe(403);
    const forms: Record<string, Record<string, string>> = {
      invite: { email: "eve@fixture.test", role: "notes.user" },
      set: aliceRow({ calendar: "calendar.viewer" }),
      dismiss: { subject: BOB, app: "calendar", revision: "r=;w=;x=" },
      cancel: { email: "dave@fixture.test", app: "calendar", revision: "2026-10-19T09:00:00.000Z" },
      grantScreen: { display_id: OFFICE, role: "notes.user", revision: screenRevision([]) },
      removeScreen: { display_id: LOBBY, role: "notes.user", revision: screenRevision(["notes.user"]) },
      removeAll: { subject: ALICE, revision: listing().people.find((row) => row.subject === ALICE)!.access_version, confirmed: "1" },
    };
    for (const [action, path] of Object.entries(AUTHORIZATION_ACTIONS)) {
      expect((await post(app, path, forms[action]!)).status, action).toBe(403);
    }
  });

  it("invites by app and role, granting at once to someone who signed in before", async () => {
    const { app, calls } = harness();
    const response = await post(app, AUTHORIZATION_ACTIONS.invite, { email: "bob@fixture.test", role: "calendar.viewer" });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`${AUTHORIZATION_PAGE_PATH}?done=invitedGranted`);
    expect(called(calls, "invite_user").map((call) => call.input)).toEqual([
      { email: "bob@fixture.test", app: "calendar", role: "calendar.viewer" },
    ]);
  });

  it("dismisses a waiting sign-in and cancels an invite, each checked against the listing", async () => {
    const { app, calls } = harness();
    const dismissed = await post(app, AUTHORIZATION_ACTIONS.dismiss, {
      subject: BOB,
      app: "calendar",
      revision: cellRevision(listing(), BOB, "calendar"),
    });
    expect(dismissed.headers.get("location")).toBe(`${AUTHORIZATION_PAGE_PATH}?done=dismissed`);
    expect(called(calls, "dismiss_access_request").map((call) => call.input)).toEqual([{ subject: BOB, app: "calendar" }]);

    const cancelled = await post(app, AUTHORIZATION_ACTIONS.cancel, {
      email: "dave@fixture.test",
      app: "calendar",
      revision: "2026-10-19T09:00:00.000Z",
    });
    expect(cancelled.headers.get("location")).toBe(`${AUTHORIZATION_PAGE_PATH}?done=cancelled`);
    const stale = await post(app, AUTHORIZATION_ACTIONS.cancel, { email: "dave@fixture.test", app: "calendar", revision: "2026-01-01T00:00:00.000Z" });
    expect(stale.status).toBe(409);
    expect(called(calls, "cancel_invite")).toHaveLength(1);
  });
});

describe("a person's Authorization page", () => {
  it("shows every app with a change form, their sign-ins and their audited acts", async () => {
    const { app, calls } = harness();
    const response = await get(app, personPath(ALICE));
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain("&lt;b&gt;Alice&lt;/b&gt;");
    expect(html).toContain("Recent sign-ins");
    expect(html).toContain("Recent activity");
    expect(html).toContain('name="return" value="person"');
    expect(html).toContain("calendar viewer");
    // An administrator's grant is not tagged Automatic; an automatic grant's is (`AUTHZ-14`).
    expect(html).not.toContain(">Automatic<");
    expect(called(calls, "read_audit_feed").map((call) => call.input)).toEqual([{ view: "everything", who: ALICE, limit: 20 }]);
    const erin = await (await get(app, personPath(ERIN))).text();
    expect(erin.match(/>Automatic</g)).toHaveLength(1);
  });

  it("asks inline before removing all of a person's access, then removes it through remove_all_access", async () => {
    const { app, calls } = harness();
    const version = listing().people.find((row) => row.subject === ALICE)!.access_version;
    const page = await (await get(app, personPath(ALICE))).text();
    expect(page).toContain(`action="${AUTHORIZATION_ACTIONS.removeAll}"`);
    expect(page).toContain("Remove all access…");
    expect(page).toContain(`name="revision" value="${version}"`);

    const asked = await post(app, AUTHORIZATION_ACTIONS.removeAll, { subject: ALICE, revision: version, return: "person" });
    expect(asked.status).toBe(303);
    expect(asked.headers.get("location")).toBe(`${personPath(ALICE)}?confirm=${encodeURIComponent(`${ALICE}:*`)}`);
    expect(called(calls, "remove_all_access")).toHaveLength(0);

    const confirming = await (await get(app, `${personPath(ALICE)}?confirm=${encodeURIComponent(`${ALICE}:*`)}`)).text();
    expect(confirming).toContain("Every role in every app and every pending invite is removed");
    expect(confirming).toContain("Their kernel roles go too: kernel.agent_sponsor.");
    expect(confirming).toContain("works for at most 15 more minutes");
    expect(confirming).toContain('name="confirmed" value="1"');

    const removed = await post(app, AUTHORIZATION_ACTIONS.removeAll, { subject: ALICE, revision: version, return: "person", confirmed: "1" });
    expect(removed.status).toBe(303);
    expect(removed.headers.get("location")).toBe(`${personPath(ALICE)}?done=allRemoved`);
    expect(called(calls, "remove_all_access").map((call) => call.input)).toEqual([{ user_subject: ALICE, expected_version: version }]);
  });

  it("refuses removing all access on a stale page 409, and for a kernel administrator 403, before the capability", async () => {
    const { app, calls } = harness();
    const stale = await post(app, AUTHORIZATION_ACTIONS.removeAll, { subject: ALICE, revision: "ver_earlier", confirmed: "1" });
    expect(stale.status).toBe(409);
    const adminVersion = listing().people.find((row) => row.subject === ADMIN)!.access_version;
    const kernelAdmin = await post(app, AUTHORIZATION_ACTIONS.removeAll, { subject: ADMIN, revision: adminVersion, confirmed: "1" });
    expect(kernelAdmin.status).toBe(403);
    expect(called(calls, "remove_all_access")).toHaveLength(0);
  });

  it("asks inline, naming the person, before signing them out everywhere through end_person_sessions", async () => {
    const { app, calls } = harness();
    const page = await (await get(app, personPath(ALICE))).text();
    expect(page).toContain(`action="${AUTHORIZATION_ACTIONS.endSessions}"`);
    expect(page).toContain("Sign out everywhere…");
    expect(page).toContain("Their identity provider sign-in stands");

    const asked = await post(app, AUTHORIZATION_ACTIONS.endSessions, { subject: ALICE, return: "person" });
    expect(asked.status).toBe(303);
    expect(asked.headers.get("location")).toBe(`${personPath(ALICE)}?confirm=${encodeURIComponent(`${ALICE}:sessions`)}`);
    expect(called(calls, "end_person_sessions")).toHaveLength(0);

    const confirming = await (await get(app, `${personPath(ALICE)}?confirm=${encodeURIComponent(`${ALICE}:sessions`)}`)).text();
    expect(confirming).toContain("Sign &lt;b&gt;Alice&lt;/b&gt; out everywhere?");
    expect(confirming).toContain("works for at most 15 more minutes. Every role and invite stays.");
    // What it does not reach, read where the administrator decides.
    expect(confirming).toContain("on a device still signed in there they can sign straight back in");
    expect(confirming).toContain("under a stored consent and cloud agents working on their requests or mandates keep acting");

    const ended = await post(app, AUTHORIZATION_ACTIONS.endSessions, { subject: ALICE, return: "person", confirmed: "1" });
    expect(ended.status).toBe(303);
    expect(ended.headers.get("location")).toBe(`${personPath(ALICE)}?done=sessionsEnded`);
    expect(called(calls, "end_person_sessions").map((call) => call.input)).toEqual([{ user_subject: ALICE }]);
    expect(called(calls, "remove_all_access")).toHaveLength(0);
  });

  it("says the next sign-in asks for credentials only where the identity provider proves a fresh login", async () => {
    const { app } = harness({ freshLogin: true });
    const page = await (await get(app, personPath(ALICE))).text();
    expect(page).toContain("Their next sign-in asks for their credentials at the identity provider");
    expect(page).not.toContain("Their identity provider sign-in stands");
    const confirming = await (await get(app, `${personPath(ALICE)}?confirm=${encodeURIComponent(`${ALICE}:sessions`)}`)).text();
    expect(confirming).toContain("unless that device signs in to the provider without asking");
    expect(confirming).not.toContain("sign straight back in");
    const done = await (await get(app, `${personPath(ALICE)}?done=sessionsEnded`)).text();
    expect(done).toContain("disable such a device at the identity provider");

    const standing = await (await get(harness().app, `${personPath(ALICE)}?done=sessionsEnded`)).text();
    expect(standing).toContain("Their identity provider sign-in was not ended");
  });

  it("offers signing out everywhere for a kernel administrator, and answers 404 for a subject the kernel does not hold", async () => {
    const { app, calls } = harness();
    const adminPage = await (await get(app, personPath(ADMIN))).text();
    expect(adminPage).toContain(`action="${AUTHORIZATION_ACTIONS.endSessions}"`);
    expect(adminPage).not.toContain(`action="${AUTHORIZATION_ACTIONS.removeAll}"`);
    const ended = await post(app, AUTHORIZATION_ACTIONS.endSessions, { subject: ADMIN, confirmed: "1" });
    expect(ended.status).toBe(303);
    expect(called(calls, "end_person_sessions").map((call) => call.input)).toEqual([{ user_subject: ADMIN }]);
    const unknown = await post(app, AUTHORIZATION_ACTIONS.endSessions, { subject: "usr_01K5NOBODYAAAAAAAAAAAAAAA", confirmed: "1" });
    expect(unknown.status).toBe(404);
  });

  it("answers 404 for a subject the kernel does not hold", async () => {
    const response = await get(harness().app, personPath("usr_01K5NOBODYAAAAAAAAAAAAAAA"));
    expect(response.status).toBe(404);
    expect(await response.text()).toContain("No person the kernel holds is at this link");
  });
});

describe("Authorization's Screens section", () => {
  it("lists every managed app's displays as screens with the roles each holds", async () => {
    const { app } = harness({ seeded: true });
    const html = await (await get(app, AUTHORIZATION_PAGE_PATH)).text();
    const officeRow = screenRow(html, OFFICE);
    expect(officeRow).toContain("Office wall");
    expect(officeRow).toContain("Screen");
    expect(roleCell(officeRow, OFFICE)).toContain("Grant Office wall notes access");
    expect(roleCell(screenRow(html, LOBBY), LOBBY)).toContain("notes access");
    // A second app's display is a screen too, offered that app's roles.
    const wallRow = screenRow(html, WALL);
    expect(wallRow).toContain("Calendar");
    expect(roleCell(wallRow, WALL)).toContain("Grant Calendar wall calendar viewer");
  });

  it("grants a role through grant_display_role and writes the grant and its audit row", async () => {
    const { app, db, rows } = harness();
    const granted = await post(app, AUTHORIZATION_ACTIONS.grantScreen, {
      display_id: OFFICE,
      role: "notes.user",
      revision: screenRevision([]),
    });
    expect(granted.status).toBe(303);
    expect(granted.headers.get("location")).toBe(`${AUTHORIZATION_PAGE_PATH}?done=screenGranted`);
    expect(db.grants.has(`${OFFICE}:app_notes:role_notes_user`)).toBe(true);
    expect(rows.find((row) => row.action === "kernel.grant_display_role" && row.result === "success")).toMatchObject({
      surface: "ui",
      principal: { sub: ADMIN, type: "user" },
      resource: { type: "kernel.display", id: OFFICE },
      extra: { "kernel.display_role": "notes.user" },
    });
    const html = await (await get(app, AUTHORIZATION_PAGE_PATH)).text();
    expect(await (await get(app, `${AUTHORIZATION_PAGE_PATH}?done=screenGranted`)).text()).toContain("Granted. The screen reads");
    expect(roleCell(screenRow(html, LOBBY), LOBBY)).toContain("Grant Lobby notes access");
  });

  it("records the client address behind the trusted proxy and the user agent, fitted to their bounds, on the act's audit row", async () => {
    const act = async (userAgent: string) => {
      const { app, rows } = harness();
      const answer = await app.request(new URL(AUTHORIZATION_ACTIONS.grantScreen, ISSUER).toString(), {
        method: "POST",
        headers: {
          origin: ISSUER,
          "content-type": "application/x-www-form-urlencoded",
          // The caller wrote the left entry; the one trusted proxy appended the right.
          "x-forwarded-for": "6.6.6.6, 203.0.113.7",
          "user-agent": userAgent,
        },
        body: new URLSearchParams({ display_id: OFFICE, role: "notes.user", revision: screenRevision([]) }).toString(),
      });
      expect(answer.status).toBe(303);
      return rows.find((row) => row.action === "kernel.grant_display_role" && row.result === "success")?.request;
    };
    expect(await act("fixture-browser/1.0")).toEqual({
      id: "req_authorization",
      correlation_id: "cor_authorization",
      ip: "203.0.113.7",
      user_agent: "fixture-browser/1.0",
    });
    // `AUD-06`: a user agent past 256 characters is cut at 256.
    expect((await act("a".repeat(300)))?.user_agent).toBe("a".repeat(256));
  });

  it("refuses a role of another app for a screen, before any grant is written", async () => {
    const { app, db, calls } = harness();
    const refused = await post(app, AUTHORIZATION_ACTIONS.grantScreen, {
      display_id: OFFICE,
      role: "calendar.viewer",
      revision: screenRevision([]),
    });
    expect(refused.status).toBe(404);
    expect(db.grants.size).toBe(0);
    expect(called(calls, "grant_display_role")).toHaveLength(0);
  });

  it("asks before removing a role, then removes it through revoke_display_role and audits the act", async () => {
    const { app, db, rows } = harness({ seeded: true });
    const bareHtml = await (await get(app, AUTHORIZATION_PAGE_PATH)).text();
    expect(bareHtml).not.toContain(`action="${AUTHORIZATION_ACTIONS.removeScreen}"`);
    expect(bareHtml).toContain(`name="confirm_screen" value="${LOBBY}:notes.user"`);
    const html = await (await get(app, `${AUTHORIZATION_PAGE_PATH}?confirm_screen=${LOBBY}:notes.user`)).text();
    expect(html).toContain("Remove notes access from “Lobby”");
    expect(html).toContain(`action="${AUTHORIZATION_ACTIONS.removeScreen}"`);

    const removed = await post(app, AUTHORIZATION_ACTIONS.removeScreen, {
      display_id: LOBBY,
      role: "notes.user",
      revision: screenRevision(["notes.user"]),
    });
    expect(removed.status).toBe(303);
    expect(removed.headers.get("location")).toBe(`${AUTHORIZATION_PAGE_PATH}?done=screenRemoved`);
    expect(db.grants.size).toBe(0);
    expect(rows.find((row) => row.action === "kernel.revoke_display_role" && row.result === "success")).toMatchObject({
      resource: { type: "kernel.display", id: LOBBY },
      extra: { "kernel.display_role": "notes.user" },
    });
  });

  it("refuses a form whose screen has moved since it was read, before any grant is written", async () => {
    const { app, db, rows } = harness({ seeded: true });
    const refused = await post(app, AUTHORIZATION_ACTIONS.grantScreen, {
      display_id: OFFICE,
      role: "notes.user",
      revision: screenRevision(["notes.user"]),
    });
    expect(refused.status).toBe(409);
    expect(db.grants.size).toBe(1);
    expect(rows.some((row) => row.action === "kernel.grant_display_role")).toBe(false);
    // The refusal reads both lists for its page.
    const html = await refused.text();
    expect(screenRow(html, LOBBY)).toContain("Lobby");
    expect(html).toContain("People and apps");
  });

  it("answers a refused screens read as denied, and a real failure as unavailable, logged against that status", async () => {
    const form = { display_id: OFFICE, role: "notes.user", revision: screenRevision([]) };
    const refused = await post(harness({ screensFailure: new Forbidden("missing_scope") }).app, AUTHORIZATION_ACTIONS.grantScreen, form);
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain("The screens could not be read just now");

    const failing = harness({ screensFailure: new InternalError("the screens store is down") });
    const failed = await post(failing.app, AUTHORIZATION_ACTIONS.grantScreen, form);
    expect(failed.status).toBe(503);
    expect(failing.log.expectEvent("surface_error")).toMatchObject({ fields: { surface: "ui", error_code: "internal_error" } });

    // A 5xx inside a 200 page is `admin_page_failed`, never `surface_error`.
    const inPage = harness({ screensFailure: new InternalError("the screens store is down") });
    expect((await get(inPage.app, AUTHORIZATION_PAGE_PATH)).status).toBe(200);
    expect(inPage.log.expectEvent("admin_page_failed")).toMatchObject({ fields: { page: "authorization", stage: "screens" } });
    expect(inPage.log.events("surface_error")).toHaveLength(0);
  });
});
