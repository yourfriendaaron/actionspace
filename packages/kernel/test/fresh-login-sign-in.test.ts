/**
 * The fresh login after a person's cut-off (`IDN-10a`): the `auth_time`
 * boundaries `freshLoginShortfall` holds, and the sign-in that reads it only
 * where the provider's verifier declares it proves a fresh login, refusing
 * before the upsert.
 */
import { describe, expect, it } from "vitest";
import { CLOCK_TOLERANCE_SECONDS, SignInSessionFailed } from "../src/identity/provider.js";
import type { ProviderTokenVerifier } from "../src/identity/provider.js";
import { freshLoginShortfall } from "../src/identity/session-cutoff.js";
import { signInWithProviderToken } from "../src/identity/sign-in.js";
import type { KernelUserRow, KernelUserStore } from "../src/db/identity/users.js";

const CUT = new Date("2026-11-10T12:00:00.000Z");
const NOW = new Date("2026-11-10T12:10:00.000Z");
const at = (date: Date, offsetSeconds: number): number => Math.floor(date.getTime() / 1000) + offsetSeconds;

describe("freshLoginShortfall", () => {
  const ended = { sessionsEndedAt: CUT };

  it("asks nothing of a person with no cut-off, or one the kernel does not hold", () => {
    expect(freshLoginShortfall({}, undefined, NOW)).toBeUndefined();
    expect(freshLoginShortfall(undefined, undefined, NOW)).toBeUndefined();
  });

  it("finds a missing login time short", () => {
    expect(freshLoginShortfall(ended, undefined, NOW)).toBe("auth_time_missing");
  });

  it("passes a login up to the skew before the cut-off and refuses one a second earlier", () => {
    expect(CLOCK_TOLERANCE_SECONDS).toBe(60);
    expect(freshLoginShortfall(ended, at(CUT, -60), NOW)).toBeUndefined();
    expect(freshLoginShortfall(ended, at(CUT, -61), NOW)).toBe("auth_time_stale");
  });

  it("passes a login up to the skew ahead of the clock and refuses one a second further", () => {
    expect(freshLoginShortfall(ended, at(NOW, 60), NOW)).toBeUndefined();
    expect(freshLoginShortfall(ended, at(NOW, 61), NOW)).toBe("auth_time_stale");
  });
});

/** A user store holding one person, counting the upserts it is asked for. */
function store(known: KernelUserRow | undefined, lookup?: () => Promise<KernelUserRow | undefined>) {
  const upserts: string[] = [];
  const users: KernelUserStore = {
    findByExternalSubject: lookup ?? (async () => known),
    findBySubject: async () => known,
    endSessions: async () => undefined,
    upsertByExternalSubject: async (user) => {
      upserts.push(user.idpSub);
      const row: KernelUserRow = {
        subject: "usr_person",
        idpSub: user.idpSub,
        email: user.email,
        displayName: undefined,
        firstSeenAt: CUT,
        lastSeenAt: NOW,
      };
      return { row, created: known === undefined };
    },
  };
  return { users, upserts };
}

const person: KernelUserRow = {
  subject: "usr_person",
  idpSub: "idp-person",
  email: "person@fixture.test",
  displayName: undefined,
  firstSeenAt: new Date("2026-11-01T00:00:00.000Z"),
  lastSeenAt: new Date("2026-11-01T00:00:00.000Z"),
  sessionsEndedAt: CUT,
};

const verifier = (authTime: number | undefined, freshLogin: boolean): ProviderTokenVerifier => {
  const verify = async () => ({ idpSub: "idp-person", email: "person@fixture.test", displayName: undefined, authTime });
  return freshLogin ? Object.assign(verify, { freshLogin: true as const }) : verify;
};

describe("sign-in after the person's cut-off", () => {
  it("refuses a stale login before the upsert, where the verifier declares it proves a fresh login", async () => {
    const { users, upserts } = store(person);
    await expect(signInWithProviderToken({ verify: verifier(at(CUT, -3600), true), users, now: () => NOW }, "t")).rejects.toMatchObject({
      name: "SignInSessionFailed",
      reason: "fresh_login_auth_time_stale",
    });
    await expect(signInWithProviderToken({ verify: verifier(undefined, true), users, now: () => NOW }, "t")).rejects.toMatchObject({
      reason: "fresh_login_auth_time_missing",
    });
    expect(upserts).toEqual([]);
  });

  it("signs in on a fresh login", async () => {
    const { users, upserts } = store(person);
    await expect(signInWithProviderToken({ verify: verifier(at(NOW, -5), true), users, now: () => NOW }, "t")).resolves.toMatchObject({
      subject: "usr_person",
    });
    expect(upserts).toEqual(["idp-person"]);
  });

  it("fails closed when the person cannot be looked up", async () => {
    const { users, upserts } = store(person, async () => {
      throw new Error("db down");
    });
    const refused = signInWithProviderToken({ verify: verifier(at(NOW, -5), true), users, now: () => NOW }, "t");
    await expect(refused).rejects.toBeInstanceOf(SignInSessionFailed);
    await expect(refused).rejects.toMatchObject({ reason: "lookup_failed" });
    expect(upserts).toEqual([]);
  });

  it("does not check, or look up, where the verifier does not declare it", async () => {
    let lookups = 0;
    const { users } = store(person, async () => {
      lookups += 1;
      return person;
    });
    await expect(signInWithProviderToken({ verify: verifier(undefined, false), users, now: () => NOW }, "t")).resolves.toMatchObject({
      subject: "usr_person",
    });
    expect(lookups).toBe(0);
  });
});
