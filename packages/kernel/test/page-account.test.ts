/**
 * The kernel's own page and inbox tokens ask the account gate as every person
 * mint does (`IDN-09c`): a person disabled at the identity provider gets no
 * page token, every refresh family they hold is revoked, and a provider that
 * gives no answer past the grace is the page's 503, never a sign-out.
 */
import { ServiceUnavailable } from "@yourfriendaaron/capability";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AccountGate, AccountVerdict } from "../src/identity/account-standing.js";
import { PageSessionUnknownUser, mintPageToken } from "../src/protocol/page-token.js";
import type { PageTokenDeps } from "../src/protocol/page-token.js";
import { createInboxAuthenticate } from "../src/surfaces/inbox.js";
import type { ProtocolSurfaceDeps } from "../src/surfaces/protocol-surface.js";
import { createKernelLogger } from "../src/log-events.js";
import { configureKernelSurfaces, resetKernelSurfaces } from "../src/surfaces/config.js";
import { fixtureSessionCookie, fixtureSurfacesConfig } from "./client-metadata-fixture.js";

const NOW = new Date("2026-10-21T12:00:00.000Z");
const USER = { subject: "usr_leaver", idpSub: "tid:oid", email: "leaver@example.test" };

function deps(verdict: AccountVerdict) {
  const revoked: { subject: string; reason: string }[] = [];
  const accounts: AccountGate = { provider: "fixture", verdict: async () => verdict };
  const unreachable = () => {
    throw new Error("a refused person reaches no grant or signing key");
  };
  const value = {
    now: () => NOW,
    users: { findBySubject: async (subject: string) => (subject === USER.subject ? USER : undefined) },
    accounts,
    refreshTokens: {
      revokeSubjectFamilies: async (subject: string, reason: string) => {
        revoked.push({ subject, reason });
        return 1;
      },
    },
    grants: new Proxy({}, { get: unreachable }),
    activeSigningKey: unreachable,
  } as unknown as PageTokenDeps;
  return { value, revoked };
}

const mint = (d: PageTokenDeps) => mintPageToken(d, { subject: USER.subject, sessionIssuedAt: new Date(0), audience: "https://kernel.example.test", requested: [] });

describe("a kernel page token for a person the identity provider no longer holds enabled", () => {
  it.each(["refused"] as const)("is %s as an unknown session, and the person's refresh families are revoked", async (verdict) => {
    const { value, revoked } = deps(verdict);
    await expect(mint(value)).rejects.toBeInstanceOf(PageSessionUnknownUser);
    expect(revoked).toEqual([{ subject: USER.subject, reason: "account_disabled" }]);
  });

  it("answers 503 when the provider gives no answer past the grace, and revokes nothing", async () => {
    const { value, revoked } = deps("unavailable");
    await expect(mint(value)).rejects.toBeInstanceOf(ServiceUnavailable);
    expect(revoked).toEqual([]);
  });
});

describe("a kernel page token for a person whose sessions were ended", () => {
  const ended = (d: PageTokenDeps) =>
    ({ ...d, users: { findBySubject: async () => ({ ...USER, sessionsEndedAt: NOW }) } }) as unknown as PageTokenDeps;
  const at = (d: PageTokenDeps, sessionIssuedAt: Date) =>
    mintPageToken(d, { subject: USER.subject, sessionIssuedAt, audience: "https://kernel.example.test", requested: [] });

  it("is an unknown session for a session issued at or before the cut-off, before the account gate is asked", async () => {
    const { value, revoked } = deps("unavailable");
    await expect(at(ended(value), NOW)).rejects.toBeInstanceOf(PageSessionUnknownUser);
    await expect(at(ended(value), new Date(NOW.getTime() - 60_000))).rejects.toBeInstanceOf(PageSessionUnknownUser);
    expect(revoked).toEqual([]);
  });

  it("goes on to the account gate for a session issued after the cut-off", async () => {
    const { value } = deps("unavailable");
    await expect(at(ended(value), new Date(NOW.getTime() + 1000))).rejects.toBeInstanceOf(ServiceUnavailable);
  });
});

describe("the inbox list's caller for a person the identity provider no longer holds enabled", () => {
  const STATE_SECRET = Buffer.alloc(32, 13);
  beforeEach(() => configureKernelSurfaces(fixtureSurfacesConfig("https://kernel.example.test")));
  afterEach(() => resetKernelSurfaces());
  const authenticate = (verdict: AccountVerdict) => {
    const { value, revoked } = deps(verdict);
    const lines: Record<string, unknown>[] = [];
    const protocol = { token: value, stateSecret: STATE_SECRET } as unknown as ProtocolSurfaceDeps;
    const call = createInboxAuthenticate({
      protocol,
      audience: "https://kernel.example.test",
      verifyToken: async () => {
        throw new Error("a refused person's token is never minted");
      },
      logger: createKernelLogger({ write: (line) => void lines.push(JSON.parse(line) as Record<string, unknown>) }),
    });
    const c = { req: { header: (name: string) => (name.toLowerCase() === "cookie" ? fixtureSessionCookie(STATE_SECRET, USER.subject) : undefined) } };
    return { run: () => call(c as never, "cor_test"), revoked, lines };
  };

  it("is an unknown session, so the list sends the person to sign in, and revokes their refresh families", async () => {
    const { run, revoked, lines } = authenticate("refused");
    await expect(run()).rejects.toBeInstanceOf(PageSessionUnknownUser);
    expect(revoked).toEqual([{ subject: USER.subject, reason: "account_disabled" }]);
    // One auth_failed for the refused session (`OBS-05b`).
    expect(lines.filter((line) => line["event"] === "auth_failed")).toEqual([
      expect.objectContaining({ surface: "web_session", reason: "session_invalid", detail: "session_unknown", correlation_id: "cor_test" }),
    ]);
  });

  it("is a 503 when the provider gives no answer past the grace", async () => {
    const { run, revoked } = authenticate("unavailable");
    await expect(run()).rejects.toBeInstanceOf(ServiceUnavailable);
    expect(revoked).toEqual([]);
  });
});
