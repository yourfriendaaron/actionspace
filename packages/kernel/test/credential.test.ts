/**
 * The database credential port's two adapters and the pool's shutdown: the
 * static password presents its URL unchanged; the Azure managed identity
 * passes the URL as fields so `pg` keeps its password function
 * (node-postgres#2513), caches one token until a margin before its expiry,
 * shares one request between concurrent opens and bounds each attempt
 * through `fetchWithDeadline`, logging each failed one (`ARCH-21b`).
 */

import { Client } from "pg";
import { captureLogger } from "@yourfriendaaron/capability/testing";
import { describe, expect, it } from "vitest";
import {
  cachedPostgresToken,
  connectionFields,
  createManagedIdentityCredential,
  DEFAULT_POSTGRES_TOKEN_RESOURCE,
  fetchPostgresToken,
  POOL_WARMTH,
  postgresTokenFromBody,
  TOKEN_ATTEMPT_TIMEOUT_MS,
  TOKEN_ATTEMPTS,
  TOKEN_BUDGET_MS,
  TOKEN_REFRESH_MARGIN_MS,
} from "../src/adapters/azure-managed-identity/credential.js";
import type { PostgresToken } from "../src/adapters/azure-managed-identity/credential.js";
import { createStaticCredential } from "../src/adapters/static-credential/credential.js";
import { closeListener, closePool } from "../src/database.js";
import { createKernelLogger } from "../src/log-events.js";

const TOKEN_URL = "postgresql://kernel-app@pg.fixture.test:5432/kernel?sslmode=require";
const PASSWORD_URL = "postgresql://kernel-app:fixture-password@127.0.0.1:5432/kernel";

function capture(): { logger: ReturnType<typeof createKernelLogger>; lines: string[]; events: (name: string) => Record<string, unknown>[] } {
  const lines: string[] = [];
  const logger = createKernelLogger({ build: "fixture", strict: true, write: (line) => lines.push(line) });
  return {
    logger,
    lines,
    events: (name) => lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((entry) => entry["event"] === name),
  };
}

describe("the static-password credential", () => {
  it("presents the URL, password and all, as the connection string", () => {
    expect(createStaticCredential().connection(PASSWORD_URL, captureLogger())).toEqual({ connectionString: PASSWORD_URL });
  });
});

describe("the managed-identity credential's pool fields (node-postgres#2513)", () => {
  it("keeps a password function when the URL is passed as fields", () => {
    const settings = createManagedIdentityCredential({ endpoint: "http://identity.invalid/token", header: "h" }).connection(TOKEN_URL, captureLogger());
    const client = new Client(settings);
    expect(typeof client.password).toBe("function");
  });

  it("still clobbers the function beside a password-less URL string, the trap the fields avoid", () => {
    const client = new Client({ connectionString: TOKEN_URL, password: async () => "token" });
    expect(typeof client.password).not.toBe("function");
  });

  it("maps the URL to the fields the pool needs, with verify-full TLS unless sslmode disables it", () => {
    expect(connectionFields(TOKEN_URL)).toEqual({
      host: "pg.fixture.test",
      port: 5432,
      user: "kernel-app",
      database: "kernel",
      ssl: { rejectUnauthorized: true },
    });
    expect(connectionFields("postgresql://a@h/db?sslmode=disable").ssl).toBe(false);
    expect(connectionFields("postgresql://a@h/db").port).toBe(5432);
  });

  it("keeps one connection warm inside Azure's four-minute outbound idle drop", () => {
    expect(POOL_WARMTH).toEqual({ min: 1, idleTimeoutMillis: 120_000, keepAlive: true, keepAliveInitialDelayMillis: 60_000 });
    expect(POOL_WARMTH.idleTimeoutMillis).toBeLessThan(240_000);
  });
});

describe("the cached managed-identity token", () => {
  it("reads expires_on as epoch seconds, and leaves an absent or unreadable one undefined", () => {
    expect(postgresTokenFromBody({ access_token: "t", expires_on: "1760000000" })).toEqual({ token: "t", expiresAt: 1_760_000_000_000 });
    expect(postgresTokenFromBody({ access_token: "t" }).expiresAt).toBeUndefined();
    expect(postgresTokenFromBody({ access_token: "t", expires_on: "soon" }).expiresAt).toBeUndefined();
    expect(() => postgresTokenFromBody({ expires_on: "1760000000" })).toThrow(/no access_token/);
  });

  function source(tokens: PostgresToken[]): { fetchToken: () => Promise<PostgresToken>; calls: () => number } {
    let calls = 0;
    return {
      fetchToken: () => Promise.resolve(tokens[calls++] ?? { token: "spare", expiresAt: undefined }),
      calls: () => calls,
    };
  }

  it("reuses a token until the refresh margin before its expiry, then fetches a new one", async () => {
    let clock = 0;
    const expiresAt = 60 * 60_000;
    const s = source([{ token: "one", expiresAt }, { token: "two", expiresAt: 2 * expiresAt }]);
    const password = cachedPostgresToken(s.fetchToken, () => clock);
    expect(await password()).toBe("one");
    clock = expiresAt - TOKEN_REFRESH_MARGIN_MS - 1;
    expect(await password()).toBe("one");
    expect(s.calls()).toBe(1);
    clock = expiresAt - TOKEN_REFRESH_MARGIN_MS;
    expect(await password()).toBe("two");
    expect(s.calls()).toBe(2);
  });

  it("shares one request between concurrent opens", async () => {
    const s = source([{ token: "one", expiresAt: Date.now() + 60 * 60_000 }]);
    const password = cachedPostgresToken(s.fetchToken);
    expect(await Promise.all([password(), password(), password()])).toEqual(["one", "one", "one"]);
    expect(s.calls()).toBe(1);
  });

  it("keeps neither a failed request nor a token with no expiry", async () => {
    let calls = 0;
    const password = cachedPostgresToken(() => {
      calls += 1;
      return calls === 1 ? Promise.reject(new Error("stalled")) : Promise.resolve({ token: "t", expiresAt: undefined });
    });
    await expect(password()).rejects.toThrow("stalled");
    expect(await password()).toBe("t");
    expect(await password()).toBe("t");
    expect(calls).toBe(3);
  });

  it("asks one pool's endpoint once for every connection the token still covers", async () => {
    let calls = 0;
    const fetchImpl = (() => {
      calls += 1;
      return Promise.resolve(Response.json({ access_token: "t", expires_on: String(Math.floor(Date.now() / 1000) + 3600) }));
    }) as unknown as typeof fetch;
    const settings = createManagedIdentityCredential({ endpoint: "http://identity.invalid/token", header: "h" }, fetchImpl).connection(TOKEN_URL, captureLogger());
    if (!("password" in settings)) throw new Error("the managed identity passes a password function");
    expect(await settings.password()).toBe("t");
    expect(await settings.password()).toBe("t");
    expect(calls).toBe(1);
  });
});

describe("a bounded managed-identity token request", () => {
  const coordinates = { endpoint: "http://identity.invalid/msi/token", header: "h" };
  const ok = (): Response => Response.json({ access_token: "t", expires_on: "1760000000" });

  function endpoint(answers: (() => Response | Promise<Response>)[]): { fetchImpl: typeof fetch; signals: AbortSignal[]; urls: URL[] } {
    const signals: AbortSignal[] = [];
    const urls: URL[] = [];
    const fetchImpl = ((url: URL, init?: RequestInit) => {
      urls.push(url);
      if (init?.signal) signals.push(init.signal);
      const answer = answers[signals.length - 1];
      return answer === undefined ? Promise.reject(new Error("unexpected attempt")) : Promise.resolve().then(answer);
    }) as typeof fetch;
    return { fetchImpl, signals, urls };
  }

  const hung = (): Promise<Response> => Promise.reject(new DOMException("The operation timed out.", "TimeoutError"));

  it("fits its attempts inside the pool's ten-second connection timeout", () => {
    expect(TOKEN_ATTEMPTS * TOKEN_ATTEMPT_TIMEOUT_MS).toBeLessThan(10_000);
    expect(TOKEN_BUDGET_MS).toBeLessThan(10_000);
  });

  it("asks for the public cloud's PostgreSQL audience unless the coordinates name another", async () => {
    const plain = endpoint([ok]);
    await fetchPostgresToken(coordinates, { logger: captureLogger(), fetch: plain.fetchImpl });
    expect(plain.urls[0]?.searchParams.get("resource")).toBe(DEFAULT_POSTGRES_TOKEN_RESOURCE);
    const sovereign = endpoint([ok]);
    await fetchPostgresToken({ ...coordinates, resource: "https://sovereign.fixture.test" }, { logger: captureLogger(), fetch: sovereign.fetchImpl });
    expect(sovereign.urls[0]?.searchParams.get("resource")).toBe("https://sovereign.fixture.test");
  });

  it("bounds each attempt and tries again after one that gives no answer, logging the failed one by its fixed target", async () => {
    const e = endpoint([hung, ok]);
    const logger = captureLogger();
    expect(await fetchPostgresToken(coordinates, { logger, fetch: e.fetchImpl })).toEqual({ token: "t", expiresAt: 1_760_000_000_000 });
    expect(e.signals).toHaveLength(2);
    logger.expectEvent("outbound_call_failed", { method: "GET", target: "managed_identity_token", attempt: 1, will_retry: true });
    // Neither the endpoint nor the identity header reaches a line (`SEC-05`, `OBS-09`).
    expect(JSON.stringify(logger.lines)).not.toContain("identity.invalid");
  });

  it("stops a request whose shared deadline fires, so no open waits past it", async () => {
    const shared = new AbortController();
    const stalled = ((_url: URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      })) as typeof fetch;
    const pending = fetchPostgresToken(coordinates, { logger: captureLogger(), fetch: stalled, signal: shared.signal });
    shared.abort(new DOMException("shared deadline", "TimeoutError"));
    await expect(pending).rejects.toThrow("shared deadline");
  });

  it("tries again after a 5xx or a 429, not after a refusal, and never quotes the body", async () => {
    const logger = captureLogger();
    expect((await fetchPostgresToken(coordinates, { logger, fetch: endpoint([() => new Response(null, { status: 503 }), ok]).fetchImpl })).token).toBe("t");
    expect((await fetchPostgresToken(coordinates, { logger, fetch: endpoint([() => new Response(null, { status: 429 }), ok]).fetchImpl })).token).toBe("t");
    const refused = endpoint([() => new Response("secret-bearing body", { status: 403 })]);
    await expect(fetchPostgresToken(coordinates, { logger, fetch: refused.fetchImpl })).rejects.toThrow(/failed with 403(?!.*secret)/);
    expect(refused.signals).toHaveLength(1);
  });

  it("gives up after its last attempt, so the shared request clears and the next open asks afresh", async () => {
    const logger = captureLogger();
    const e = endpoint([hung, hung]);
    await expect(fetchPostgresToken(coordinates, { logger, fetch: e.fetchImpl })).rejects.toThrow(/no answer in 2 attempts/);
    let calls = 0;
    const password = cachedPostgresToken((signal) => {
      calls += 1;
      return fetchPostgresToken(coordinates, { logger, signal, fetch: (calls === 1 ? endpoint([hung, hung]) : endpoint([ok])).fetchImpl });
    });
    await expect(password()).rejects.toThrow(/no answer/);
    expect(await password()).toBe("t");
    expect(calls).toBe(2);
  });
});

/** A driver failure whose message quotes the connection, as `pg`'s can. */
function closeFailure(code: string): Error {
  return Object.assign(new Error(`could not close ${PASSWORD_URL}`), { code });
}

describe("a close that fails at shutdown is logged under its own event (`OBS-10`)", () => {
  it("logs `listener_close_failed` by code and still answers, so the pool is closed after it", async () => {
    const captured = capture();
    await expect(closeListener({ close: () => Promise.reject(closeFailure("ERR_SERVER_NOT_RUNNING")) }, captured.logger)).resolves.toBe(false);
    expect(captured.events("listener_close_failed")).toEqual([expect.objectContaining({ level: "warn", code: "ERR_SERVER_NOT_RUNNING" })]);
    expect(captured.lines.join("\n")).not.toContain("fixture-password");
  });

  it("logs `pool_close_failed` by code and rethrows the same failure", async () => {
    const captured = capture();
    const failure = closeFailure("ECONNRESET");
    await expect(closePool(() => Promise.reject(failure), captured.logger)).rejects.toBe(failure);
    expect(captured.events("pool_close_failed")).toEqual([expect.objectContaining({ level: "warn", code: "ECONNRESET" })]);
    expect(captured.lines.join("\n")).not.toContain("fixture-password");
  });

  it("logs nothing when both close", async () => {
    const captured = capture();
    await closeListener({ close: () => Promise.resolve() }, captured.logger);
    await closePool(() => Promise.resolve(), captured.logger);
    expect(captured.lines).toEqual([]);
  });
});
