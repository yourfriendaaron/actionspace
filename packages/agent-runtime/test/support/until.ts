import { vi } from "vitest";

/** Waits until `done` holds, retrying on the state and failing with `what` after 30 s. */
export async function until(done: () => boolean | Promise<boolean>, what: string): Promise<void> {
  await vi.waitFor(
    async () => {
      if (!(await done())) throw new Error(`timed out waiting for ${what}`);
    },
    { timeout: 30_000, interval: 10 },
  );
}
