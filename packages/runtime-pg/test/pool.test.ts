/**
 * A full pool answers `ServiceUnavailable` and logs `pool_exhausted`
 * (`ARCH-21d`); a connection that fails to open is not a full pool and is
 * rethrown as it came. The pins run a real `pg-pool` over a stub client.
 */
import { EventEmitter } from "node:events";
import { Pool } from "pg";
import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import { problemDetails, ServiceUnavailable } from "@yourfriendaaron/capability";
import { captureLogger } from "@yourfriendaaron/capability/testing";
import { guardPool, isPoolExhausted, openConnection, POOL_WAIT_TIMEOUT_MESSAGE, SERVER_FULL_SQLSTATE } from "../src/index.js";

const full = () => Promise.reject(new Error(POOL_WAIT_TIMEOUT_MESSAGE));

describe("a full pool (ARCH-21d)", () => {
  it("answers 503 service_unavailable with a retry interval, after one pool_exhausted line", async () => {
    const logger = captureLogger();
    const refused = await openConnection(full, logger).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ServiceUnavailable);
    expect(problemDetails({ err: refused, correlation_id: "cor_1", typeBaseUri: "https://example.test/errors" })).toMatchObject({
      status: 503,
      code: "service_unavailable",
      retry_after_seconds: expect.any(Number),
    });
    expect(logger.events("pool_exhausted")).toHaveLength(1);
  });

  it("rethrows a connection that failed to open, and logs nothing", async () => {
    const logger = captureLogger();
    const timedOut = new Error("Connection terminated due to connection timeout");
    await expect(openConnection(() => Promise.reject(timedOut), logger)).rejects.toBe(timedOut);
    expect(isPoolExhausted(timedOut)).toBe(false);
    expect(logger.lines).toEqual([]);
  });

  it("guards both a database's connect and its query, which each wait on the pool", async () => {
    const logger = captureLogger();
    const db = guardPool({ query: full, connect: full }, logger);
    await expect(db.connect()).rejects.toBeInstanceOf(ServiceUnavailable);
    await expect(db.query("SELECT 1")).rejects.toBeInstanceOf(ServiceUnavailable);
    expect(logger.events("pool_exhausted")).toHaveLength(2);
  });
});

/**
 * A stand-in for `pg`'s `Client` that `pg-pool` drives: it connects at once,
 * or fails with `failure`, and needs no server.
 */
function stubClient(failure?: Error) {
  return class StubClient extends EventEmitter {
    connected = false;
    connect(callback: (error?: Error) => void): void {
      setImmediate(() => {
        this.connected = failure === undefined;
        callback(failure);
      });
    }
    isConnected(): boolean {
      return this.connected;
    }
    query(): Promise<{ rows: [] }> {
      return Promise.resolve({ rows: [] });
    }
    end(callback?: () => void): void {
      this.connected = false;
      this.emit("end");
      setImmediate(() => callback?.());
    }
  };
}

describe("the pool's own rejections (ARCH-21d)", () => {
  it("reads the rejection a real pg-pool gives a caller queued past connectionTimeoutMillis", async () => {
    const pool = new Pool({ Client: stubClient() as unknown as typeof Client, max: 1, connectionTimeoutMillis: 20 });
    const held = await pool.connect();
    try {
      const rejection = await pool.connect().catch((error: unknown) => error);
      expect(isPoolExhausted(rejection)).toBe(true);
      await expect(openConnection(() => pool.connect())).rejects.toBeInstanceOf(ServiceUnavailable);
    } finally {
      held.release();
      await pool.end();
    }
  });

  it("answers ServiceUnavailable when the server has no connection slot free (53300), and rethrows another refusal", async () => {
    const tooMany = Object.assign(new Error("sorry, too many clients already"), { code: SERVER_FULL_SQLSTATE });
    const logger = captureLogger();
    const full = new Pool({ Client: stubClient(tooMany) as unknown as typeof Client, max: 1 });
    await expect(openConnection(() => full.connect(), logger)).rejects.toBeInstanceOf(ServiceUnavailable);
    expect(logger.events("pool_exhausted")).toHaveLength(1);
    await full.end();

    const badPassword = Object.assign(new Error("password authentication failed"), { code: "28P01" });
    const refusing = new Pool({ Client: stubClient(badPassword) as unknown as typeof Client, max: 1 });
    await expect(openConnection(() => refusing.connect(), logger)).rejects.toBe(badPassword);
    expect(logger.events("pool_exhausted")).toHaveLength(1);
    await refusing.end();
  });
});
