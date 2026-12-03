/**
 * The local agent-task engine as a start command (as-fsy.7): `temporal
 * server start-dev` on loopback, ready on its gRPC port, through the one
 * command.
 */
import { describe, expect, it } from "vitest";
import { temporalDevServerCommand } from "../src/index.js";

describe("temporalDevServerCommand", () => {
  it("runs start-dev on loopback, headless unless a UI port is given, ready on its gRPC port", () => {
    expect(temporalDevServerCommand({ port: 7300 })).toEqual({
      name: "temporal",
      command: "temporal",
      args: ["server", "start-dev", "--ip", "127.0.0.1", "--port", "7300", "--headless"],
      ready: { tcp: 7300, timeoutMs: 30_000 },
      beforeSeed: false,
    });
    expect(temporalDevServerCommand({ port: 7300, uiPort: 8300, dbFilename: "/tmp/agents.db", namespaces: ["grants"] }).args).toEqual([
      "server",
      "start-dev",
      "--ip",
      "127.0.0.1",
      "--port",
      "7300",
      "--ui-port",
      "8300",
      "--db-filename",
      "/tmp/agents.db",
      "--namespace",
      "grants",
    ]);
  });
});
