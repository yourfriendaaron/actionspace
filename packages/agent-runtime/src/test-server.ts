import type { TestWorkflowEnvironment } from "@temporalio/testing";

/**
 * Starts a test server, again up to twice when it does not come up: the SDK
 * picks a free port before the server binds it, so a parallel test file can
 * take that port first ("Address already in use", "did not start within 5s").
 */
export async function startTestServer(start: () => Promise<TestWorkflowEnvironment>): Promise<TestWorkflowEnvironment> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await start();
    } catch (err) {
      if (attempt >= 3 || !(err instanceof Error) || !/Failed to start ephemeral server/.test(err.message)) throw err;
    }
  }
}
