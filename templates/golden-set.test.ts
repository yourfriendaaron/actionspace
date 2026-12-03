/**
 * TEMPLATE — an app's golden set, run on the real search path in the live
 * tier. Copy to `apps/<app>/test/live/golden-set.test.ts`, with
 * `templates/golden-set.ts` beside it as `golden-set.ts`, and fill in the two
 * functions below. `pnpm run test:live` then prints the report (recall at
 * ten, exact-key-first, expected first, and how many ordering cases returned
 * a competitor) and fails below the thresholds.
 *
 * The run stands the app up as its other live tests do: its migrations and
 * role split on an isolated database, its composition root over that
 * database, and its seed and the golden set's crowd loaded through its own
 * write capabilities, so every search entry is one a capability projected. It binds no model provider: an
 * app with the vector leg on binds a deterministic test embedder here.
 */
import { afterAll, beforeAll, expect, it } from "vitest";
import { GOLDEN_DEPTH, runGoldenSet } from "@yourfriendaaron/conformance";
import type { GoldenCase } from "@yourfriendaaron/conformance";
import { GOLDEN_SET } from "./golden-set.js";
// FILL IN: the module your live tests stand the app up with.
import { standUp } from "./support.js";

interface Card {
  title: string;
}

/** The app on an isolated database with its seed loaded, and how to take it down. */
let app: {
  /** One `POST` to the REST surface as a seeded principal, under `scopes` where given. */
  post: (as: string, path: string, body: unknown, scopes?: readonly string[]) => Promise<{ status: number; body: { items?: Card[] } }>;
  close: () => Promise<void>;
};

beforeAll(async () => {
  app = await standUp();
});

afterAll(async () => {
  await app?.close();
});

/** One case through the app's search, as its caller: the first ten records, each named as the set names it. */
async function search(query: GoldenCase): Promise<string[]> {
  const answer = await app.post(
    query.caller.as,
    "/v1/records/search",
    {
      text: query.text ?? "",
      ...(query.shared_keys === undefined ? {} : { shared_keys: query.shared_keys }),
      ...(query.resource_types === undefined ? {} : { resource_types: query.resource_types }),
      page_size: GOLDEN_DEPTH,
    },
    query.caller.scopes,
  );
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  // FILL IN: the name your cases give a record, read off its card.
  return (answer.body.items ?? []).map((card) => card.title);
}

it("the golden set holds recall at ten and every record expected first", async () => {
  const verdict = await runGoldenSet({ cases: GOLDEN_SET, search });
  // The report is the live tier's golden-set line, pass or fail.
  process.stdout.write(`${verdict.report}\n`);
  expect(verdict.ok, verdict.report).toBe(true);
});
