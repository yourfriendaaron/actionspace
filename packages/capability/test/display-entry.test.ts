/**
 * The display entry (`IDN-09` 9a, RFC 8628): the device grant, the session the
 * app seals, the rotating refresh token and the in-memory access token.
 *
 * SECURITY: the refresh token appears only inside the sealed session value the
 * port holds. It is never in a returned body, a URL, browser storage or a log
 * line, and `invalid_grant` ends the session.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDisplayEntry,
  createDisplayTokenCache,
  resetDisplayTokenCache,
  type DisplayEntryOptions,
  type DisplayFetch,
  type SessionPort,
} from "../src/index.js";
import { captureLogger } from "../src/testing.js";

const KERNEL = "https://kernel.fixture.test";
const CLIENT = "cli_invoices";
const SECRET = "fixture-client-secret";
const DEVICE = "device-code-secret";
const REFRESH = "refresh-token-secret";
const ACCESS = token({ sub: "dsp_office", jti: "tok_1", exp: 1_000_000 });

/** A JWT-shaped value with the payload a test needs; the entry reads `sub` only. */
function token(payload: Record<string, unknown>): string {
  return `header.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`;
}

/** A seal that is reversible and never holds the plaintext, as the app's AES-GCM cookie is. */
function sealingSession(): { port: SessionPort; values: string[]; reads: () => string | undefined } {
  let held: string | undefined;
  const values: string[] = [];
  return {
    port: {
      get: () => (held === undefined ? undefined : Buffer.from(held.slice("sealed:".length), "base64url").toString("utf8")),
      set(value) {
        values.push(value);
        held = `sealed:${Buffer.from(value, "utf8").toString("base64url")}`;
      },
      clear() {
        values.push("<cleared>");
        held = undefined;
      },
    },
    values,
    reads: () => held,
  };
}

interface Call {
  url: string;
  body: URLSearchParams;
}

function kernel(answers: Array<Response | (() => Response | Promise<Response>)>): { fetch: DisplayFetch; calls: Call[] } {
  const calls: Call[] = [];
  let index = 0;
  return {
    calls,
    fetch: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push({ url, body: new URLSearchParams(String(init?.body ?? "")) });
      const answer = answers[index];
      index += 1;
      if (answer === undefined) throw new Error(`unexpected request ${index}`);
      return typeof answer === "function" ? answer() : answer;
    },
  };
}

const authorization = (): Response =>
  Response.json(
    {
      device_code: DEVICE,
      user_code: "ABCD2345",
      verification_uri: `${KERNEL}/admin/displays`,
      verification_uri_complete: `${KERNEL}/admin/displays?user_code=ABCD2345`,
      expires_in: 600,
      interval: 5,
    },
    { status: 200 },
  );

/** Every console method and both process streams, so a token in any of them fails the test. */
function captureOutput(): { lines: string[]; restore(): void } {
  const lines: string[] = [];
  const record = (...args: unknown[]): void => {
    lines.push(
      args
        .map((value) => {
          if (typeof value === "string") return value;
          try {
            return JSON.stringify(value) ?? String(value);
          } catch {
            return String(value);
          }
        })
        .join(" "),
    );
  };
  const spies = [
    vi.spyOn(console, "log").mockImplementation(record),
    vi.spyOn(console, "info").mockImplementation(record),
    vi.spyOn(console, "warn").mockImplementation(record),
    vi.spyOn(console, "error").mockImplementation(record),
    vi.spyOn(console, "debug").mockImplementation(record),
    vi.spyOn(console, "trace").mockImplementation(record),
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      lines.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }),
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      lines.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }),
  ];
  return {
    lines,
    restore() {
      for (const spy of spies) spy.mockRestore();
    },
  };
}

const minted = (refresh = REFRESH, expires = 300): Response =>
  Response.json({
    access_token: ACCESS,
    token_type: "Bearer",
    expires_in: expires,
    scope: "invoices:read",
    refresh_token: refresh,
    jti: "tok_1",
  });

const pending = (): Response => Response.json({ error: "authorization_pending" }, { status: 400 });
const slowDown = (): Response => Response.json({ error: "slow_down" }, { status: 400 });
const invalidGrant = (): Response => Response.json({ error: "invalid_grant" }, { status: 400 });
const invalidClient = (): Response => Response.json({ error: "invalid_client" }, { status: 401 });

/** The fixed reasons the entry logged, in order. */
function reasons(log: ReturnType<typeof captureLogger>): unknown[] {
  return log.events("display_entry_failed").map((line) => line.fields["reason"]);
}

let now = 1_000_000;

beforeEach(() => {
  now = 1_000_000;
  resetDisplayTokenCache();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function entry(
  session: SessionPort,
  fetch: DisplayFetch,
  cache = createDisplayTokenCache(),
  overrides: Partial<DisplayEntryOptions> = {},
) {
  return createDisplayEntry({
    kernel: KERNEL,
    clientId: CLIENT,
    clientSecret: () => SECRET,
    session,
    fetch,
    cache,
    now: () => now,
    logger: captureLogger(),
    ...overrides,
  });
}

describe("the display's enrollment", () => {
  it("asks for a code, shows only the user code, and keeps the device code in the sealed session", async () => {
    const session = sealingSession();
    const { fetch, calls } = kernel([authorization]);
    const display = entry(session.port, fetch);

    const state = await display.session();
    expect(state).toEqual({
      state: "pending",
      enrollment: {
        userCode: "ABCD2345",
        verificationUri: `${KERNEL}/admin/displays`,
        expiresIn: 600,
        interval: 5,
      },
    });
    expect(calls[0]?.url).toBe(`${KERNEL}/device_authorization`);
    expect(calls[0]?.body.get("client_id")).toBe(CLIENT);
    // The device code is in the sealed value, never in the answer.
    expect(JSON.stringify(state)).not.toContain(DEVICE);
    expect(JSON.stringify(state)).not.toContain(REFRESH);
    expect(session.values.some((value) => value.includes(DEVICE))).toBe(true);
  });

  it("answers pending and slow_down without losing the code, and waits out the interval each time", async () => {
    const session = sealingSession();
    const { fetch, calls } = kernel([authorization, pending, slowDown]);
    const display = entry(session.port, fetch);
    await display.session();
    // Inside the enrollment interval the entry answers the stored state alone.
    now += 1_000;
    expect(await display.session()).toMatchObject({ state: "pending", enrollment: { userCode: "ABCD2345" } });
    expect(calls).toHaveLength(1);
    now += 4_000;
    const first = await display.session();
    expect(first).toMatchObject({ state: "pending", enrollment: { userCode: "ABCD2345", interval: 5 } });
    // slow_down adds five seconds to the interval the answer reports.
    now += 5_000;
    const second = await display.session();
    expect(second).toMatchObject({ state: "pending", enrollment: { userCode: "ABCD2345", interval: 10 } });
    expect(calls[1]?.body.get("device_code")).toBe(DEVICE);
    expect(calls[2]?.body.get("device_code")).toBe(DEVICE);
    expect(calls[1]?.url).toBe(`${KERNEL}/token`);
  });

  it("makes one token call for two session calls a second apart", async () => {
    const session = sealingSession();
    const { fetch, calls } = kernel([authorization, pending]);
    const display = entry(session.port, fetch);
    await display.session();
    now += 5_000;
    expect(await display.session()).toMatchObject({ state: "pending", enrollment: { userCode: "ABCD2345" } });
    now += 1_000;
    expect(await display.session()).toMatchObject({ state: "pending", enrollment: { userCode: "ABCD2345" } });
    expect(calls.filter((call) => call.url === `${KERNEL}/token`)).toHaveLength(1);
  });

  it("stores the minted refresh token only in the sealed session, and never returns it", async () => {
    const session = sealingSession();
    const { fetch, calls } = kernel([authorization, minted]);
    const display = entry(session.port, fetch);
    await display.session();
    now += 5_000;
    const enrolled = await display.session();
    expect(enrolled).toEqual({ state: "enrolled" });
    const returned = JSON.stringify(enrolled);
    expect(returned).not.toContain(REFRESH);
    expect(returned).not.toContain(ACCESS);
    // The stored session carries the refresh token; the port sealed it.
    expect(session.values.some((value) => value.includes(REFRESH))).toBe(true);
    expect(session.reads()).not.toContain(REFRESH);
    // The token endpoint's body may carry the secret; no URL ever does.
    for (const call of calls) {
      expect(call.url).not.toContain(REFRESH);
      expect(call.url).not.toContain(SECRET);
      expect(call.url).not.toContain(DEVICE);
    }
    // The secret is authenticated as a confidential client, in the form body.
    expect(calls[1]?.body.get("client_secret")).toBe(SECRET);
  });

  it("answers only the access token and its expiry, before and after a rotation", async () => {
    const session = sealingSession();
    const cache = createDisplayTokenCache();
    const { fetch } = kernel([authorization, minted(REFRESH, 300), minted("refresh-token-2", 300)]);
    const display = entry(session.port, fetch, cache);
    await display.session();
    now += 5_000;
    await display.session();

    const first = await display.accessToken();
    // The whole object, not one field: no seal and no refresh token cross here.
    expect(first).toEqual({ accessToken: ACCESS, expiresAt: now + 300_000 - 5_000 });
    const firstText = JSON.stringify(first);
    expect(firstText).not.toContain(REFRESH);
    expect(firstText).not.toContain("sealed");

    now += 301_000;
    const rotated = await display.accessToken();
    expect(rotated).toEqual({ accessToken: ACCESS, expiresAt: now + 300_000 - 5_000 });
    const rotatedText = JSON.stringify(rotated);
    expect(rotatedText).not.toContain(REFRESH);
    expect(rotatedText).not.toContain("refresh-token-2");
    expect(rotatedText).not.toContain("sealed");
  });

  it("never reads or writes browser storage or the location", async () => {
    const session = sealingSession();
    const { fetch } = kernel([authorization, minted]);
    const writes = vi.fn(() => {
      throw new Error("browser storage must not be touched");
    });
    const location = vi.fn(() => {
      throw new Error("the location must not be read");
    });
    vi.stubGlobal("sessionStorage", { getItem: writes, setItem: writes, removeItem: writes });
    vi.stubGlobal("localStorage", { getItem: writes, setItem: writes, removeItem: writes });
    const originalLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
    Object.defineProperty(globalThis, "location", { configurable: true, get: location });
    const display = entry(session.port, fetch);
    await display.session();
    now += 5_000;
    expect(JSON.stringify(await display.session())).not.toContain(REFRESH);
    expect(writes).not.toHaveBeenCalled();
    expect(location).not.toHaveBeenCalled();
    if (originalLocation === undefined) delete (globalThis as { location?: unknown }).location;
    else Object.defineProperty(globalThis, "location", originalLocation);
  });

  it("logs no code, token or secret during enrollment, rotation and invalid_grant", async () => {
    const session = sealingSession();
    const { fetch } = kernel([authorization, minted(REFRESH, 1), minted("refresh-token-2", 1), invalidGrant, authorization]);
    const output = captureOutput();
    try {
      const display = entry(session.port, fetch);
      await display.session();
      now += 5_000;
      await display.session();
      now += 1_000;
      await display.accessToken();
      now += 1_000;
      await display.session();
    } finally {
      output.restore();
    }
    const logged = output.lines.join("\n");
    expect(logged).not.toContain(DEVICE);
    expect(logged).not.toContain(REFRESH);
    expect(logged).not.toContain("refresh-token-2");
    expect(logged).not.toContain(SECRET);
    expect(logged).not.toContain(ACCESS);
  });
});

describe("the display's refresh family", () => {
  it("rotates the refresh token on every redemption and serves the cached access token meanwhile", async () => {
    const session = sealingSession();
    const cache = createDisplayTokenCache();
    const { fetch, calls } = kernel([authorization, minted(REFRESH), minted("refresh-token-2", 60)]);
    const display = entry(session.port, fetch, cache);
    await display.session();
    now += 5_000;
    await display.session();
    const first = await display.accessToken();
    expect(first?.accessToken).toBe(ACCESS);
    // Cached: no third token call while the token is live.
    expect(calls).toHaveLength(2);
    const second = await display.accessToken();
    expect(second?.accessToken).toBe(ACCESS);
    expect(calls).toHaveLength(2);
    // A spent access token redeems the refresh token, which rotates.
    now += 301_000;
    const third = await display.accessToken();
    expect(third?.accessToken).toBe(ACCESS);
    expect(calls).toHaveLength(3);
    expect(calls[2]?.body.get("refresh_token")).toBe(REFRESH);
    // The session now holds the rotated token, never the spent one.
    expect(session.values.at(-1)).toContain("refresh-token-2");
    expect(session.values.at(-1)).not.toContain(REFRESH);
  });

  it("refreshes a spent access token single-flight, so two requests redeem once", async () => {
    const session = sealingSession();
    const cache = createDisplayTokenCache();
    const { fetch, calls } = kernel([authorization, minted(REFRESH, 1), minted("refresh-token-2", 300)]);
    const display = entry(session.port, fetch, cache);
    await display.session();
    now += 5_000;
    await display.session();
    now += 2_000;
    const [left, right] = await Promise.all([display.accessToken(), display.accessToken()]);
    expect(left?.accessToken).toBe(ACCESS);
    expect(right?.accessToken).toBe(ACCESS);
    expect(calls.filter((call) => call.body.get("grant_type") === "refresh_token")).toHaveLength(1);
    expect(session.values.at(-1)).toContain("refresh-token-2");
  });

  it("refreshes one burning refresh token once for two callers sharing the cache", async () => {
    const first = sealingSession();
    first.port.set(JSON.stringify({ v: 1, refreshToken: REFRESH }));
    const second = sealingSession();
    second.port.set(JSON.stringify({ v: 1, refreshToken: REFRESH }));
    const cache = createDisplayTokenCache();
    const { fetch, calls } = kernel([minted("refresh-token-2", 300)]);
    const left = entry(first.port, fetch, cache);
    const right = entry(second.port, fetch, cache);
    const [a, b] = await Promise.all([left.accessToken(), right.accessToken()]);
    expect(a?.accessToken).toBe(ACCESS);
    expect(b?.accessToken).toBe(ACCESS);
    expect(calls.filter((call) => call.body.get("grant_type") === "refresh_token")).toHaveLength(1);
    // Both callers joined the redemption, so both cookies carry the new seal.
    expect(first.values.at(-1)).toContain("refresh-token-2");
    expect(second.values.at(-1)).toContain("refresh-token-2");
  });

  it("serves a retired cookie the access token alone within the grace, and writes no cookie", async () => {
    const current = sealingSession();
    current.port.set(JSON.stringify({ v: 1, refreshToken: REFRESH }));
    const cache = createDisplayTokenCache();
    const { fetch, calls } = kernel([minted("refresh-token-2", 300)]);
    const display = entry(current.port, fetch, cache);
    expect((await display.accessToken())?.accessToken).toBe(ACCESS);
    expect(calls).toHaveLength(1);
    const rotatedExpiry = now + 300_000 - 5_000;

    now += 5_000;
    const retired = sealingSession();
    retired.port.set(JSON.stringify({ v: 1, refreshToken: REFRESH }));
    const replay = entry(retired.port, fetch, cache);
    const answer = await replay.accessToken();
    expect(answer).toEqual({ accessToken: ACCESS, expiresAt: rotatedExpiry });
    // The retired session is left as it was: no new refresh token, no write.
    expect(retired.values).toHaveLength(1);
    expect(retired.values.some((value) => value.includes("refresh-token-2"))).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("keeps the grace with a five-second access lifetime, answering no token rather than replaying", async () => {
    const current = sealingSession();
    current.port.set(JSON.stringify({ v: 1, refreshToken: REFRESH }));
    const cache = createDisplayTokenCache();
    const { fetch, calls } = kernel([minted("refresh-token-2", 5)]);
    const display = entry(current.port, fetch, cache);
    expect((await display.accessToken())?.accessToken).toBe(ACCESS);
    expect(calls).toHaveLength(1);

    // The five-second access token has lapsed well inside the ten-second grace.
    now += 8_000;
    const retired = sealingSession();
    retired.port.set(JSON.stringify({ v: 1, refreshToken: REFRESH }));
    const replay = entry(retired.port, fetch, cache);
    expect(await replay.accessToken()).toBeUndefined();
    // Not replay: the kernel is not called and the retired cookie is not rewritten.
    expect(calls).toHaveLength(1);
    expect(retired.values).toHaveLength(1);
    expect(retired.values.some((value) => value.includes("refresh-token-2"))).toBe(false);
  });

  it("sends a retired cookie past the grace to the kernel, whose invalid_grant clears the session", async () => {
    const current = sealingSession();
    current.port.set(JSON.stringify({ v: 1, refreshToken: REFRESH }));
    const cache = createDisplayTokenCache();
    const { fetch, calls } = kernel([minted("refresh-token-2", 300), invalidGrant]);
    const display = entry(current.port, fetch, cache);
    expect((await display.accessToken())?.accessToken).toBe(ACCESS);
    expect(calls).toHaveLength(1);

    now += 11_000;
    const retired = sealingSession();
    retired.port.set(JSON.stringify({ v: 1, refreshToken: REFRESH }));
    const replay = entry(retired.port, fetch, cache);
    expect(await replay.accessToken()).toBeUndefined();
    expect(calls).toHaveLength(2);
    expect(calls[1]?.body.get("refresh_token")).toBe(REFRESH);
    expect(retired.values).toContain("<cleared>");
  });

  it("invalid_grant ends the session, clears the seal and starts a fresh enrollment", async () => {
    const session = sealingSession();
    const { fetch, calls } = kernel([authorization, minted(REFRESH, 1), invalidGrant, authorization]);
    const display = entry(session.port, fetch);
    await display.session();
    now += 5_000;
    await display.session();
    now += 2_000;
    const next = await display.session();
    expect(next).toMatchObject({ state: "pending", enrollment: { userCode: "ABCD2345" } });
    expect(session.values).toContain("<cleared>");
    expect(calls.at(-1)?.url).toBe(`${KERNEL}/device_authorization`);
  });

  it("starts no enrollment when told not to, with no session or after invalid_grant (API-06)", async () => {
    const empty = sealingSession();
    const idle = kernel([]);
    expect(await entry(empty.port, idle.fetch).session({ enroll: false })).toEqual({ state: "not_enrolled" });
    expect(idle.calls).toHaveLength(0);

    const session = sealingSession();
    const { fetch, calls } = kernel([authorization, minted(REFRESH, 1), invalidGrant]);
    const display = entry(session.port, fetch);
    await display.session();
    now += 5_000;
    await display.session();
    now += 2_000;
    expect(await display.session({ enroll: false })).toEqual({ state: "not_enrolled" });
    expect(calls.filter((call) => call.url === `${KERNEL}/device_authorization`)).toHaveLength(1);
  });

  it("starts no enrollment when told not to and the pending code has expired (API-06)", async () => {
    const session = sealingSession();
    const expired = (): Response => Response.json({ error: "expired_token" }, { status: 400 });
    const { fetch, calls } = kernel([authorization, expired]);
    const display = entry(session.port, fetch);
    await display.session();
    now += 600_000;
    expect(await display.session({ enroll: false })).toEqual({ state: "not_enrolled" });
    expect(calls.filter((call) => call.url === `${KERNEL}/device_authorization`)).toHaveLength(1);
  });

  it("keeps its keys to its bound, so an evicted token is retained nowhere", async () => {
    const cache = createDisplayTokenCache(2);
    const established = ["refresh-a", "refresh-b", "refresh-c"];
    const { fetch, calls } = kernel([minted("refresh-b", 300), minted("refresh-c", 300), minted("refresh-d", 300)]);
    for (const token of established) {
      const session = sealingSession();
      session.port.set(JSON.stringify({ v: 1, refreshToken: token }));
      await entry(session.port, fetch, cache).accessToken();
      now += 301_000;
    }
    expect(calls).toHaveLength(3);
    // A rotation remembers the presented token and the minted one; the bound drops the oldest.
    expect([...cache.keys()]).toEqual(["refresh-c", "refresh-d"]);
    expect([...cache.keys()]).not.toContain("refresh-a");
    expect([...cache.keys()]).not.toContain("refresh-b");
  });

  it("signOut revokes the family once and clears the seal", async () => {
    const session = sealingSession();
    const { fetch, calls } = kernel([authorization, minted(REFRESH), new Response(null, { status: 200 })]);
    const display = entry(session.port, fetch);
    await display.session();
    now += 5_000;
    await display.session();
    await display.signOut();
    const revoke = calls.at(-1);
    expect(revoke?.url).toBe(`${KERNEL}/revoke`);
    expect(revoke?.body.get("token")).toBe(REFRESH);
    expect(session.values.at(-1)).toBe("<cleared>");
    expect(await display.accessToken()).toBeUndefined();
  });
});

describe("the display entry's fallbacks", () => {
  it("logs no_token when the sealed session carries no refresh token", async () => {
    const session = sealingSession();
    session.port.set(JSON.stringify({ v: 1 }));
    const log = captureLogger();
    const display = entry(session.port, kernel([]).fetch, undefined, { logger: log });
    expect(await display.accessToken()).toBeUndefined();
    expect(reasons(log)).toEqual(["no_token"]);
  });

  it("logs no_secret and sends no request when the app holds no client secret", async () => {
    const session = sealingSession();
    session.port.set(JSON.stringify({ v: 1, refreshToken: REFRESH }));
    const { fetch, calls } = kernel([]);
    const log = captureLogger();
    const display = entry(session.port, fetch, undefined, { logger: log, clientSecret: () => "" });
    expect(await display.accessToken()).toBeUndefined();
    expect(calls).toHaveLength(0);
    expect(reasons(log)).toEqual(["no_secret"]);
  });

  it("logs no_response_body when the token answer omits the refresh token", async () => {
    const session = sealingSession();
    session.port.set(JSON.stringify({ v: 1, refreshToken: REFRESH }));
    const log = captureLogger();
    const { fetch } = kernel([Response.json({ access_token: ACCESS, token_type: "Bearer", expires_in: 300 })]);
    const display = entry(session.port, fetch, undefined, { logger: log });
    expect(await display.accessToken()).toBeUndefined();
    expect(reasons(log)).toEqual(["no_response_body"]);
    expect(session.values.at(-1)).toBe("<cleared>");
  });

  it("logs request_failed when the kernel cannot be reached", async () => {
    const session = sealingSession();
    session.port.set(JSON.stringify({ v: 1, refreshToken: REFRESH }));
    const log = captureLogger();
    const { fetch } = kernel([
      () => {
        throw new Error("network down");
      },
    ]);
    const display = entry(session.port, fetch, undefined, { logger: log });
    expect(await display.accessToken()).toBeUndefined();
    expect(reasons(log)).toEqual(["request_failed"]);
  });

  it("fails a refresh against a stalled kernel within its deadline, once, instead of hanging (ARCH-21b)", async () => {
    const session = sealingSession();
    session.port.set(JSON.stringify({ v: 1, refreshToken: REFRESH }));
    const log = captureLogger();
    const { fetch, calls } = kernel([() => new Promise<Response>(() => undefined)]);
    const display = entry(session.port, fetch, undefined, { logger: log, timeoutMs: 50 });
    // real time: the 50 ms deadline cuts a stall that never answers off, and the bound is forty times it.
    const started = Date.now();
    expect(await display.accessToken()).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(2_000);
    // A repeated redemption would be refresh-token reuse, which ends the family.
    expect(calls).toHaveLength(1);
    expect(reasons(log)).toEqual(["request_failed"]);
    expect(log.events("outbound_call_failed").map((line) => line.fields)).toEqual([
      expect.objectContaining({ method: "POST", target: "kernel_token", reason: "timeout", will_retry: false }),
    ]);
    // The seal stands: a stalled kernel ends nothing.
    expect(session.values).not.toContain("<cleared>");
  });

  it("logs invalid_client and answers unavailable instead of starting a new enrollment", async () => {
    const session = sealingSession();
    const { fetch, calls } = kernel([authorization, invalidClient]);
    const log = captureLogger();
    const display = entry(session.port, fetch, undefined, { logger: log });
    await display.session();
    now += 5_000;
    expect(await display.session()).toEqual({ state: "unavailable" });
    // Between polls the refusal stands, rather than flashing the old code.
    now += 1_000;
    expect(await display.session()).toEqual({ state: "unavailable" });
    // One enrollment, one refused poll: never another device authorization.
    expect(calls.filter((call) => call.url === `${KERNEL}/device_authorization`)).toHaveLength(1);
    expect(calls.filter((call) => call.url === `${KERNEL}/token`)).toHaveLength(1);
    expect(reasons(log)).toEqual(["invalid_client"]);
    expect(session.values).not.toContain("<cleared>");
  });

  it("logs revoke_failed and still clears the seal when sign-out's revoke fails", async () => {
    const session = sealingSession();
    session.port.set(JSON.stringify({ v: 1, refreshToken: REFRESH }));
    const { fetch } = kernel([new Response(null, { status: 503 })]);
    const log = captureLogger();
    const display = entry(session.port, fetch, undefined, { logger: log });
    await display.signOut();
    expect(reasons(log)).toEqual(["revoke_failed"]);
    expect(session.values.at(-1)).toBe("<cleared>");
  });
});

