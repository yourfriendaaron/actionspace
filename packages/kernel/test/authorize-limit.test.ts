/**
 * The `/authorize` request limits (`CAP-17`, `API-17`): the network a
 * forwarded entry is limited as, and the two refusals a spent window raises.
 *
 * `callerNetwork` folds an IPv6 address to its /64 and reads an IPv4-mapped
 * address as the IPv4 one, so one host's address range is one bucket; a value
 * that is not an address names no bucket and shares `UNADDRESSED_CALLER`, so a
 * malformed entry can never mint a fresh window.
 */

import { describe, expect, it } from "vitest";
import type { RateLimiter } from "@yourfriendaaron/capability";
import {
  AUTHORIZE_CALLER_LIMIT,
  AUTHORIZE_CALLER_LIMIT_KEY,
  AUTHORIZE_PERSON_LIMIT,
  AUTHORIZE_PERSON_LIMIT_KEY,
  AuthorizeThrottled,
  UNADDRESSED_CALLER,
  callerKey,
  callerNetwork,
  createAuthorizeLimits,
  personKey,
} from "../src/protocol/authorize-limit.js";

const SECRET = Buffer.alloc(32, 9);

describe("callerNetwork", () => {
  it("drops a port from an IPv4 entry", () => {
    expect(callerNetwork("203.0.113.7:443")).toBe("203.0.113.7");
    expect(callerNetwork(" 203.0.113.7 ")).toBe("203.0.113.7");
  });

  it("drops the brackets and the port around an IPv6 entry, and folds it to its /64", () => {
    expect(callerNetwork("[2001:db8:1:2::5]:8443")).toBe("2001:db8:1:2::/64");
    expect(callerNetwork("[2001:db8:1:2:3:4:5:6]")).toBe("2001:db8:1:2::/64");
    // Two addresses of one /64 are one bucket.
    expect(callerNetwork("2001:db8:1:2:3:4:5:6")).toBe(callerNetwork("2001:db8:1:2:ffff:ffff:ffff:ffff"));
  });

  it("drops a zone id from an IPv6 entry", () => {
    expect(callerNetwork("2001:db8:1:2::5%eth0")).toBe("2001:db8:1:2::/64");
    expect(callerNetwork("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
  });

  it("reads an IPv4-mapped IPv6 tail as its IPv4 address", () => {
    expect(callerNetwork("::ffff:192.0.2.1")).toBe("192.0.2.1");
    expect(callerNetwork("[::ffff:198.51.100.9]:443")).toBe("198.51.100.9");
  });

  it("is undefined for an absent or malformed entry", () => {
    expect(callerNetwork(undefined)).toBeUndefined();
    expect(callerNetwork("")).toBeUndefined();
    expect(callerNetwork("   ")).toBeUndefined();
    expect(callerNetwork("not-an-address")).toBeUndefined();
    expect(callerNetwork("2001:db8::1::2")).toBeUndefined();
    expect(callerNetwork("[nonsense]")).toBeUndefined();
    expect(callerNetwork("999.0.2.1")).toBeUndefined();
  });
});

describe("callerKey", () => {
  it("keys a network on its pseudonym, and every malformed entry on the shared bucket", () => {
    const key = callerKey(SECRET, "203.0.113.7:443");
    expect(key).toBe(callerKey(SECRET, "203.0.113.7"));
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    // The address itself never appears in the key (SEC-05).
    expect(key).not.toContain("203.0.113.7");

    expect(callerKey(SECRET, undefined)).toBe(UNADDRESSED_CALLER);
    expect(callerKey(SECRET, "not-an-address")).toBe(UNADDRESSED_CALLER);
    // Two addresses of one /64 spend one window.
    expect(callerKey(SECRET, "2001:db8:1:2::5")).toBe(callerKey(SECRET, "2001:db8:1:2::6"));
  });
});

describe("the two refusals", () => {
  /** A limiter that records each take and answers with the window's verdict. */
  function recorder(answer: { allowed: boolean; retry_after_seconds?: number }) {
    const takes: { capability: string; principalSub: string; limit: string }[] = [];
    const limiter: RateLimiter = {
      take: async (args) => {
        takes.push(args);
        return answer;
      },
    };
    return { limiter, takes };
  }

  it("refuses a spent caller window with its own retry-after, keyed on the address's pseudonym", async () => {
    const { limiter, takes } = recorder({ allowed: false, retry_after_seconds: 7 });
    const limits = createAuthorizeLimits(limiter, SECRET);

    const refusal = limits.admitCaller("203.0.113.7:443");
    await expect(refusal).rejects.toBeInstanceOf(AuthorizeThrottled);
    const error = await refusal.catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({
      name: "AuthorizeThrottled",
      code: "temporarily_unavailable",
      bound: "caller",
      retryAfterSeconds: 7,
    });

    expect(takes).toEqual([
      {
        capability: AUTHORIZE_CALLER_LIMIT_KEY,
        principalSub: callerKey(SECRET, "203.0.113.7:443"),
        limit: AUTHORIZE_CALLER_LIMIT,
      },
    ]);
  });

  it("defaults the retry-after to 60 for a spent person window", async () => {
    const { limiter, takes } = recorder({ allowed: false });
    const limits = createAuthorizeLimits(limiter, SECRET);

    const error = await limits.admitPerson("client_notes", "usr_person").catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({
      name: "AuthorizeThrottled",
      code: "temporarily_unavailable",
      bound: "person",
      retryAfterSeconds: 60,
    });

    expect(takes).toEqual([
      {
        capability: AUTHORIZE_PERSON_LIMIT_KEY,
        principalSub: personKey("client_notes", "usr_person"),
        limit: AUTHORIZE_PERSON_LIMIT,
      },
    ]);
  });
});
