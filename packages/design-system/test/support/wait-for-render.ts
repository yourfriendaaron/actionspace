/**
 * Waits until a rendered tree passes `check`, the way Testing Library's
 * `waitFor` does: React's act environment is off while it waits, so the
 * answers that land between tries (a fetch, TanStack Query's notify on a
 * macrotask) render as they would in a browser, then one act flushes what is
 * left. It retries on the state, never a count of turns, and gives up with
 * `check`'s own failure well inside the test's timeout (`WF-35`).
 */

import { act } from "react";
import { vi } from "vitest";

const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

export async function waitForRender(check: () => void): Promise<void> {
  const previous = env.IS_REACT_ACT_ENVIRONMENT;
  env.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    await vi.waitFor(check, { timeout: 10_000, interval: 10 });
  } finally {
    if (previous === undefined) delete env.IS_REACT_ACT_ENVIRONMENT;
    else env.IS_REACT_ACT_ENVIRONMENT = previous;
  }
  await act(async () => {});
  check();
}
