/**
 * The fixture's Node HTTP bridge: an unhandled throw answers 500 and leaves
 * `surface_error` before it (`OBS-05a`), so a 5xx is never silent.
 */

import { afterEach, describe, expect, it } from "vitest";
import { captureLogger } from "@yourfriendaaron/capability/testing";
import type { Hono } from "hono";
import { startHonoNode } from "../src/surfaces/hono-node.js";
import type { HonoNodeServer } from "../src/surfaces/hono-node.js";

let running: HonoNodeServer | undefined;

afterEach(async () => {
  await running?.close();
  running = undefined;
});

describe("the fixture's node bridge", () => {
  it("logs surface_error before answering an unhandled throw with 500", async () => {
    const log = captureLogger();
    // The bridge's own catch: a fetch that throws before any response is built.
    const app = {
      fetch: async () => {
        throw new Error("the handler failed");
      },
    } as unknown as Hono;
    running = await startHonoNode({ app, port: 0, host: "127.0.0.1", logger: log });
    const response = await fetch(`http://127.0.0.1:${String(running.port)}/boom`);
    expect(response.status).toBe(500);
    expect(await response.text()).toBe("fixture server error");
    const line = log.expectEvent("surface_error", { surface: "rest", error_name: "Error" });
    expect(line.fields["error_message"]).toBe("the handler failed");
  });
});
