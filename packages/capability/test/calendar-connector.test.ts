import { describe, expect, it, vi } from "vitest";
import { buildAuthzContext } from "../src/context.js";
import { captureLogger } from "../src/testing.js";
import {
  ConnectorError,
  createAcmeCalendarConnector,
  type ConnectorTokenRow,
  type EncryptedSecret,
  type TokenCipherContext,
} from "../src/examples/calendar-connector/acme-calendar.js";

function user(sub = "usr_alice") {
  return buildAuthzContext({
    principal: { sub, type: "user" },
    acting_for: { sub, type: "user" },
    roles: [],
    scopes: ["calendar.connect"],
    claims: "fresh",
    token: { jti: "jti-1", iss: "kernel", aud: "calendar", exp: 2_000_000_000 },
  });
}

/** A principal that is no interactive user acting for themselves: a service, or a user acting for someone else. */
function notInteractive(principal: { sub: string; type: "user" | "service" }, actingFor: { sub: string; type: "user" | "service" }) {
  return buildAuthzContext({
    principal,
    acting_for: actingFor,
    roles: [],
    scopes: ["calendar.connect"],
    claims: "fresh",
    token: { jti: "jti-1", iss: "kernel", aud: "calendar", exp: 2_000_000_000 },
  });
}

function harness() {
  let now = 1_000_000;
  let row: ConnectorTokenRow | undefined;
  const attempts = new Map<string, {
    userSub: string;
    verifier: string;
    redirectUri: string;
    expiresAt: number;
  }>();
  const requests: Array<{ url: string; body: URLSearchParams }> = [];
  const cipherCalls: Array<{ op: "encrypt" | "decrypt"; value: string; context: TokenCipherContext | undefined }> = [];
  let providerResponse:
    | "valid"
    | "rejected"
    | "malformed"
    | "exchangeOmitsRefresh"
    | "refreshOmitsToken"
    | "invalidGrant"
    | "unavailable"
    | "rotating" = "valid";
  /** The `rotating` vendor's one live refresh token: a refresh spends it and issues the next (RFC 9700 §4.14.2). */
  let liveRefreshToken = "refresh-1";
  /** While set, the `rotating` vendor answers a spent refresh token only after the next token write lands. */
  let refuseAfterWrite = false;
  let writes = 0;
  /** Settled, and emptied, by each token write. */
  let onWrite: (() => void)[] = [];
  const wrote = (): void => {
    writes += 1;
    const waiting = onWrite;
    onWrite = [];
    for (const settle of waiting) settle();
  };
  /** The lifetime a valid answer grants; under the refresh margin, every read refreshes. */
  let expiresIn = 3_600;
  /** The scope the vendor grants; the connector asks for `calendar.read calendar.write`. */
  let grantedScope = "calendar.read calendar.write";
  /** While set, a refresh request waits on it after it reaches the vendor. */
  let refreshGate: { reached: () => void; open: Promise<void> } | undefined;
  const logger = captureLogger();
  const fetchStub = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(input), body: init?.body as URLSearchParams });
    // Numbered on arrival: an answer held at the vendor keeps its own number.
    const n = String(requests.length);
    if (providerResponse === "rejected") {
      return new Response("adversarial vendor details", { status: 401 });
    }
    if (providerResponse === "malformed") return new Response("not json", { status: 200 });
    if (providerResponse === "exchangeOmitsRefresh" && requests.length === 1) {
      return Response.json({ access_token: "access-1", scope: grantedScope, expires_in: 3_600 });
    }
    if (providerResponse === "refreshOmitsToken" && requests.length > 1) {
      return Response.json({ access_token: "access-2", scope: grantedScope, expires_in: 3_600 });
    }
    const refreshing = (init?.body as URLSearchParams).get("grant_type") === "refresh_token";
    if (refreshing && providerResponse === "invalidGrant") {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    if (refreshing && providerResponse === "unavailable") return new Response("try later", { status: 503 });
    if (refreshing && refreshGate !== undefined) {
      const gate = refreshGate;
      refreshGate = undefined;
      gate.reached();
      await gate.open;
    }
    if (refreshing && providerResponse === "rotating") {
      if ((init?.body as URLSearchParams).get("refresh_token") !== liveRefreshToken) {
        if (refuseAfterWrite) await new Promise<void>((resolve) => onWrite.push(resolve));
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      liveRefreshToken = `refresh-${String(requests.length)}`;
    }
    return Response.json({
      access_token: `access-${n}`,
      refresh_token: `refresh-${n}`,
      scope: grantedScope,
      expires_in: expiresIn,
    });
  });
  const connector = createAcmeCalendarConnector({
    config: {
      clientId: "client-id",
      clientSecret: "typed-config-secret",
      authorizationEndpoint: "https://calendar.example.test/oauth/authorize",
      tokenEndpoint: "https://calendar.example.test/oauth/token",
      redirectUriAllowlist: ["https://app.test/connect/callback"],
    },
    tokens: {
      async find(userSub, provider) {
        return row?.user_sub === userSub && row.provider === provider ? row : undefined;
      },
      async save(value) {
        // `updated_at` rises past a replaced row's, as the port asks.
        const replaced = row?.user_sub === value.user_sub && row.provider === value.provider ? row : undefined;
        row = replaced === undefined ? value : { ...value, updated_at: Math.max(value.updated_at, replaced.updated_at + 1) };
        wrote();
      },
      async replace(value, readUpdatedAt) {
        if (row?.user_sub !== value.user_sub || row.updated_at !== readUpdatedAt) return false;
        row = value;
        wrote();
        return true;
      },
    },
    attempts: {
      async save(attempt) {
        attempts.set(attempt.state, {
          userSub: attempt.userSub,
          verifier: attempt.verifier,
          redirectUri: attempt.redirectUri,
          expiresAt: attempt.expiresAt,
        });
      },
      async consume(state, userSub) {
        const attempt = attempts.get(state);
        if (attempt?.userSub !== userSub) return undefined;
        attempts.delete(state);
        return attempt === undefined
          ? undefined
          : {
            verifier: attempt.verifier,
            redirectUri: attempt.redirectUri,
            expiresAt: attempt.expiresAt,
          };
      },
    },
    // Records the context each token is sealed and opened under: a real cipher binds it as associated data.
    cipher: {
      async encrypt(value, context) {
        cipherCalls.push({ op: "encrypt", value, context });
        return `sealed:${value}` as EncryptedSecret;
      },
      async decrypt(value, context) {
        const plain = value.replace(/^sealed:/, "");
        cipherCalls.push({ op: "decrypt", value: plain, context });
        return plain;
      },
    },
    fetch: fetchStub as typeof fetch,
    logger,
    now: () => now,
    newOpaqueValue: vi.fn()
      .mockReturnValueOnce("state-1")
      .mockReturnValueOnce("verifier-1")
      .mockImplementation(() => `opaque-${String(attempts.size + requests.length)}-${String(Math.random()).slice(2)}`),
    challengeFor: async (verifier) => `challenge:${verifier}`,
  });
  return {
    connector,
    logger,
    requests,
    cipherCalls,
    row: () => row,
    writes: () => writes,
    attempts: () => attempts.size,
    advance(ms: number) { now += ms; },
    rejectProvider() { providerResponse = "rejected"; },
    returnMalformedProviderData() { providerResponse = "malformed"; },
    omitRefreshTokenOnExchange() { providerResponse = "exchangeOmitsRefresh"; },
    omitRefreshTokenOnRefresh() { providerResponse = "refreshOmitsToken"; },
    refuseGrant() { providerResponse = "invalidGrant"; },
    beUnavailable() { providerResponse = "unavailable"; },
    rotateRefreshTokens(options: { refuseAfterWrite?: boolean } = {}) {
      providerResponse = "rotating";
      refuseAfterWrite = options.refuseAfterWrite ?? false;
    },
    answerValidly() { providerResponse = "valid"; },
    grantSeconds(seconds: number) { expiresIn = seconds; },
    /** The vendor grants less than the connector asked for. */
    narrowGrant() { grantedScope = "calendar.read"; },
    /** Holds the next refresh at the vendor: `reached` settles once it arrives, `release` lets it answer. */
    pauseNextRefresh() {
      let reached!: () => void;
      let release!: () => void;
      const arrived = new Promise<void>((resolve) => { reached = resolve; });
      refreshGate = { reached, open: new Promise<void>((resolve) => { release = resolve; }) };
      return { arrived, release };
    },
  };
}

describe("calendar connector reference", () => {
  it("binds the PKCE authorization attempt to an authenticated kernel user", async () => {
    const h = harness();
    const url = await h.connector.beginConnection(user(), "https://app.test/connect/callback");

    expect(url.origin + url.pathname).toBe("https://calendar.example.test/oauth/authorize");
    expect(url.searchParams.get("state")).toBe("state-1");
    expect(url.searchParams.get("code_challenge")).toBe("challenge:verifier-1");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  });

  it("refuses a connection begun by a service principal, saving no attempt and reaching no vendor", async () => {
    const h = harness();
    const service = notInteractive({ sub: "svc_scheduler", type: "service" }, { sub: "usr_alice", type: "user" });
    await expect(h.connector.beginConnection(service, "https://app.test/connect/callback"))
      .rejects.toMatchObject({ code: "connector_oauth_invalid" });
    expect(h.attempts()).toBe(0);
    expect(h.requests).toHaveLength(0);
  });

  it("refuses a callback from a principal acting for someone else, reaching no vendor", async () => {
    const h = harness();
    await h.connector.beginConnection(user(), "https://app.test/connect/callback");
    const delegated = notInteractive({ sub: "usr_bob", type: "user" }, { sub: "usr_alice", type: "user" });
    await expect(h.connector.completeConnection(delegated, { state: "state-1", code: "code" }))
      .rejects.toMatchObject({ code: "connector_oauth_invalid" });
    expect(h.requests).toHaveLength(0);
  });

  it("refuses a redirect URI outside the configured allowlist, saving no attempt", async () => {
    const h = harness();
    await expect(h.connector.beginConnection(user(), "https://evil.test/connect/callback"))
      .rejects.toMatchObject({ code: "connector_oauth_invalid" });
    expect(h.attempts()).toBe(0);
    expect(h.requests).toHaveLength(0);
  });

  it("exchanges once and stores only encrypted delegated tokens", async () => {
    const h = harness();
    await h.connector.beginConnection(user(), "https://app.test/connect/callback");
    await h.connector.completeConnection(user(), {
      state: "state-1",
      code: "one-time-code",
    });

    expect(h.requests[0]?.body.get("code_verifier")).toBe("verifier-1");
    expect(h.row()).toMatchObject({
      user_sub: "usr_alice",
      provider: "acme-calendar",
      access_token: "sealed:access-1",
      refresh_token: "sealed:refresh-1",
    });
    // Each token is sealed under its own row and column (SEC-24), so a ciphertext moved elsewhere fails to open.
    expect(h.cipherCalls).toHaveLength(2);
    expect(h.cipherCalls).toContainEqual({
      op: "encrypt", value: "access-1", context: { userSub: "usr_alice", provider: "acme-calendar", column: "access_token" },
    });
    expect(h.cipherCalls).toContainEqual({
      op: "encrypt", value: "refresh-1", context: { userSub: "usr_alice", provider: "acme-calendar", column: "refresh_token" },
    });
    await expect(h.connector.completeConnection(user(), {
      state: "state-1",
      code: "replayed-code",
    })).rejects.toMatchObject({ code: "connector_oauth_invalid" });
  });

  it("refuses a grant short of a requested scope, saving no token and echoing no scope text", async () => {
    const h = harness();
    await h.connector.beginConnection(user(), "https://app.test/connect/callback");
    h.narrowGrant();
    const refused = await h.connector.completeConnection(user(), { state: "state-1", code: "code" })
      .then(
        () => undefined,
        (err: unknown) => err,
      );
    expect(refused).toMatchObject({ code: "connector_oauth_invalid" });
    expect((refused as Error).message).not.toMatch(/calendar[.](read|write)/);
    expect(h.row()).toBeUndefined();
    expect(h.writes()).toBe(0);
    expect(JSON.stringify(h.logger.lines)).not.toMatch(/calendar[.](read|write)/);
  });

  it("refuses a callback under a different kernel subject", async () => {
    const h = harness();
    await h.connector.beginConnection(user(), "https://app.test/connect/callback");
    await expect(h.connector.completeConnection(user("usr_bob"), {
      state: "state-1",
      code: "code",
    })).rejects.toMatchObject({ code: "connector_oauth_invalid" });
    await expect(h.connector.completeConnection(user(), {
      state: "state-1",
      code: "code",
    })).resolves.toBeUndefined();
  });

  it("consumes but refuses an expired OAuth attempt", async () => {
    const h = harness();
    await h.connector.beginConnection(user(), "https://app.test/connect/callback");
    h.advance(10 * 60_000);
    await expect(h.connector.completeConnection(user(), {
      state: "state-1",
      code: "late-code",
    })).rejects.toMatchObject({ code: "connector_oauth_invalid" });
    expect(h.requests).toHaveLength(0);
  });

  it("returns a live token and refreshes an expiring token through the same boundary", async () => {
    const h = harness();
    await h.connector.beginConnection(user(), "https://app.test/connect/callback");
    await h.connector.completeConnection(user(), {
      state: "state-1",
      code: "code",
    });

    await expect(h.connector.getDelegatedToken("usr_alice")).resolves.toBe("access-1");
    h.advance(3_550_000);
    await expect(h.connector.getDelegatedToken("usr_alice")).resolves.toBe("access-2");
    expect(h.requests[1]?.body.get("grant_type")).toBe("refresh_token");
    expect(h.requests[1]?.body.get("refresh_token")).toBe("refresh-1");
    expect(h.row()?.access_token).toBe("sealed:access-2");
    const alice = { userSub: "usr_alice", provider: "acme-calendar" };
    expect(h.cipherCalls).toContainEqual({ op: "decrypt", value: "access-1", context: { ...alice, column: "access_token" } });
    expect(h.cipherCalls).toContainEqual({ op: "decrypt", value: "refresh-1", context: { ...alice, column: "refresh_token" } });
    expect(h.cipherCalls).toContainEqual({ op: "encrypt", value: "access-2", context: { ...alice, column: "access_token" } });
    expect(h.cipherCalls).toContainEqual({ op: "encrypt", value: "refresh-2", context: { ...alice, column: "refresh_token" } });
  });

  it("keeps the stored refresh token when a refresh answer omits one (RFC 6749 §6)", async () => {
    const h = harness();
    await h.connector.beginConnection(user(), "https://app.test/connect/callback");
    await h.connector.completeConnection(user(), { state: "state-1", code: "code" });
    h.omitRefreshTokenOnRefresh();
    h.advance(3_550_000);

    await expect(h.connector.getDelegatedToken("usr_alice")).resolves.toBe("access-2");
    expect(h.row()).toMatchObject({ access_token: "sealed:access-2", refresh_token: "sealed:refresh-1" });
    // The kept refresh token serves the next refresh too.
    h.advance(3_550_000);
    await expect(h.connector.getDelegatedToken("usr_alice")).resolves.toBe("access-2");
    expect(h.requests[2]?.body.get("refresh_token")).toBe("refresh-1");
  });

  it("still requires a refresh token in the code exchange's answer, storing nothing without one", async () => {
    const h = harness();
    await h.connector.beginConnection(user(), "https://app.test/connect/callback");
    h.omitRefreshTokenOnExchange();
    await expect(h.connector.completeConnection(user(), { state: "state-1", code: "code" }))
      .rejects.toMatchObject({ code: "connector_oauth_invalid" });
    expect(h.row()).toBeUndefined();
  });

  it("maps provider failures without returning or logging the response body", async () => {
    const h = harness();
    await h.connector.beginConnection(user(), "https://app.test/connect/callback");
    h.rejectProvider();
    await expect(h.connector.completeConnection(user(), {
      state: "state-1",
      code: "rejected-code",
    })).rejects.toEqual(new ConnectorError(
      "connector_oauth_rejected",
      "The calendar provider refused OAuth.",
    ));
    expect(h.row()).toBeUndefined();
    const line = h.logger.expectEvent("connector_call_failed", {
      provider: "acme-calendar",
      operation: "exchange_code",
      status: 401,
    });
    expect(line.level).toBe("warn");
    // OBS-10: no secret or vendor body reached any line.
    const written = JSON.stringify(h.logger.lines);
    for (const canary of ["rejected-code", "typed-config-secret", "adversarial vendor details", "verifier-1"]) {
      expect(written).not.toContain(canary);
    }
  });

  describe("CONN-03 3b: a refresh keeps the connection's data", () => {
    async function connected() {
      const h = harness();
      await h.connector.beginConnection(user(), "https://app.test/connect/callback");
      await h.connector.completeConnection(user(), { state: "state-1", code: "code" });
      h.advance(3_550_000);
      return h;
    }

    it("a reconnect during a refresh on an unmoved clock keeps the reconnect's token set", async () => {
      const h = harness();
      // Every read of this first set refreshes, all at one instant.
      h.grantSeconds(30);
      await h.connector.beginConnection(user(), "https://app.test/connect/callback");
      await h.connector.completeConnection(user(), { state: "state-1", code: "code" });
      const paused = h.pauseNextRefresh();
      const refreshing = h.connector.getDelegatedToken("usr_alice");
      await paused.arrived;

      h.grantSeconds(3_600);
      const again = await h.connector.beginConnection(user(), "https://app.test/connect/callback");
      await h.connector.completeConnection(user(), { state: again.searchParams.get("state") ?? "", code: "code-2" });
      const reconnected = h.row();
      paused.release();

      // The refresh read the first set; it loses to the reconnect stamped at the same instant, and rereads it.
      await expect(refreshing).resolves.toBe(reconnected?.access_token.replace(/^sealed:/, ""));
      expect(h.row()).toMatchObject({ access_token: reconnected?.access_token, refresh_token: reconnected?.refresh_token });
    });

    it("two concurrent refreshes do not overwrite each other: the loser rereads the winner's token set", async () => {
      const h = await connected();
      const [first, second] = await Promise.all([
        h.connector.getDelegatedToken("usr_alice"),
        h.connector.getDelegatedToken("usr_alice"),
      ]);
      expect(h.requests.filter((r) => r.body.get("grant_type") === "refresh_token")).toHaveLength(2);
      // One token set won and stays whole; both callers use it.
      expect(second).toBe(first);
      expect(h.row()).toMatchObject({
        access_token: `sealed:${first}`,
        refresh_token: `sealed:${first.replace("access", "refresh")}`,
        reconnect_needed: false,
      });
      expect(h.writes()).toBe(2);
    });

    it("a race loser refused the refresh token the winner rotated rereads after the winner's write, and marks nothing", async () => {
      const h = await connected();
      h.rotateRefreshTokens({ refuseAfterWrite: true });
      const [first, second] = await Promise.all([
        h.connector.getDelegatedToken("usr_alice"),
        h.connector.getDelegatedToken("usr_alice"),
      ]);
      expect([first, second]).toEqual(["access-2", "access-2"]);
      expect(h.row()).toMatchObject({ access_token: "sealed:access-2", refresh_token: "sealed:refresh-2", reconnect_needed: false });
    });

    it("a loser's refusal that lands before the winner's write is overwritten by the winner's token set", async () => {
      const h = await connected();
      h.rotateRefreshTokens();
      const [first, second] = await Promise.allSettled([
        h.connector.getDelegatedToken("usr_alice"),
        h.connector.getDelegatedToken("usr_alice"),
      ]);
      expect(first).toEqual({ status: "fulfilled", value: "access-2" });
      // The loser's own call saw the mark it wrote; the connection does not keep it.
      expect(second).toMatchObject({ status: "rejected", reason: { code: "connector_reconnect_needed" } });
      expect(h.row()).toMatchObject({ access_token: "sealed:access-2", refresh_token: "sealed:refresh-2", reconnect_needed: false });
      const sent = h.requests.length;
      await expect(h.connector.getDelegatedToken("usr_alice")).resolves.toBe("access-2");
      expect(h.requests).toHaveLength(sent);
    });

    it("invalid_grant marks the connection reconnect-needed and keeps its tokens", async () => {
      const h = await connected();
      const before = h.row();
      h.refuseGrant();
      await expect(h.connector.getDelegatedToken("usr_alice")).rejects.toMatchObject({ code: "connector_reconnect_needed" });
      expect(h.row()).toMatchObject({
        user_sub: "usr_alice",
        access_token: before?.access_token,
        refresh_token: before?.refresh_token,
        scope: before?.scope,
        reconnect_needed: true,
      });
      // Marked, the connection asks for a reconnect without calling the vendor again.
      const sent = h.requests.length;
      await expect(h.connector.getDelegatedToken("usr_alice")).rejects.toMatchObject({ code: "connector_reconnect_needed" });
      expect(h.requests).toHaveLength(sent);
    });

    it("a transient failure keeps the token set unchanged", async () => {
      const h = await connected();
      const before = h.row();
      h.beUnavailable();
      await expect(h.connector.getDelegatedToken("usr_alice")).rejects.toMatchObject({ code: "connector_oauth_rejected" });
      expect(h.row()).toEqual(before);
      // The next call refreshes with the token set it kept.
      h.answerValidly();
      await expect(h.connector.getDelegatedToken("usr_alice")).resolves.toMatch(/^access-/);
      expect(h.requests.at(-1)?.body.get("refresh_token")).toBe("refresh-1");
    });
  });

  it("maps a malformed successful vendor response", async () => {
    const h = harness();
    await h.connector.beginConnection(user(), "https://app.test/connect/callback");
    h.returnMalformedProviderData();
    await expect(h.connector.completeConnection(user(), {
      state: "state-1",
      code: "code",
    })).rejects.toMatchObject({ code: "connector_oauth_invalid" });
    expect(h.row()).toBeUndefined();
    h.logger.expectEvent("connector_call_failed", { provider: "acme-calendar", operation: "exchange_code" });
  });
});
