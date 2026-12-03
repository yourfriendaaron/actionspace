/** The retry the fault-injection runner and the test support share when a Temporal test server's port is taken first. */
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import { describe, expect, it } from "vitest";
import { startTestServer } from "../../src/test-server.js";

const env = { name: "env" } as unknown as TestWorkflowEnvironment;

function startingAfter(failures: number, message: string): { start: () => Promise<TestWorkflowEnvironment>; calls: () => number } {
  let calls = 0;
  return {
    calls: () => calls,
    start: async () => {
      calls += 1;
      if (calls <= failures) throw new Error(message);
      return env;
    },
  };
}

describe("startTestServer", () => {
  it("starts again when the server does not come up, up to twice", async () => {
    const twice = startingAfter(2, "Failed to start ephemeral server: Address already in use");
    await expect(startTestServer(twice.start)).resolves.toBe(env);
    expect(twice.calls()).toBe(3);
    const thrice = startingAfter(3, "Failed to start ephemeral server: did not start within 5s");
    await expect(startTestServer(thrice.start)).rejects.toThrow("Failed to start ephemeral server");
    expect(thrice.calls()).toBe(3);
  });

  it("throws any other failure at once", async () => {
    const other = startingAfter(1, "the download failed");
    await expect(startTestServer(other.start)).rejects.toThrow("the download failed");
    expect(other.calls()).toBe(1);
    const notAnError = { start: () => Promise.reject("Failed to start ephemeral server") };
    await expect(startTestServer(notAnError.start)).rejects.toBe("Failed to start ephemeral server");
  });
});
