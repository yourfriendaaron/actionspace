/**
 * The kernel's session read against a person's cut-off (`end_person_sessions`):
 * a session issued at or before it reads as none, logs the fixed reason
 * `session_ended` and writes the request's one `auth_failed`; a subject the kernel holds no person for has no cut-off and
 * reads as its session.
 */

import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import { signState } from "../src/protocol/oauth.js";
import { configureKernelSurfaces, resetKernelSurfaces } from "../src/surfaces/config.js";
import { readKernelSession, readLiveSession } from "../src/surfaces/protocol-shared.js";
import type { ProtocolSurfaceDeps } from "../src/surfaces/protocol-surface.js";
import { resetKernelIdentity } from "../src/identity/policy.js";
import { configureFixtureIdentity } from "./identity-fixture.js";

const STATE_SECRET = Buffer.alloc(32, 7);
const NOW = new Date("2026-10-20T12:00:00.000Z");
const PERSON = "usr_person";

afterEach(() => {
  resetKernelSurfaces();
  resetKernelIdentity();
});

function reader(read: typeof readKernelSession, findBySubject: (subject: string) => Promise<unknown>) {
  configureKernelSurfaces({
    productName: "Fixture OS",
    errorTypeBaseUri: () => "https://errors.fixture.test",
    audience: () => "https://kernel.fixture.test",
    port: () => 3001,
    assets: {
      consentStylesheet: new URL("https://assets.fixture.test/consent.css"),
      adminStylesheet: new URL("https://assets.fixture.test/admin.css"),
      liveScript: new URL("https://assets.fixture.test/admin-live.js"),
      fonts: new URL("https://assets.fixture.test/fonts/"),
      icons: [{ path: "/favicon.svg", file: new URL("https://assets.fixture.test/favicon.svg"), contentType: "image/svg+xml" }],
    },
    identityProvider: () => async () => ({ idpSub: "fixture", email: "a@fixture.test" }),
    logger: () => ({ internal: () => undefined }),
    cookieNames: { session: "k_session", flow: "k_flow" },
  });
  configureFixtureIdentity();
  const logged: Record<string, unknown>[] = [];
  const deps = {
    stateSecret: STATE_SECRET,
    token: { users: { findBySubject }, now: () => NOW },
    now: () => NOW,
  } as unknown as ProtocolSurfaceDeps;
  const log = { internal: (event: string, fields: Record<string, unknown>) => void logged.push({ event, ...fields }) };
  const app = new Hono();
  app.get("/", async (c) => {
    const session = await read(deps, c, log as never, "cor_read_01");
    return c.json(session === undefined ? null : { subject: session.subject, issuedAt: session.issuedAt.toISOString() });
  });
  const cookie = `k_session=${signState(STATE_SECRET, { kind: "session", sub: PERSON }, { now: NOW })}`;
  return { request: async () => (await app.request("/", { headers: { cookie } })).json(), logged };
}

describe.each([
  ["readKernelSession", readKernelSession],
  ["readLiveSession", readLiveSession],
] as const)("%s", (_name, read) => {
  it("reads a session issued at or before the person's cut-off as none, and logs session_ended and its one auth_failed", async () => {
    const { request, logged } = reader(read, async () => ({ subject: PERSON, sessionsEndedAt: NOW }));
    expect(await request()).toBeNull();
    expect(logged).toEqual([
      { event: "session_read_failed", reason: "session_ended", correlation_id: "cor_read_01" },
      {
        event: "auth_failed",
        surface: "web_session",
        reason: "session_invalid",
        detail: "session_unknown",
        correlation_id: "cor_read_01",
      },
    ]);
  });

  it("reads the session of a subject the kernel holds no person for, with its issue time", async () => {
    const { request, logged } = reader(read, async () => undefined);
    expect(await request()).toEqual({ subject: PERSON, issuedAt: NOW.toISOString() });
    expect(logged).toEqual([]);
  });
});
